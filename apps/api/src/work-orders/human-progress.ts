/**
 * Recording progress on work a person is doing by hand.
 *
 * A manual order has no runner, no native session and no transcript. While it
 * sits in `running`, the only thing that ever changes is what the person typed —
 * so this command is the entire input side of the human track. RP-W10 opened the
 * door (`ready → running`), RP-W12 closes it (submit for review); this is what
 * happens in between.
 *
 * Five rules shape this module.
 *
 * 1. **Entries are statements, not state.** Every call appends one entry with
 *    its author and instant. There is no `progress` column to overwrite, because
 *    the question an auditor asks a week later is "who said we were blocked, and
 *    when did that stop being true" — and a mutable field cannot answer it.
 *
 * 2. **A person writes it, not a process.** The principal must be human. A
 *    runner that somehow held `workOrder.human` would otherwise be able to type
 *    a human's status report, and the timeline would attribute the sentence to
 *    the wrong kind of author. This is the same guard as RP-W10.
 *
 * 3. **Only while it is running.** Progress on a `ready` order describes work
 *    that has not started (W10 must run first); progress on a `review` order is
 *    about work already submitted (that belongs to review, not to progress).
 *    Anything else is a 409 with the state, so the UI can say what is wrong.
 *
 * 4. **The same statement twice is one entry.** A double click, a retried
 *    request without a command key, or a person pressing "save" again without
 *    changing anything all produce identical `(summary, blockers, next step,
 *    author)`. The second one adds nothing to the history and pushes the entry an
 *    auditor actually needs further down the list, so it is dropped and the call
 *    reports `duplicate: true` with the entry that already exists.
 *
 * 5. **Progress never changes the order's state or version.** Saying "still
 *    working" must not look like activity that invalidates a concurrent review,
 *    and it must not bump `version` — otherwise every UI holding a version
 *    number would start failing with `STALE_VERSION` for no reason. The entry
 *    stores `order_version` so a reader can still relate it to the state it
 *    described.
 *
 * What this module does not do:
 *
 * - It does not submit anything. Outcome and evidence are RP-W12; progress text
 *   is never treated as evidence.
 * - It does not move the order to `blocked`. A blocker string is a report, not
 *   a state transition — a person who stops working keeps the order `running`
 *   until someone deliberately blocks or stops it.
 * - It does not read or write the harness catalog. Manual work consumes no slot,
 *   exactly as in RP-W10.
 */

import { randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";

import type { WorkOrderState } from "@rotaryphone/domain";

import { requireProjectRole } from "../auth/project-guard.ts";
import type { ProjectGuardDeps } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { canonicalJson, hashRequest, withReceipt } from "../db/command-receipt.ts";
import { withTransaction } from "../db/pool.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { ApiError, apiError } from "../http/errors.ts";
import { WORK_ORDER_READ_PERMISSION } from "./draft.ts";

/**
 * Recording your own manual progress.
 *
 * `workOrder.human`, like the start button: the author of a manual order is the
 * person who reports on it. Dispatch permission is not needed and is not asked
 * for — moving work around is a different decision.
 */
export const HUMAN_PROGRESS_PERMISSION = "workOrder.human" as const;

/** Progress may only be recorded while a person is actually on it. */
export const HUMAN_PROGRESS_STATES: readonly WorkOrderState[] = ["running"];

export const HUMAN_PROGRESS_EVENT = "work_order.human_progress" as const;

export const MAX_PROGRESS_SUMMARY_LENGTH = 4000;
export const MAX_PROGRESS_NEXT_STEP_LENGTH = 2000;
export const MAX_PROGRESS_BLOCKERS = 10;
export const MAX_PROGRESS_BLOCKER_LENGTH = 200;

export interface HumanProgressInput {
  summary: string;
  blockers?: readonly string[];
  nextStep?: string | null;
  expectedVersion: number;
  commandKey?: string;
}

export interface HumanProgressEntry {
  id: string;
  workOrderId: string;
  seq: number;
  summary: string;
  blockers: readonly string[];
  nextStep: string | null;
  recordedBy: string;
  recordedAt: string;
  /** The order version this entry was recorded against. */
  orderVersion: number;
}

export interface HumanProgressResult {
  entry: HumanProgressEntry;
  /** True when an identical entry was already the latest one, so nothing was written. */
  duplicate: boolean;
  /** True when the whole command was a receipt replay. */
  replayed: boolean;
}

export interface HumanProgressDeps extends ProjectGuardDeps {
  newId?: () => string;
  now?: () => Date;
}

interface OrderRow {
  id: string;
  state: string;
  mode: string;
  version: number;
  work_order_key: string;
}

interface EntryRow {
  id: string;
  seq: number;
  summary: string;
  blockers: unknown;
  next_step: string | null;
  content_hash: string;
  recorded_by: string;
  recorded_at: Date | string;
  order_version: number;
}

type Reader = Pick<Pool, "query"> | Pick<PoolClient, "query">;

const ENTRY_COLUMNS = `id, seq, summary, blockers, next_step, content_hash,
                       recorded_by, recorded_at, order_version`;

function assertUuid(raw: unknown, field: string): string {
  if (
    typeof raw !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)
  ) {
    throw apiError.validation(`${field} 必须是 UUID`, { field });
  }
  return raw;
}

