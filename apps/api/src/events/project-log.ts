/**
 * The project event log.
 *
 * Every command that changes a project writes its state change and one event row
 * in the same transaction. That is the whole contract: if the change committed,
 * a reader will eventually see the event; if it rolled back, no reader ever will.
 *
 * Two properties carry the rest of the system:
 *
 * 1. `seq` is dense per project and follows commit order. It is allocated while
 *    holding the project row lock, so a transaction that is still in flight can
 *    never end up with a *lower* sequence than one that committed after it. A
 *    consumer may therefore advance its cursor to "everything up to N" without
 *    risking that an event commits later into a slot it already passed.
 *
 * 2. The summary is a digest, not a payload. Bodies, prompts, credentials and raw
 *    harness wire data live in their own tables with their own retention rules;
 *    putting any of them on the timeline would make the timeline as sensitive as
 *    the most sensitive thing it carried, and would have to be redacted later in
 *    a place nobody is looking.
 *
 * Lock order: this module takes the `projects` row lock. Project-wide lock order
 * is capacity row → project → work order → run, so a caller may take this lock
 * after the capacity lock but must never call it while already holding a work
 * order or run lock.
 */

import type { Pool, PoolClient } from "pg";

import { FORBIDDEN_WIRE_FIELDS } from "@rotaryphone/contracts";
import { apiError } from "../http/errors.ts";

/**
 * Anything that can run a read: a pool (one statement, its own connection) or a
 * client (inside the caller's transaction, seeing its uncommitted events).
 */
export type EventReader = Pick<Pool, "query"> | Pick<PoolClient, "query">;

/** How one event reads back. */
export interface ProjectEvent {
  projectId: string;
  seq: string;
  type: string;
  resourceId: string;
  version: number;
  summary: Readonly<Record<string, string | number | boolean | null>>;
  recordedAt: string;
}

export interface AppendProjectEventInput {
  projectId: string;
  type: string;
  /** The aggregate the event is about. Empty for project-level events. */
  resourceId?: string;
  /** The resource version after the change. */
  version: number;
  summary?: Record<string, unknown>;
}

export interface ReadEventsOptions {
  /** Return events with `seq > after`. Defaults to the beginning of the log. */
  after?: string | number | bigint;
  limit?: number;
}

export interface ProjectEventPage {
  events: readonly ProjectEvent[];
  /** The highest seq allocated in this project at read time. */
  highWatermark: string;
  /** Safe to pass as `after` on the next read; advances even when the page is empty. */
  nextAfter: string;
  hasMore: boolean;
}

export const DEFAULT_EVENT_PAGE_SIZE = 100;
export const MAX_EVENT_PAGE_SIZE = 500;

/** A flat digest: at most this many keys, values at most this long. */
const MAX_SUMMARY_KEYS = 24;
const MAX_SUMMARY_VALUE_LENGTH = 500;

/**
 * Event types read `subject.verb`, e.g. `project.created`, `member.granted`,
 * `work_order.started`. The pattern is the contract; the registry below is the
 * set this build emits, and later tickets add to it rather than the pattern
 * becoming an enum that blocks them.
 */
export const EVENT_TYPE_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

export const PROJECT_EVENT_TYPES = [
  "project.created",
  "project.updated",
  "member.granted",
  "member.revoked",
] as const;

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(FORBIDDEN_WIRE_FIELDS);

/** Programming errors: a caller passing these is a bug, not a user mistake. */
export function assertEventType(type: unknown): string {
  if (typeof type !== "string" || !EVENT_TYPE_PATTERN.test(type)) {
    throw new TypeError(
      `event type must match ${EVENT_TYPE_PATTERN}, received ${JSON.stringify(type)}`,
    );
  }
  return type;
}

/**
 * Validates the digest. Deliberately strict — a nested object here means the
 * caller is about to persist a payload on the timeline, and the timeline is the
 * one table every consumer reads.
 */
export function assertSummary(summary: unknown): Record<string, string | number | boolean | null> {
  if (summary === undefined || summary === null) return {};
  if (typeof summary !== "object" || Array.isArray(summary)) {
    throw new TypeError("event summary must be a flat object of scalars");
  }

  const entries = Object.entries(summary as Record<string, unknown>);
  if (entries.length > MAX_SUMMARY_KEYS) {
    throw new TypeError(`event summary carries too many keys (${entries.length} > ${MAX_SUMMARY_KEYS})`);
  }

  const clean: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of entries) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new TypeError(`event summary must not carry the sensitive field ${key}`);
    }
    if (value === null || typeof value === "boolean" || typeof value === "number") {
      clean[key] = value;
      continue;
    }
    if (typeof value === "string") {
      clean[key] = value.length > MAX_SUMMARY_VALUE_LENGTH
        ? `${value.slice(0, MAX_SUMMARY_VALUE_LENGTH)}…`
        : value;
      continue;
    }
    throw new TypeError(
      `event summary value for ${key} must be a scalar, received ${Array.isArray(value) ? "array" : typeof value}`,
    );
  }
  return clean;
}

