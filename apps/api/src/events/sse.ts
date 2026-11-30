/**
 * The SSE end of the project event log.
 *
 * The browser cannot query twice and get one answer, so the page is built from
 * two halves that must agree: a snapshot (list of features, one work order) and
 * a watermark. The snapshot carries "everything up to N"; this stream carries
 * "everything after N". If the two halves came from different instants the page
 * either misses an event (snapshot at 14, stream from 15, event 15 committed
 * between the two reads and never sent) or shows one twice. Neither is
 * recoverable once the page is on screen, so the split is explicit: the caller
 * passes `after=<watermark from the same read as the snapshot>`, and this module
 * promises exactly "every event with seq > after, in order, at least once".
 *
 * Three decisions carry the rest:
 *
 * 1. The cursor is resolved once, before the first byte. `Last-Event-ID` and
 *    `after` are both claims of "I have already seen up to N", so the *larger*
 *    one wins. Taking the header alone would replay events the client already
 *    folded into a freshly rebuilt snapshot; taking the query alone would ignore
 *    what it actually received during the outage.
 *
 * 2. A cursor we cannot honour is refused *on the stream*, not with a status
 *    code. "Your history was pruned" is not a client error the UI can fix by
 *    retrying the same request — it has to re-read the snapshot — so the client
 *    needs a 200 carrying `resetRequired`, not a 4xx it will retry in a loop.
 *
 * 3. Permission is re-checked every round. A stream outlives the request that
 *    opened it, and revoking a member is precisely the case where the bytes
 *    would keep flowing to someone who may no longer read the project. The
 *    re-check happens before the read, so a revoked member never sees an event
 *    committed after the revocation.
 *
 * Event ids are the project `seq`, so a client can dedupe by comparing ids and
 * reconnect with the last one it processed.
 */

import type { Pool, PoolClient } from "pg";

import type { Principal } from "../auth/principal.ts";
import { requireProjectRole, type ProjectGuardDeps } from "../auth/project-guard.ts";
import { apiError } from "../http/errors.ts";
import { readEvents, type ProjectEvent, type ProjectEventPage } from "./project-log.ts";

export const SSE_CONTENT_TYPE = "text/event-stream; charset=utf-8";
export const DEFAULT_SSE_PAGE_SIZE = 100;
/** How long a client should wait before reconnecting after a dropped connection. */
export const DEFAULT_RETRY_HINT_MS = 2_000;
/** Cadence of the comment frames that keep intermediaries from dropping an idle stream. */
export const DEFAULT_HEARTBEAT_MS = 15_000;

/** Control frames the client must understand in addition to the event types. */
export const CONTROL_EVENTS = ["resetRequired", "streamClosed"] as const;
export type ControlEvent = (typeof CONTROL_EVENTS)[number];

/**
 * Why a stream ended without being asked to.
 *
 * - `reset-required` — the cursor points into history that is gone (or ahead of
 *   the log). The client must re-read its snapshot and reconnect.
 * - `revoked` — the principal may no longer read this project.
 * - `client-closed` — the caller aborted.
 */
export type EventStreamEndReason = "reset-required" | "revoked" | "client-closed";

/** Why a cursor was rejected. Travels in the `resetRequired` payload. */
export type ResetReason = "history-pruned" | "cursor-ahead-of-log";

export type CursorSource = "last-event-id" | "after" | "high-watermark";

export interface CursorInput {
  /** The `Last-Event-ID` request header, verbatim. */
  lastEventId?: string | null;
  /** The `after` query parameter, verbatim. */
  after?: string | null;
}

export interface ResolvedCursor {
  /** Every event with `seq > after` will be sent. Decimal string. */
  after: string;
  /** Which input decided it, for logs and tests. */
  source: CursorSource;
}

export interface EventStreamBounds {
  /** Lowest seq still in the log, or null when the project has no events. */
  oldest: string | null;
  /** Highest seq in the log, or "0". */
  high: string;
}

export interface EventStreamRound {
  /** Ready-to-write SSE text. Empty when the round had nothing to say. */
  frames: readonly string[];
  /** Safe to persist: everything up to here has been written. */
  cursor: string;
  /** True once the stream is finished; `reason` says why. */
  done: boolean;
  reason?: EventStreamEndReason;
  /** More events are already committed and the caller should not wait. */
  hasMore: boolean;
}

