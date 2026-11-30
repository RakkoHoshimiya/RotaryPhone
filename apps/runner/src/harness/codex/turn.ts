import type { HarnessConnection } from "../jsonl.ts";
import type { CodexThread } from "./thread.ts";
import type {
  NormalizedEvent,
  StopReason,
} from "@rotaryphone/contracts";

/**
 * Codex app-server turn lifecycle.
 *
 * A turn is the unit a work order actually cares about: "did the agent do the
 * thing, and how did it end". This module owns three things and refuses the rest:
 *
 * 1. subscribe before sending — Codex may push `turn/started` before it answers
 *    `turn/start`, and it may finish a turn before that answer arrives, so the
 *    decision to listen has to predate the decision to send.
 * 2. project native items into normalized activity — reasoning never crosses this
 *    boundary, and tool output stays in the artifact, not in the event stream.
 * 3. wait for a terminal state — an accepted `turn/start` means "Codex took the
 *    turn", never "the turn is done".
 *
 * Exiting safely is the supervisor's job (G05); this module only reports what the
 * native protocol said.
 */

/** Where a turn is in its life. `running` is deliberately not `ended`. */
export type CodexTurnState = "pending" | "running" | "ended";

/** How a turn reached its end. */
export type CodexTurnEndedBy = "notification" | "eof" | "interrupt-timeout" | "start-failed";

/** The native stop statuses Codex reports on `turn/completed`. */
const NATIVE_TURN_STATUSES = ["completed", "interrupted", "failed", "inProgress"] as const;
type NativeTurnStatus = (typeof NATIVE_TURN_STATUSES)[number];

export interface CodexTurnInput {
  /** The user-visible prompt. Empty prompts are rejected before any frame is sent. */
  text: string;
  /** Optional client-side correlation id echoed back on the user message item. */
  clientUserMessageId?: string;
}

export interface CodexTurnOptions {
  /** Budget for the `turn/start` RPC. */
  timeoutMs?: number;
  /** Default budget for `interrupt()` to observe a terminal state. */
  interruptTimeoutMs?: number;
  /** How long `interrupt()` waits for a queued turn to be started by Codex. */
  waitForStartMs?: number;
  now?: () => Date;
}

export interface CodexTurnOutcome {
  stopReason: StopReason;
  endedBy: CodexTurnEndedBy;
  /** The native ids, kept even when the turn ended without a confirmed status. */
  threadId: string;
  turnId: string | null;
  /** Short redacted failure text when the turn failed. */
  error: string | null;
  at: string;
}

export class CodexTurnError extends Error {
  readonly reason:
    | "invalid-input"
    | "sent-eof"
    | "rejected"
    | "timeout"
    | "closed"
    | "already-ended";

  constructor(reason: CodexTurnError["reason"], message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CodexTurnError";
    this.reason = reason;
  }
}

/** `interrupt()` was delivered but no terminal state arrived within the budget. */
export class CodexInterruptTimeoutError extends CodexTurnError {
  readonly turnId: string | null;

  constructor(turnId: string | null, timeoutMs: number) {
    super(
      "timeout",
      `Codex did not report a terminal state for turn ${turnId ?? "(unassigned)"} within ${timeoutMs}ms`,
    );
    this.name = "CodexInterruptTimeoutError";
    this.turnId = turnId;
  }
}

/** A turn handle. Events are pushed; the end is also awaitable. */
export interface CodexTurn {
  readonly threadId: string;
  /** Null until Codex assigns one: `turn/start` may answer after `turn/started`. */
  readonly turnId: string | null;
  readonly state: CodexTurnState;
  /** Everything observed so far, in order. */
  readonly history: readonly NormalizedEvent[];
  /** Resolves exactly once with the terminal outcome. */
  readonly ended: Promise<CodexTurnOutcome>;
  /** Current outcome, or null while the turn is still going. */
  readonly outcome: CodexTurnOutcome | null;
  /** Listen to projected events. Returns an unsubscribe function. */
  subscribe(listener: (event: NormalizedEvent) => void): () => void;
  /** Ask Codex to stop, then wait for the terminal state. */
  interrupt(options?: { timeoutMs?: number; waitForStartMs?: number }): Promise<CodexTurnOutcome>;
}