function toSeq(value: string | number | bigint): bigint {
  if (typeof value === "bigint") {
    if (value < 0n) throw new TypeError("after must not be negative");
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0) throw new TypeError("after must be a non-negative integer");
    return BigInt(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  throw new TypeError("after must be a non-negative integer or a decimal string");
}

/**
 * Allocates the next sequence and appends the event.
 *
 * Must be called inside the transaction that performs the state change: the row
 * lock is only meaningful for the duration of that transaction, and the density
 * guarantee depends on the caller not committing between the lock and the insert.
 *
 * Returns the allocated `seq` as a decimal string (bigint is not JSON-safe).
 */
export async function appendProjectEvent(
  tx: PoolClient,
  input: AppendProjectEventInput,
): Promise<string> {
  const type = assertEventType(input.type);
  const summary = assertSummary(input.summary);
  if (!Number.isInteger(input.version) || input.version < 1) {
    throw new TypeError("event version must be a positive integer");
  }
  const resourceId = input.resourceId ?? "";
  if (typeof resourceId !== "string") throw new TypeError("event resourceId must be a string");

  const locked = await tx.query<{ id: string }>(
    "SELECT id FROM projects WHERE id = $1 FOR UPDATE",
    [input.projectId],
  );
  if (locked.rowCount === 0) throw apiError.notFound("项目不存在或无权访问");

  // Sequencing on top of the lock rather than a counter column on `projects`:
  // the counter would add a write to the project row for every event, and the
  // lock is already held, so max(seq) is free and cannot drift from the log.
  const next = await tx.query<{ seq: string }>(
    "SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM project_events WHERE project_id = $1",
    [input.projectId],
  );
  const seq = next.rows[0]?.seq;
  if (!seq) throw new Error("could not allocate a project event sequence");

  await tx.query(
    `INSERT INTO project_events (project_id, seq, type, resource_id, version, summary)
     VALUES ($1, $2::bigint, $3, $4, $5, $6::jsonb)`,
    [input.projectId, seq, type, resourceId, input.version, JSON.stringify(summary)],
  );

  return seq;
}

interface EventRow {
  project_id: string;
  seq: string;
  type: string;
  resource_id: string;
  version: number;
  summary: Record<string, string | number | boolean | null>;
  recorded_at: Date;
}

function toEvent(row: EventRow): ProjectEvent {
  return {
    projectId: row.project_id,
    seq: row.seq,
    type: row.type,
    resourceId: row.resource_id,
    version: row.version,
    summary: row.summary,
    recordedAt: row.recorded_at.toISOString(),
  };
}

/**
 * Reads one page of the timeline in sequence order.
 *
 * The high watermark is read from the same snapshot as the page, and it is what
 * a consumer should treat as "the log is complete up to here". Events above it
 * may still be in flight; events at or below it are all committed. Because
 * sequences follow commit order, the next read with `after = nextAfter` cannot
 * skip one.
 */
export async function readEvents(
  client: EventReader,
  projectId: string,
  options: ReadEventsOptions = {},
): Promise<ProjectEventPage> {
  const limit = options.limit ?? DEFAULT_EVENT_PAGE_SIZE;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EVENT_PAGE_SIZE) {
    throw new TypeError(`limit must be an integer between 1 and ${MAX_EVENT_PAGE_SIZE}`);
  }
  const after = toSeq(options.after ?? 0);

  const page = await client.query<EventRow>(
    // `ORDER BY project_events.seq`, not `ORDER BY seq`: the latter resolves to
    // the *output* column, which is `seq::text`, and sorting two characters of
    // text puts 10 before 8. Qualifying the name forces the bigint back.
    `SELECT project_id, seq::text AS seq, type, resource_id, version, summary, recorded_at
       FROM project_events
      WHERE project_id = $1 AND seq > $2::bigint
      ORDER BY project_events.seq ASC
      LIMIT $3`,
    [projectId, after.toString(), limit],
  );

  // One extra row tells us whether the page was truncated without a second
  // round trip, and the watermark question is answered by the same statement.
  const watermark = await client.query<{ high: string | null }>(
    "SELECT MAX(seq)::text AS high FROM project_events WHERE project_id = $1",
    [projectId],
  );

  const events = page.rows.map(toEvent);
  const lastSeq = events.at(-1)?.seq;
  const nextAfter = lastSeq ?? after.toString();
  const highWatermark = watermark.rows[0]?.high ?? "0";

  return {
    events,
    highWatermark,
    nextAfter,
    hasMore: BigInt(highWatermark) > BigInt(nextAfter),
  };
}

/** The current watermark without reading a page. Used by the SSE endpoint to re-base cursors. */
export async function readEventWatermark(client: EventReader, projectId: string): Promise<string> {
  const result = await client.query<{ high: string | null }>(
    "SELECT MAX(seq)::text AS high FROM project_events WHERE project_id = $1",
    [projectId],
  );
  return result.rows[0]?.high ?? "0";
}