function assertExpectedVersion(raw: unknown): number {
  if (!Number.isInteger(raw) || (raw as number) < 1) {
    throw apiError.validation("expectedVersion 必须是正整数", { field: "expectedVersion" });
  }
  return raw as number;
}

function assertSummary(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation("summary 不能为空", { field: "summary" });
  }
  const text = raw.trim();
  if (text.length > MAX_PROGRESS_SUMMARY_LENGTH) {
    throw apiError.validation(
      `summary 不能超过 ${MAX_PROGRESS_SUMMARY_LENGTH} 个字符`,
      { field: "summary" },
    );
  }
  return text;
}

function normaliseBlockers(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw apiError.validation("blockers 必须是字符串数组", { field: "blockers" });
  }
  if (raw.length > MAX_PROGRESS_BLOCKERS) {
    throw apiError.validation(
      `blockers 最多 ${MAX_PROGRESS_BLOCKERS} 条`,
      { field: "blockers" },
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw apiError.validation("blockers 必须是字符串数组", { field: "blockers" });
    }
    const text = item.trim();
    if (text === "") continue;
    if (text.length > MAX_PROGRESS_BLOCKER_LENGTH) {
      throw apiError.validation(
        `blockers 每条不能超过 ${MAX_PROGRESS_BLOCKER_LENGTH} 个字符`,
        { field: "blockers" },
      );
    }
    // The same obstacle listed twice is one obstacle; keeping both would make
    // the list look worse than the situation is.
    if (seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

function normaliseNextStep(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw apiError.validation("nextStep 必须是字符串", { field: "nextStep" });
  }
  const text = raw.trim();
  if (text.length > MAX_PROGRESS_NEXT_STEP_LENGTH) {
    throw apiError.validation(
      `nextStep 不能超过 ${MAX_PROGRESS_NEXT_STEP_LENGTH} 个字符`,
      { field: "nextStep" },
    );
  }
  return text === "" ? null : text;
}

function assertCommandKey(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation("commandKey 必须是非空字符串", { field: "commandKey" });
  }
  return raw;
}

/**
 * The digest that decides whether two statements are the same statement.
 *
 * Author is part of the hash: two people independently reporting the same
 * sentence is two events (both are working), while one person re-reporting it is
 * one. Blockers are sorted so the order somebody typed them in does not create a
 * "new" entry.
 */
function contentHash(input: {
  summary: string;
  blockers: readonly string[];
  nextStep: string | null;
  recordedBy: string;
}): string {
  return hashRequest(
    canonicalJson({
      summary: input.summary,
      blockers: [...input.blockers].sort(),
      nextStep: input.nextStep,
      recordedBy: input.recordedBy,
    }),
  );
}