interface Subscription {
  listener: (event: NormalizedEvent) => void;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly settled: boolean;
  resolve(value: T): void;
}

function makeDeferred<T>(): Deferred<T> {
  let settled = false;
  let resolveFn!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolveFn = resolve;
  });
  const handle: Deferred<T> = {
    promise,
    get settled() {
      return settled;
    },
    resolve(value: T) {
      if (settled) return;
      settled = true;
      resolveFn(value);
    },
  };
  return handle;
}

/** Codex echoes provider text; keep one line and cap it so a paste cannot bloat the log. */
const MAX_ACTIVITY_TEXT = 2000;

function clip(text: string): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length <= MAX_ACTIVITY_TEXT ? flat : `${flat.slice(0, MAX_ACTIVITY_TEXT)}…`;
}

/** Items that are calls/tools rather than prose. */
const TOOL_ITEM_TYPES = new Set([
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "dynamicToolCall",
  "collabAgentToolCall",
  "webSearch",
  "imageView",
  "imageGeneration",
]);

/** Items whose content belongs to the artifact, not to the event stream. */
const SUPPRESSED_ITEM_TYPES = new Set(["reasoning", "hookPrompt", "contextCompaction"]);

interface NativeTurn {
  id?: unknown;
  status?: unknown;
  /** `null` means Codex queued the turn; it has not started yet. */
  startedAt?: unknown;
  error?: { message?: unknown } | null;
}

interface NativeItem {
  id?: unknown;
  type?: unknown;
  text?: unknown;
  command?: unknown;
  name?: unknown;
  server?: unknown;
  tool?: unknown;
}

interface Notification {
  threadId?: unknown;
  turnId?: unknown;
  turn?: NativeTurn;
  item?: NativeItem;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function mapStopReason(status: NativeTurnStatus | null, interruptRequested: boolean): StopReason {
  if (status === "completed") return interruptRequested ? "interrupted" : "completed";
  if (status === "failed") return "failed";
  if (status === "interrupted") return "interrupted";
  return "unknown";
}

class InternalTurn implements CodexTurn {
  private readonly connection: HarnessConnection;
  private readonly defaults: { interruptTimeoutMs: number; waitForStartMs: number };
  readonly threadId: string;
  readonly history: NormalizedEvent[] = [];
  readonly ended: Promise<CodexTurnOutcome>;
  private readonly settle: Deferred<CodexTurnOutcome>;
  private readonly subscriptions = new Set<Subscription>();
  private readonly seenStarted = new Set<string>();
  private readonly seenCompleted = new Set<string>();
  private readonly now: () => Date;

  turnId: string | null = null;
  state: CodexTurnState = "pending";
  outcome: CodexTurnOutcome | null = null;
  interruptRequested = false;
  /** Events that arrived before the turn id was known, replayed after adoption. */
  readonly buffered: { method: string; params: Notification }[] = [];
  /**
   * Resolves when a waiter's view of the turn changes: the id is adopted, Codex
   * announces `turn/started`, or the turn ends without ever starting.
   */
  readonly stateWaiters = new Set<() => void>();
  /** Codex confirmed the turn actually started (not just queued). */
  startedSeen = false;
  /** `turn/start` answered with `startedAt: null`, i.e. the turn is queued. */
  ackedQueued = false;

  constructor(
    connection: HarnessConnection,
    threadId: string,
    now: () => Date,
    defaults: { interruptTimeoutMs: number; waitForStartMs: number },
  ) {
    this.connection = connection;
    this.threadId = threadId;
    this.now = now;
    this.defaults = defaults;
    this.settle = makeDeferred<CodexTurnOutcome>();
    this.ended = this.settle.promise;
  }

  get settled(): boolean {
    return this.settle.settled;
  }

  interrupt(options: { timeoutMs?: number; waitForStartMs?: number } = {}): Promise<CodexTurnOutcome> {
    return interruptCodexTurn(this.connection, this, {
      timeoutMs: options.timeoutMs ?? this.defaults.interruptTimeoutMs,
      waitForStartMs: options.waitForStartMs ?? this.defaults.waitForStartMs,
      now: this.now,
    });
  }