export interface EventStreamSession {
  readonly projectId: string;
  /** The cursor the session started from. */
  readonly cursor: string;
  readonly ended: boolean;
  /** One poll round: re-authorise, then read what is new. */
  next(options?: { heartbeat?: boolean; retryHint?: boolean }): Promise<EventStreamRound>;
  /** Stop the session. Idempotent; releases the abort listener. */
  close(reason?: EventStreamEndReason): void;
}

export interface OpenEventStreamOptions {
  deps: ProjectGuardDeps;
  projectId: string;
  principal: Principal;
  /**
   * Re-resolve the principal before each round. The route passes a closure so a
   * revocation that happens mid-stream is observed; omitting it replays the
   * principal captured at open time, which is correct only for tests.
   */
  authorize?: () => Promise<Principal>;
  signal?: AbortSignal;
  pageSize?: number;
  /** The client's claims about what it already has. See `resolveCursor`. */
  cursorInput?: CursorInput;
}

const DECIMAL = /^\d+$/;

/**
 * Parse one cursor claim.
 *
 * The two inputs are deliberately treated differently. `after` is our own API
 * contract, so a malformed value is a caller bug worth a 422. `Last-Event-ID` is
 * written by the browser or an intermediary, and a proxy that rewrites headers
 * must not be able to wedge a page into a permanent error — so a malformed
 * header is ignored and the other signal decides.
 */
function parseClaim(raw: string | null | undefined, origin: "header" | "query"): string | null {
  if (raw === null || raw === undefined) return null;
  const value = raw.trim();
  if (value === "") return null;
  if (!DECIMAL.test(value)) {
    if (origin === "query") {
      throw apiError.validation("after 必须是非负整数", { field: "after" });
    }
    return null;
  }
  return BigInt(value).toString();
}

/**
 * Resolve the starting cursor from both claims.
 *
 * When neither claim is present the stream starts at the current watermark. A
 * page with no snapshot has nothing to reconcile against, so replaying the whole
 * log would only hand it events for resources it never loaded — and the log is
 * unbounded, so "replay everything" is also a way to make a reconnect expensive.
 */
export function resolveCursor(input: CursorInput, bounds: EventStreamBounds): ResolvedCursor {
  const fromHeader = parseClaim(input.lastEventId, "header");
  const fromQuery = parseClaim(input.after, "query");

  if (fromHeader !== null && fromQuery !== null) {
    const header = BigInt(fromHeader);
    const query = BigInt(fromQuery);
    // Both say "I have seen up to N". The larger claim includes the smaller one:
    // a snapshot at 20 already contains whatever the stream delivered at 14.
    return header >= query
      ? { after: fromHeader, source: "last-event-id" }
      : { after: fromQuery, source: "after" };
  }
  if (fromHeader !== null) return { after: fromHeader, source: "last-event-id" };
  if (fromQuery !== null) return { after: fromQuery, source: "after" };
  return { after: bounds.high, source: "high-watermark" };
}

/**
 * Decide whether a cursor still describes a contiguous history.
 *
 * A cursor is only trustworthy when the very next event it expects is still in
 * the log. `after = oldest - 1` is the last safe value: the client has seen
 * everything below `oldest`, and `oldest` itself is still there to send.
 * Anything lower means events in between were pruned and would be silently
 * skipped — which is exactly the loss this endpoint exists to prevent.
 *
 * A cursor above the watermark is also refused. Sequences are dense and follow
 * commit order, so a client can never legitimately be ahead of the log; being
 * ahead means it is talking about a different history (a restored backup, a
 * different database), and continuing would leave a hole that never fills.
 */
export function checkCursor(cursor: string, bounds: EventStreamBounds): ResetReason | null {
  const after = BigInt(cursor);
  if (after > BigInt(bounds.high)) return "cursor-ahead-of-log";
  // An empty log has no history to be missing; `after = 0` is simply "nothing yet".
  // (Any other value would already have tripped `cursor-ahead-of-log`.)
  if (bounds.oldest === null) return null;
  return after + 1n < BigInt(bounds.oldest) ? "history-pruned" : null;
}