function toEntry(row: EntryRow, workOrderId: string): HumanProgressEntry {
  const blockers = Array.isArray(row.blockers)
    ? row.blockers.filter((item): item is string => typeof item === "string")
    : [];
  return {
    id: row.id,
    workOrderId,
    seq: row.seq,
    summary: row.summary,
    blockers,
    nextStep: row.next_step,
    recordedBy: row.recorded_by,
    recordedAt:
      row.recorded_at instanceof Date ? row.recorded_at.toISOString() : String(row.recorded_at),
    orderVersion: row.order_version,
  };
}

/**
 * Appends one progress entry to a running manual order.
 *
 * Refusals, and why each is a different shape:
 * - service principal → 403: a run must not be able to author a person's report.
 * - `mode = agent` → 422: agent work reports through the run channel (RP-R04),
 *   not through this one; the two must not be interchangeable.
 * - not `running` → 409 with the state: the order is fine, the moment is wrong.
 * - stale `expectedVersion` → 409 carrying the current version, so the UI can
 *   show what the person is actually looking at.
 * - frozen package → not checked here on purpose: a freeze stops *new* work from
 *   being handed out, and does not silence someone already on it. RP-W10 checks
 *   it at the door; this command only records what happened after.
 */
export async function recordHumanProgress(
  deps: HumanProgressDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
  input: HumanProgressInput,
): Promise<HumanProgressResult> {
  await requireProjectRole(deps, principal, projectId, HUMAN_PROGRESS_PERMISSION);
  if (principal.kind !== "human") {
    throw apiError.forbidden("人工进度只能由本人记录，受托服务不能代写");
  }
  assertUuid(projectId, "projectId");
  assertUuid(workOrderId, "workOrderId");
  const expectedVersion = assertExpectedVersion(input.expectedVersion);
  const summary = assertSummary(input.summary);
  const blockers = normaliseBlockers(input.blockers);
  const nextStep = normaliseNextStep(input.nextStep);
  const commandKey = assertCommandKey(input.commandKey);

  const now = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) {
    throw apiError.internal("now 不是有效的时间点");
  }
  const recordedAt = now.toISOString();
  const hash = contentHash({ summary, blockers, nextStep, recordedBy: principal.id });

  const requestHash = hashRequest(
    canonicalJson({ projectId, workOrderId, expectedVersion, summary, blockers, nextStep }),
  );

  const run = async (client: PoolClient): Promise<HumanProgressResult> => {
    const locked = await client.query<OrderRow>(
      `SELECT id, state, mode, version, work_order_key
         FROM work_orders
        WHERE project_id = $1 AND id = $2
        FOR UPDATE`,
      [projectId, workOrderId],
    );
    const order = locked.rows[0];
    if (order === undefined) throw apiError.notFound("工单不存在或无权访问");

    if (order.mode !== "manual") {
      throw apiError.validation("自动执行的工单通过运行回写进度，不能走人工入口", { field: "mode" });
    }
    if (order.version !== expectedVersion) {
      throw new ApiError(
        "STALE_VERSION",
        `工单已被修改（当前版本 ${order.version}），请刷新后重试`,
        { currentVersion: order.version, workOrderId },
      );
    }
    if (!HUMAN_PROGRESS_STATES.includes(order.state as WorkOrderState)) {
      throw new ApiError(
        "CONFLICT",
        `工单当前处于 ${order.state}，只有进行中的人工作业才能记录进度`,
        { workOrderId, state: order.state, recordable: [...HUMAN_PROGRESS_STATES] },
      );
    }

    // The duplicate check is deliberately "latest entry only": a person who says
    // the same thing again after saying something else is making a new statement
    // (typically "back to where we were"), and dropping it would hide that.
    const latest = await client.query<EntryRow>(
      `SELECT ${ENTRY_COLUMNS}
         FROM human_progress_entries
        WHERE project_id = $1 AND work_order_id = $2
        ORDER BY seq DESC
        LIMIT 1`,
      [projectId, workOrderId],
    );
    const previous = latest.rows[0];
    if (previous !== undefined && previous.content_hash === hash) {
      return {
        entry: toEntry(previous, workOrderId),
        duplicate: true,
        replayed: false,
      };
    }

    const nextSeq = previous === undefined ? 1 : previous.seq + 1;
    const id = (deps.newId ?? (() => randomUUID()))();
    const inserted = await client.query<EntryRow>(
      `INSERT INTO human_progress_entries
         (id, project_id, work_order_id, seq, summary, blockers, next_step,
          content_hash, recorded_by, recorded_at, order_version)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10::timestamptz, $11)
       RETURNING ${ENTRY_COLUMNS}`,
      [
        id,
        projectId,
        workOrderId,
        nextSeq,
        summary,
        JSON.stringify(blockers),
        nextStep,
        hash,
        principal.id,
        recordedAt,
        order.version,
      ],
    );
    const row = inserted.rows[0];
    if (row === undefined) {
      throw apiError.internal("刚写入的人工进度无法读回");
    }

    await appendProjectEvent(client, {
      projectId,
      type: HUMAN_PROGRESS_EVENT,
      resourceId: workOrderId,
      version: order.version,
      // Scalars only: the entry itself is the record, this is the pointer that
      // makes the timeline and the body agree on what happened when.
      summary: {
        workOrderId,
        key: order.work_order_key,
        seq: nextSeq,
        entryId: id,
        state: order.state,
        recordedBy: principal.id,
        recordedAt,
        blockerCount: blockers.length,
        hasNextStep: nextStep !== null,
      },
    });

    return { entry: toEntry(row, workOrderId), duplicate: false, replayed: false };
  };

  if (commandKey === undefined) {
    return withTransaction(deps.pool, run);
  }
  return withTransaction(deps.pool, async (client) => {
    const outcome = await withReceipt(
      client,
      {
        projectId,
        principalId: principal.id,
        operation: "workOrder.humanProgress",
        resourceId: workOrderId,
      },
      commandKey,
      requestHash,
      () => run(client),
    );
    return {
      entry: outcome.value.entry,
      duplicate: outcome.value.duplicate,
      replayed: outcome.replayed,
    };
  });
}