  subscribe(listener: (event: NormalizedEvent) => void): () => void {
    const subscription: Subscription = { listener };
    this.subscriptions.add(subscription);
    return () => {
      this.subscriptions.delete(subscription);
    };
  }

  adopt(turnId: string): boolean {
    if (this.turnId === turnId) return false;
    if (this.turnId !== null) return false;
    this.turnId = turnId;
    this.releaseWaiters();
    return true;
  }

  /** Wake everything parked waiting for a state change. */
  releaseWaiters(): void {
    const waiters = [...this.stateWaiters];
    this.stateWaiters.clear();
    for (const waiter of waiters) waiter();
  }

  emit(event: NormalizedEvent): void {
    this.history.push(event);
    for (const subscription of [...this.subscriptions]) {
      try {
        subscription.listener(event);
      } catch {
        // A listener must never break the event pump.
      }
    }
  }

  finish(outcome: CodexTurnOutcome): void {
    if (this.settle.settled) return;
    this.state = "ended";
    this.outcome = outcome;
    this.settle.resolve(outcome);
    this.releaseWaiters();
  }

  /** Project one native item notification into zero or one normalized activity. */
  projectItem(phase: "started" | "completed", params: Notification): NormalizedEvent | null {
    const item = params.item;
    if (!item || typeof item !== "object") return null;
    const itemId = str(item.id) ?? "";
    const type = str(item.type) ?? "unknown";

    if (SUPPRESSED_ITEM_TYPES.has(type)) return null;

    // Dedupe: Codex re-sends an item it already reported (reconnects, replay on
    // resume). The same phase of the same item must land exactly once.
    const seen = phase === "started" ? this.seenStarted : this.seenCompleted;
    const key = itemId === "" ? `${type}:${this.history.length}` : itemId;
    if (itemId !== "") {
      if (seen.has(key)) return null;
      seen.add(key);
    }

    if (TOOL_ITEM_TYPES.has(type)) {
      return {
        type: "activity",
        at: this.now().toISOString(),
        session: { sessionId: this.threadId, harness: "codex" },
        turnId: this.turnId,
        activity: {
          kind: phase === "started" ? "tool_call" : "tool_result",
          // Tool output can carry secrets and is stored as an artifact instead;
          // the command line itself is redacted down to its tool name.
          text: null,
          tool: type,
        },
      };
    }

    if (phase === "started") {
      // Prose items only carry their content on `item/completed`; emitting a
      // placeholder here would double every message.
      return null;
    }

    if (type === "agentMessage" || type === "userMessage") {
      const text = str(item.text) ?? textOfUserInput(item);
      return {
        type: "activity",
        at: this.now().toISOString(),
        session: { sessionId: this.threadId, harness: "codex" },
        turnId: this.turnId,
        activity: { kind: "message", text: text === null ? null : clip(text), tool: null },
      };
    }

    if (type === "plan") {
      const text = str(item.text);
      return {
        type: "activity",
        at: this.now().toISOString(),
        session: { sessionId: this.threadId, harness: "codex" },
        turnId: this.turnId,
        activity: { kind: "plan", text: text === null ? null : clip(text), tool: null },
      };
    }

    return {
      type: "unknown",
      at: this.now().toISOString(),
      session: { sessionId: this.threadId, harness: "codex" },
      nativeType: `item:${type}`,
    };
  }
}

function textOfUserInput(item: NativeItem): string | null {
  const content = (item as { content?: unknown }).content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    const record = asRecord(block);
    if (!record) continue;
    const text = str(record.text);
    if (text !== null) parts.push(text);
  }
  return parts.length === 0 ? null : parts.join(" ");
}

/**
 * Notification router shared by every turn on one connection.
 *
 * Codex multiplexes all threads over one stream, so the router owns the mapping
 * from native ids to the turn handles this process is watching, and it is the
 * only place that decides "late", "duplicate" and "foreign".
 */
class TurnBroker {
  private readonly live = new Map<string, InternalTurn>();
  private unbound: InternalTurn[] = [];
  /** Notifications seen before any turn claimed them (id unknown at the time). */
  private readonly early = new Map<string, { method: string; params: Notification }[]>();
  private readonly disposers: (() => void)[] = [];
  private readonly now: () => Date;
  lateEvents = 0;