export async function readEventBounds(
  client: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  projectId: string,
): Promise<EventStreamBounds> {
  const result = await client.query<{ oldest: string | null; high: string | null }>(
    "SELECT MIN(seq)::text AS oldest, MAX(seq)::text AS high FROM project_events WHERE project_id = $1",
    [projectId],
  );
  const row = result.rows[0];
  return { oldest: row?.oldest ?? null, high: row?.high ?? "0" };
}

/**
 * One event frame.
 *
 * The id is the seq, so a reconnect that sends `Last-Event-ID` is telling the
 * truth about what it processed, and a client that sees a repeated id knows it
 * is a replay rather than a new change.
 *
 * `JSON.stringify` is what makes the frame safe: it escapes newlines, so a
 * summary value can never forge a `data:` boundary. The summary is already a
 * flat digest of scalars by the time it is stored (see `assertSummary`), so
 * bodies, prompts and credentials have no path onto the timeline.
 */
export function formatEventFrame(event: ProjectEvent): string {
  const payload = JSON.stringify({
    projectId: event.projectId,
    seq: event.seq,
    type: event.type,
    resourceId: event.resourceId,
    version: event.version,
    summary: event.summary,
    recordedAt: event.recordedAt,
  });
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${payload}\n\n`;
}

/** A control frame. Carries no event content — only the fact and the reason. */
export function formatControlFrame(name: ControlEvent, payload: Record<string, unknown>): string {
  return `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`;
}

/** A comment frame: ignored by `EventSource`, but it keeps the socket warm. */
export function formatHeartbeatFrame(): string {
  return ": keep-alive\n\n";
}

export function formatRetryFrame(retryMs: number): string {
  return `retry: ${Math.max(0, Math.trunc(retryMs))}\n\n`;
}

/** Headers the route must set before writing the first frame. */
export function sseHeaders(): Record<string, string> {
  return {
    "content-type": SSE_CONTENT_TYPE,
    // Intermediaries that buffer would turn a live stream into a delayed one.
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    // nginx honours this; without it the proxy decides on its own.
    "x-accel-buffering": "no",
  };
}

class Session implements EventStreamSession {
  readonly projectId: string;
  #deps: ProjectGuardDeps;
  #authorize: () => Promise<Principal>;
  #pageSize: number;
  #signal: AbortSignal | undefined;
  #cursor: string;
  #ended = false;
  #reason: EventStreamEndReason | undefined;
  #pendingReset: ResetReason | null;
  #onAbort: (() => void) | undefined;

  constructor(
    options: OpenEventStreamOptions,
    cursor: ResolvedCursor,
    pendingReset: ResetReason | null,
  ) {
    this.projectId = options.projectId;
    this.#deps = options.deps;
    this.#authorize = options.authorize ?? (async () => options.principal);
    this.#pageSize = options.pageSize ?? DEFAULT_SSE_PAGE_SIZE;
    this.#signal = options.signal;
    this.#cursor = cursor.after;
    this.#pendingReset = pendingReset;

    if (this.#signal) {
      this.#onAbort = () => this.close("client-closed");
      if (this.#signal.aborted) this.#ended = true;
      else this.#signal.addEventListener("abort", this.#onAbort, { once: true });
    }
  }

  get cursor(): string {
    return this.#cursor;
  }

  get ended(): boolean {
    return this.#ended;
  }

  close(reason: EventStreamEndReason = "client-closed"): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#reason = reason;
    // The listener is tied to the session, and the session is tied to a request
    // that has ended: leaving it registered would keep the closure alive as long
    // as the signal lives.
    if (this.#signal && this.#onAbort) {
      this.#signal.removeEventListener("abort", this.#onAbort);
      this.#onAbort = undefined;
    }
  }

  async next(options: { heartbeat?: boolean; retryHint?: boolean } = {}): Promise<EventStreamRound> {
    const finished = (reason: EventStreamEndReason, frames: readonly string[]): EventStreamRound => ({
      frames,
      cursor: this.#cursor,
      done: true,
      reason,
      hasMore: false,
    });

    if (this.#ended) return finished(this.#reason ?? "client-closed", []);
    if (this.#signal?.aborted) {
      this.close("client-closed");
      return finished("client-closed", []);
    }

    // A rejected cursor is terminal and decided before anything is read.
    if (this.#pendingReset !== null) {
      const reason = this.#pendingReset;
      this.#pendingReset = null;
      this.close("reset-required");
      return finished("reset-required", [
        formatControlFrame("resetRequired", { reason, cursor: this.#cursor }),
      ]);
    }

    // Re-authorise before reading. Doing it after the read would let a revoked
    // member receive one more batch of events.
    // Re-resolved every round on purpose: a stream outlives the request that
    // opened it, and a revocation must stop the bytes before the next read.
    const principal = await this.#authorize();
    try {
      await requireProjectRole(this.#deps, principal, this.projectId, "event.read");
    } catch (error) {
      if (isAuthorizationFailure(error)) {
        this.close("revoked");
        // The frame names the reason and nothing else: no event content, no
        // ids, no resource names.
        return finished("revoked", [formatControlFrame("streamClosed", { reason: "revoked" })]);
      }
      throw error;
    }

    const page = await readEvents(this.#deps.pool, this.projectId, {
      after: this.#cursor,
      limit: this.#pageSize,
    });
    this.#cursor = page.nextAfter;

    const frames: string[] = [];
    if (options.retryHint) frames.push(formatRetryFrame(DEFAULT_RETRY_HINT_MS));
    for (const event of page.events) frames.push(formatEventFrame(event));
    // A heartbeat only when there is nothing else to say: a data frame already
    // proves the connection is alive.
    if (page.events.length === 0 && options.heartbeat) frames.push(formatHeartbeatFrame());

    return {
      frames,
      cursor: this.#cursor,
      done: false,
      hasMore: page.hasMore,
    };
  }
}

/** `FORBIDDEN`/`NOT_FOUND` from the guard mean "this principal is out". */
function isAuthorizationFailure(error: unknown): boolean {
  const code = (error as { code?: unknown }).code;
  return code === "FORBIDDEN" || code === "NOT_FOUND" || code === "UNAUTHENTICATED";
}

/**
 * Authorise, resolve the cursor, and hand back a session.
 *
 * The authorisation happens here, before the caller has written a single byte,
 * so the route can still answer 401/403 with a normal JSON body. Once headers
 * are flushed the only way to report a refusal is a frame, and a `403` frame on
 * a `200` response is not something a client library knows how to surface.
 */
export async function openEventStream(
  options: OpenEventStreamOptions,
): Promise<EventStreamSession> {
  const principal = await (options.authorize ? options.authorize() : Promise.resolve(options.principal));
  await requireProjectRole(options.deps, principal, options.projectId, "event.read");

  const bounds = await readEventBounds(options.deps.pool, options.projectId);
  const cursor = resolveCursor(options.cursorInput ?? {}, bounds);

  return new Session({ ...options, principal }, cursor, checkCursor(cursor.after, bounds));
}

/**
 * Drive a session until it ends.
 *
 * `wait` is injected rather than calling `setTimeout` directly so the cadence is
 * testable without real time. The loop never sleeps when `hasMore` is set: a
 * page boundary is not a reason to leave committed events sitting until the next
 * tick.
 */
export async function runEventStream(
  session: EventStreamSession,
  write: (frame: string) => void | Promise<void>,
  options: {
    wait?: (ms: number) => Promise<void>;
    pollIntervalMs?: number;
    heartbeatMs?: number;
    /** Stops the loop; also closes the session. */
    signal?: AbortSignal;
  } = {},
): Promise<EventStreamEndReason> {
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref()));
  const pollInterval = options.pollIntervalMs ?? DEFAULT_RETRY_HINT_MS;
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  let sinceHeartbeat = 0;
  let first = true;

  for (;;) {
    if (options.signal?.aborted) {
      session.close("client-closed");
      return "client-closed";
    }

    const round = await session.next({
      heartbeat: sinceHeartbeat >= heartbeatMs,
      retryHint: first,
    });
    for (const frame of round.frames) await write(frame);
    first = false;

    if (round.done) return round.reason ?? "client-closed";

    sinceHeartbeat = round.frames.length > 0 ? 0 : sinceHeartbeat + pollInterval;
    if (round.hasMore) continue;
    await wait(pollInterval);
  }
}

/** Re-exported so the route module does not need a second import for the page type. */
export type { ProjectEvent, ProjectEventPage };