/**
 * The latest thing the person said, or `null` if they have said nothing yet.
 *
 * "Current progress" is the newest entry — there is no merged view to build,
 * because each entry is a complete statement rather than a patch.
 */
export async function readHumanProgress(
  deps: HumanProgressDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
): Promise<HumanProgressEntry | null> {
  await requireProjectRole(deps, principal, projectId, WORK_ORDER_READ_PERMISSION);
  const { rows } = await deps.pool.query<EntryRow>(
    `SELECT ${ENTRY_COLUMNS}
       FROM human_progress_entries
      WHERE project_id = $1 AND work_order_id = $2
      ORDER BY seq DESC
      LIMIT 1`,
    [projectId, workOrderId],
  );
  const row = rows[0];
  return row === undefined ? null : toEntry(row, workOrderId);
}

/** The full history, oldest first — what the timeline (RP-R06) renders. */
export async function listHumanProgress(
  deps: HumanProgressDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
  options: { limit?: number } = {},
): Promise<readonly HumanProgressEntry[]> {
  await requireProjectRole(deps, principal, projectId, WORK_ORDER_READ_PERMISSION);
  const limit = options.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw apiError.validation("limit 必须是 1 到 500 之间的整数", { field: "limit" });
  }
  const { rows } = await deps.pool.query<EntryRow>(
    `SELECT ${ENTRY_COLUMNS}
       FROM human_progress_entries
      WHERE project_id = $1 AND work_order_id = $2
      ORDER BY seq
      LIMIT $3`,
    [projectId, workOrderId, limit],
  );
  return rows.map((row) => toEntry(row, workOrderId));
}

/**
 * True when this order takes its progress from a person.
 *
 * Exported so RP-R06's projection can pick the right source without re-deciding
 * "does `manual` mean human progress" in a third place.
 */
export async function humanProgressApplies(
  reader: Reader,
  projectId: string,
  workOrderId: string,
): Promise<boolean> {
  const { rows } = await reader.query<{ mode: string }>(
    `SELECT mode FROM work_orders WHERE project_id = $1 AND id = $2`,
    [projectId, workOrderId],
  );
  return rows[0]?.mode === "manual";
}