  constructor(connection: HarnessConnection, now: () => Date) {
    this.now = now;
    this.disposers.push(
      connection.onNotification("turn/started", (params) => this.onStarted(params as Notification)),
      connection.onNotification("turn/completed", (params) =>
        this.onCompleted(params as Notification),
      ),
      connection.onNotification("item/started", (params) =>
        this.onItem("started", params as Notification),
      ),
      connection.onNotification("item/completed", (params) =>
        this.onItem("completed", params as Notification),
      ),
    );
  }

  register(turn: InternalTurn): void {
    this.unbound.push(turn);
  }

  /** Move a turn from "waiting for an id" to "addressable by id". */
  bind(turn: InternalTurn, turnId: string): void {
    this.unbound = this.unbound.filter((candidate) => candidate !== turn);
    if (this.live.has(turnId)) {
      // Two watchers on one native turn would double every event.
      this.lateEvents += 1;
      return;
    }
    this.live.set(turnId, turn);
    const buffered = this.early.get(turnId);
    if (buffered) {
      this.early.delete(turnId);
      for (const entry of buffered) this.dispatch(turn, entry.method, entry.params);
    }
  }

  release(turn: InternalTurn): void {
    this.unbound = this.unbound.filter((candidate) => candidate !== turn);
    if (turn.turnId !== null) this.live.delete(turn.turnId);
  }

  dispose(): void {
    for (const disposer of this.disposers) disposer();
    this.disposers.length = 0;
    this.live.clear();
    this.unbound = [];
    this.early.clear();
  }

  private onStarted(params: Notification | null): void {
    if (!params) return;
    const turnId = str(params.turn?.id);
    if (turnId === null) {
      this.lateEvents += 1;
      return;
    }
    const turn = this.live.get(turnId) ?? this.takeUnbound();
    if (!turn) {
      this.remember(turnId, "turn/started", params);
      return;
    }
    this.bind(turn, turnId);
    this.dispatch(turn, "turn/started", params);
  }

  private onCompleted(params: Notification | null): void {
    if (!params) return;
    const turnId = str(params.turn?.id);
    if (turnId === null) {
      this.lateEvents += 1;
      return;
    }
    const turn = this.live.get(turnId);
    if (!turn) {
      this.remember(turnId, "turn/completed", params);
      return;
    }
    this.dispatch(turn, "turn/completed", params);
  }

  private onItem(phase: "started" | "completed", params: Notification | null): void {
    if (!params) return;
    const turnId = str(params.turnId) ?? str(params.turn?.id);
    if (turnId === null) {
      this.lateEvents += 1;
      return;
    }
    const turn = this.live.get(turnId);
    if (!turn) {
      // A late item after the turn ended, or another process's turn.
      this.remember(turnId, phase === "started" ? "item/started" : "item/completed", params);
      this.lateEvents += 1;
      return;
    }
    this.dispatch(turn, phase === "started" ? "item/started" : "item/completed", params);
  }

  private takeUnbound(): InternalTurn | null {
    return this.unbound[0] ?? null;
  }

  private remember(turnId: string, method: string, params: Notification): void {
    const list = this.early.get(turnId) ?? [];
    if (list.length >= 64) return;
    list.push({ method, params });
    this.early.set(turnId, list);
  }

  private dispatch(turn: InternalTurn, method: string, params: Notification): void {
    if (turn.state === "ended") {
      this.lateEvents += 1;
      return;
    }

    if (method === "turn/started") {
      if (turn.state === "running" && turn.turnId !== null) {
        // Duplicate of the start we already recorded.
        this.lateEvents += 1;
        return;
      }
      turn.state = "running";
      turn.startedSeen = true;
      turn.releaseWaiters();
      turn.emit({
        type: "started",
        at: this.now().toISOString(),
        session: { sessionId: turn.threadId, harness: "codex" },
        turnId: turn.turnId,
      });
      return;
    }

    if (method === "turn/completed") {
      const status = str(params.turn?.status);
      const native = (NATIVE_TURN_STATUSES as readonly string[]).includes(status ?? "")
        ? (status as NativeTurnStatus)
        : null;
      const errorMessage = str(params.turn?.error?.message);
      const stopReason = mapStopReason(native, turn.interruptRequested);
      turn.finish({
        stopReason,
        endedBy: "notification",
        threadId: turn.threadId,
        turnId: turn.turnId,
        error: stopReason === "failed" ? (errorMessage === null ? null : clip(errorMessage)) : null,
        at: this.now().toISOString(),
      });
      turn.emit({
        type: "ended",
        at: this.now().toISOString(),
        session: { sessionId: turn.threadId, harness: "codex" },
        turnId: turn.turnId,
        stopReason: turn.outcome?.stopReason ?? stopReason,
        error: turn.outcome?.error ?? null,
      });
      this.release(turn);
      return;
    }

    const event = turn.projectItem(method === "item/started" ? "started" : "completed", params);
    if (event !== null) turn.emit(event);
  }
}

const brokers = new WeakMap<HarnessConnection, TurnBroker>();

function brokerFor(connection: HarnessConnection, now: () => Date): TurnBroker {
  const existing = brokers.get(connection);
  if (existing) return existing;
  const created = new TurnBroker(connection, now);
  brokers.set(connection, created);
  return created;
}

/** Drop the router for a connection. Tests and shutdown paths use this. */
export function resetCodexTurns(connection: HarnessConnection): void {
  brokers.get(connection)?.dispose();
  brokers.delete(connection);
}

export const DEFAULT_TURN_TIMEOUT_MS = 10_000;
export const DEFAULT_INTERRUPT_TIMEOUT_MS = 30_000;
export const DEFAULT_WAIT_FOR_START_MS = 10_000;

/**
 * Send a prompt as a new turn and return its handle.
 *
 * The subscription is installed before the request goes out, because Codex may
 * emit `turn/started` (and even `turn/completed`) before it answers `turn/start`.
 */
export async function startCodexTurn(
  connection: HarnessConnection,
  thread: CodexThread,
  input: CodexTurnInput,
  options: CodexTurnOptions = {},
): Promise<CodexTurn> {
  if (typeof input.text !== "string" || input.text.trim() === "") {
    throw new CodexTurnError("invalid-input", "a turn needs a non-empty prompt");
  }

  const now = options.now ?? (() => new Date());
  const broker = brokerFor(connection, now);
  const turn = new InternalTurn(connection, thread.threadId, now, {
    interruptTimeoutMs: options.interruptTimeoutMs ?? DEFAULT_INTERRUPT_TIMEOUT_MS,
    waitForStartMs: options.waitForStartMs ?? DEFAULT_WAIT_FOR_START_MS,
  });
  broker.register(turn);

  // Subscribe first: the native turn may be announced before we learn its id.
  const params: Record<string, unknown> = {
    threadId: thread.threadId,
    input: [{ type: "text", text: input.text }],
  };
  if (input.clientUserMessageId !== undefined) {
    params.clientUserMessageId = input.clientUserMessageId;
  }

  try {
    const response = await connection.request<{ turn?: NativeTurn }>("turn/start", params, {
      timeoutMs: options.timeoutMs ?? DEFAULT_TURN_TIMEOUT_MS,
    });
    const turnId = str(response?.turn?.id);
    if (turnId === null) {
      throw new CodexTurnError(
        "rejected",
        "Codex accepted turn/start without a turn id; the turn cannot be tracked",
      );
    }
    if (turn.adopt(turnId)) broker.bind(turn, turnId);
    // An accepted turn is a running turn, never a finished one. A native
    // `startedAt: null` is the one exception: Codex acknowledges queued turns
    // that way, and such a turn has not started yet.
    const queued = response?.turn?.startedAt === null;
    if (queued) turn.ackedQueued = true;
    else turn.startedSeen = true;
    if (turn.state === "pending") turn.state = "running";
    turn.releaseWaiters();
    return turn;
  } catch (error) {
    broker.release(turn);
    const name = (error as { name?: string } | null)?.name;
    if (error instanceof CodexTurnError) throw error;

    if (name === "JsonlClosedError") {
      // The request was written but the stream died before an answer: Codex may
      // or may not have a turn. Reporting `completed` here would be a lie and
      // reporting `failed` would hide an orphan turn, so the turn is recorded as
      // unknown with whatever reference exists.
      const sent = (error as { sent?: unknown }).sent === true;
      const outcome: CodexTurnOutcome = {
        stopReason: "unknown",
        endedBy: "eof",
        threadId: thread.threadId,
        turnId: turn.turnId,
        error: sent ? "connection closed after turn/start was sent" : null,
        at: now().toISOString(),
      };
      turn.finish(outcome);
      turn.emit({
        type: "unknown",
        at: outcome.at,
        session: { sessionId: thread.threadId, harness: "codex" },
        nativeType: sent ? "turn/start:sent-then-eof" : "turn/start:unsent-eof",
      });
      return turn;
    }

    if (name === "JsonlTimeoutError") {
      throw new CodexTurnError("timeout", "Codex did not answer turn/start in time", {
        cause: error,
      });
    }
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === "number") {
      throw new CodexTurnError(
        "rejected",
        `Codex refused turn/start: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    throw new CodexTurnError("closed", "turn/start failed", { cause: error });
  }
}

/** Attach to the current broker for a connection (used by interrupt plumbing). */
export function codexTurnBroker(connection: HarnessConnection): TurnBroker | undefined {
  return brokers.get(connection);
}

/**
 * Ask Codex to interrupt a turn and wait for its terminal state.
 *
 * `turn/interrupt` requires the native turn id, which a queued turn may not have
 * yet, so this waits for `turn/started` first. The call returns only after a
 * terminal state — "interrupt sent" is not "turn over", and the supervisor needs
 * the difference to decide whether the runtime can be torn down.
 */
export async function interruptCodexTurn(
  connection: HarnessConnection,
  turn: CodexTurn,
  options: { timeoutMs?: number; waitForStartMs?: number; now?: () => Date } = {},
): Promise<CodexTurnOutcome> {
  const internal = turn as unknown as InternalTurn;
  if (internal.outcome !== null) return internal.outcome;

  const now = options.now ?? (() => new Date());
  const waitForStartMs = options.waitForStartMs ?? DEFAULT_WAIT_FOR_START_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_INTERRUPT_TIMEOUT_MS;

  await waitForStart(internal, waitForStartMs);
  if (internal.outcome !== null) return internal.outcome;
  if (!internal.startedSeen || internal.turnId === null) {
    // Queued but never started: Codex has no turn to interrupt yet, and it may
    // never start one. Refusing is honest; pretending we cancelled would not be.
    throw new CodexInterruptTimeoutError(null, waitForStartMs);
  }
  const turnId = internal.turnId;

  internal.interruptRequested = true;
  try {
    await connection.request("turn/interrupt", { threadId: internal.threadId, turnId }, {
      timeoutMs: DEFAULT_TURN_TIMEOUT_MS,
    });
  } catch (error) {
    // A turn that ended while the interrupt was in flight is a success story;
    // the native error then describes a race, not a failure to stop.
    if (internal.outcome !== null) return internal.outcome;
    throw new CodexTurnError(
      "rejected",
      `Codex refused turn/interrupt: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  const outcome = await Promise.race([
    internal.ended,
    new Promise<null>((resolve) => {
      const timer = setTimeout(() => resolve(null), timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (outcome === null) throw new CodexInterruptTimeoutError(turnId, timeoutMs);
  return outcome;
}

/** Park until Codex says the turn started, it ends, or the budget runs out. */
function waitForStart(turn: InternalTurn, timeoutMs: number): Promise<boolean> {
  if (turn.startedSeen) return Promise.resolve(true);
  if (turn.outcome !== null) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (): void => {
      if (done) return;
      done = true;
      turn.stateWaiters.delete(settle);
      if (timer !== undefined) clearTimeout(timer);
      resolve(turn.startedSeen);
    };
    // Parking on a notified list rather than polling: a turn that ends without
    // ever being started (start failed) must wake the waiter immediately, not
    // after the whole budget.
    turn.stateWaiters.add(settle);
    timer = setTimeout(settle, timeoutMs);
    timer.unref?.();
  });
}

/** Exposed for tests: how many notifications were judged late, duplicate or foreign. */
export function codexTurnLateEvents(connection: HarnessConnection): number {
  return brokers.get(connection)?.lateEvents ?? 0;
}
