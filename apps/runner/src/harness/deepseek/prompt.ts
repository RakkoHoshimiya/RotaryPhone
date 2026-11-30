import type { HarnessConnection } from "../jsonl.ts";
import type { DeepseekSession } from "./session.ts";
import type { NormalizedEvent, StopReason } from "@rotaryphone/contracts";

/**
 * DeepSeek ACP prompt lifecycle.
 *
 * A prompt is one request/response pair with an unbounded stream of
 * `session/update` notifications hanging off it. This module owns exactly that:
 *
 * 1. subscribe before sending — the agent starts streaming updates the moment it
 *    accepts the prompt, which can be before the receipt lands.
 * 2. merge updates with the final response — one ordered history per session.
 * 3. drain on cancel, stop reconciling when delivery is unknown — if the receipt
 *    failed but the frame may have been written, the transcript is untrustworthy
 *    and a second prompt would add a second turn on top of a possibly-queued one.
 *
 * Closing the session is a separate, explicit call; whether the platform can tear
 * a runtime down is the supervisor's problem (G05).
 */

export type DeepseekPromptState = "pending" | "running" | "ended";

/** How the prompt reached its end. */
export type DeepseekPromptEndedBy =
  | "response"
  | "delivery-unknown"
  | "eof"
  | "cancel-timeout";

/** Whether the agent definitely took the prompt. */
export type DeepseekPromptDelivery = "delivered" | "unknown" | "not-sent";

/** The ACP stop reasons, as locked by the v1 schema. */
export const ACP_STOP_REASONS = [
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
] as const;
export type AcpStopReason = (typeof ACP_STOP_REASONS)[number];

export interface DeepseekPromptInput {
  /** The user-visible prompt. Empty prompts are refused before any frame is sent. */
  text: string;
}

export interface DeepseekPromptOptions {
  /** Budget for the whole prompt. Omit for the default (30 minutes). */
  timeoutMs?: number;
  /** Default budget for `cancel()` to observe the terminal response. */
  cancelTimeoutMs?: number;
  now?: () => Date;
}

export interface DeepseekPromptOutcome {
  stopReason: StopReason;
  /** The native stop reason when the agent reported one. */
  nativeStopReason: AcpStopReason | null;
  endedBy: DeepseekPromptEndedBy;
  sessionId: string;
  delivery: DeepseekPromptDelivery;
  /** Short redacted failure text, when the prompt failed. */
  error: string | null;
  at: string;
}

export type DeepseekPromptFailure =
  | "invalid-input"
  | "rejected"
  | "timeout"
  | "closed"
  | "already-ended"
  | "unknown-session";

export class DeepseekPromptError extends Error {
  readonly reason: DeepseekPromptFailure;
  readonly code: number | null;

  constructor(
    reason: DeepseekPromptFailure,
    message: string,
    options?: { code?: number | null; cause?: unknown },
  ) {
    super(message, { cause: options?.cause });
    this.name = "DeepseekPromptError";
    this.reason = reason;
    this.code = options?.code ?? null;
  }
}

/** The cancel was delivered but the agent never returned a terminal response. */
export class DeepseekCancelTimeoutError extends Error {
  readonly sessionId: string;
  readonly timeoutMs: number;

  constructor(sessionId: string, timeoutMs: number) {
    super(`DeepSeek did not finish prompt for session ${sessionId} within ${timeoutMs}ms of cancel`);
    this.name = "DeepseekCancelTimeoutError";
    this.sessionId = sessionId;
    this.timeoutMs = timeoutMs;
  }
}

export interface DeepseekPrompt {
  readonly sessionId: string;
  readonly state: DeepseekPromptState;
  /** Everything observed so far, in order. */
  readonly history: readonly NormalizedEvent[];
  /** Resolves exactly once with the terminal outcome. */
  readonly ended: Promise<DeepseekPromptOutcome>;
  readonly outcome: DeepseekPromptOutcome | null;
  /** `unknown` means the receipt failed and the prompt may still be queued. */
  readonly delivery: DeepseekPromptDelivery;
  subscribe(listener: (event: NormalizedEvent) => void): () => void;
  /** Ask the agent to stop, then drain until the terminal response. */
  cancel(options?: { timeoutMs?: number }): Promise<DeepseekPromptOutcome>;
}

/**
 * Map an ACP stop reason onto the platform's coarse vocabulary.
 *
 * `max_tokens` and `max_turn_requests` are truncations, not successes: reporting
 * them as `completed` would let a half-finished turn be treated as a finished
 * work order. `refusal` is its own platform reason.
 */
export function mapStopReason(native: string | null): StopReason {
  switch (native) {
    case "end_turn":
      return "completed";
    case "cancelled":
      return "canceled";
    case "refusal":
      return "refused";
    case "max_tokens":
    case "max_turn_requests":
      return "failed";
    default:
      return "unknown";
  }
}

export function isAcpStopReason(value: unknown): value is AcpStopReason {
  return typeof value === "string" && (ACP_STOP_REASONS as readonly string[]).includes(value);
}

/** Updates whose content is model reasoning and must never cross the boundary. */
const SUPPRESSED_UPDATES = new Set(["agent_thought_chunk", "compaction_summary_chunk"]);

const MESSAGE_UPDATES = new Set([
  "user_message_chunk",
  "agent_message_chunk",
  "session_message",
  "session_message_chunk",
]);

/** Updates that only carry housekeeping state; they become `status` activity. */
const STATUS_UPDATES = new Set([
  "usage_update",
  "current_mode_update",
  "config_option_update",
  "available_commands_update",
  "session_info_update",
  "plan_update",
  "plan_removed",
  "notice",
  "compaction_update",
  "subagent_update",
  "state_update",
]);

const MAX_ACTIVITY_TEXT = 2000;

function clip(text: string): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length <= MAX_ACTIVITY_TEXT ? flat : `${flat.slice(0, MAX_ACTIVITY_TEXT)}…`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** Flatten one ACP content block into text, without keeping the block itself. */
function contentText(content: unknown): string | null {
  const block = asRecord(content);
  if (!block) return null;
  const text = str(block.text);
  if (text !== null) return clip(text);
  const type = str(block.type);
  if (type === null) return null;
  // Images/audio/resources have no textual payload we may forward verbatim.
  return `[${type}]`;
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
  return {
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
}

/** One `session/update` notification payload. */
interface Notification {
  sessionId?: unknown;
  update?: Record<string, unknown> | null;
}

class InternalPrompt implements DeepseekPrompt {
  readonly sessionId: string;
  readonly history: NormalizedEvent[] = [];
  readonly ended: Promise<DeepseekPromptOutcome>;
  private readonly settle: Deferred<DeepseekPromptOutcome>;
  private readonly subscriptions = new Set<Subscription>();
  private readonly seenToolCalls = new Set<string>();
  private readonly connection: HarnessConnection;
  private readonly now: () => Date;
  private readonly defaults: { cancelTimeoutMs: number };

  state: DeepseekPromptState = "pending";
  outcome: DeepseekPromptOutcome | null = null;
  deliveryState: DeepseekPromptDelivery = "not-sent";
  cancelRequested = false;
  /** Set once the prompt must not be reconciled any further. */
  untrusted = false;

  constructor(
    connection: HarnessConnection,
    sessionId: string,
    now: () => Date,
    defaults: { cancelTimeoutMs: number },
  ) {
    this.connection = connection;
    this.sessionId = sessionId;
    this.now = now;
    this.defaults = defaults;
    this.settle = makeDeferred<DeepseekPromptOutcome>();
    this.ended = this.settle.promise;
  }

  get delivery(): DeepseekPromptDelivery {
    return this.deliveryState;
  }

  subscribe(listener: (event: NormalizedEvent) => void): () => void {
    const subscription: Subscription = { listener };
    this.subscriptions.add(subscription);
    return () => {
      this.subscriptions.delete(subscription);
    };
  }

  cancel(options: { timeoutMs?: number } = {}): Promise<DeepseekPromptOutcome> {
    return cancelDeepseekPrompt(this.connection, this, {
      timeoutMs: options.timeoutMs ?? this.defaults.cancelTimeoutMs,
      now: this.now,
    });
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

  finish(outcome: DeepseekPromptOutcome): void {
    if (this.settle.settled) return;
    this.state = "ended";
    this.outcome = outcome;
    this.settle.resolve(outcome);
  }

  /** Project one `session/update` into zero or one normalized event. */
  projectUpdate(update: Record<string, unknown>): NormalizedEvent | null {
    const kind = str(update.sessionUpdate);
    if (kind === null) return null;
    if (SUPPRESSED_UPDATES.has(kind)) return null;

    if (MESSAGE_UPDATES.has(kind)) {
      const text = contentText(update.content);
      return {
        type: "activity",
        at: this.now().toISOString(),
        session: { sessionId: this.sessionId, harness: "deepseek-acp" },
        turnId: null,
        activity: { kind: "message", text, tool: null },
      };
    }

    if (kind === "plan") {
      return {
        type: "activity",
        at: this.now().toISOString(),
        session: { sessionId: this.sessionId, harness: "deepseek-acp" },
        turnId: null,
        activity: { kind: "plan", text: clip(planText(update.entries)), tool: null },
      };
    }

    if (kind === "tool_call") {
      const id = str(update.toolCallId);
      if (id !== null) {
        if (this.seenToolCalls.has(id)) return null;
        this.seenToolCalls.add(id);
      }
      return {
        type: "activity",
        at: this.now().toISOString(),
        session: { sessionId: this.sessionId, harness: "deepseek-acp" },
        turnId: null,
        activity: {
          kind: "tool_call",
          // The title names the call; the content (output) stays in the artifact.
          text: clip(str(update.title) ?? str(update.name) ?? ""),
          tool: str(update.name) ?? str(update.kind),
        },
      };
    }

    if (kind === "tool_call_update") {
      const status = str(update.status);
      const finished = status === "completed" || status === "failed";
      return {
        type: "activity",
        at: this.now().toISOString(),
        session: { sessionId: this.sessionId, harness: "deepseek-acp" },
        turnId: null,
        activity: {
          kind: finished ? "tool_result" : "status",
          text: finished ? clip(str(update.title) ?? status ?? "") : status,
          tool: str(update.name) ?? str(update.kind),
        },
      };
    }

    if (STATUS_UPDATES.has(kind)) {
      return {
        type: "activity",
        at: this.now().toISOString(),
        session: { sessionId: this.sessionId, harness: "deepseek-acp" },
        turnId: null,
        activity: { kind: "status", text: statusText(kind, update), tool: null },
      };
    }

    // Unknown semantics are still delivered, labelled with the native name.
    return {
      type: "unknown",
      at: this.now().toISOString(),
      session: { sessionId: this.sessionId, harness: "deepseek-acp" },
      nativeType: `session/update:${kind}`,
    };
  }
}

function planText(entries: unknown): string {
  if (!Array.isArray(entries)) return "";
  const parts: string[] = [];
  for (const entry of entries) {
    const record = asRecord(entry);
    if (!record) continue;
    const content = str(record.content);
    if (content === null) continue;
    const status = str(record.status);
    parts.push(status === null ? content : `${content} (${status})`);
  }
  return parts.join("; ");
}

function statusText(kind: string, update: Record<string, unknown>): string {
  if (kind === "usage_update") {
    const used = typeof update.used === "number" ? update.used : null;
    const size = typeof update.size === "number" ? update.size : null;
    if (used !== null && size !== null) return `usage ${used}/${size}`;
  }
  const detail = str(update.currentModeId) ?? str(update.configId) ?? str(update.title);
  return detail === null ? kind : `${kind}: ${detail}`;
}

/** Routes `session/update` notifications for one connection to one prompt. */
class PromptBroker {
  readonly live = new Map<string, InternalPrompt>();
  lateEvents = 0;
  private readonly offUpdate: () => void;

  constructor(connection: HarnessConnection) {
    this.offUpdate = connection.onNotification("session/update", (params) => {
      this.onUpdate(params as Notification | null);
    });
  }

  register(prompt: InternalPrompt): void {
    this.live.set(prompt.sessionId, prompt);
  }

  release(prompt: InternalPrompt): void {
    if (this.live.get(prompt.sessionId) === prompt) this.live.delete(prompt.sessionId);
  }

  dispose(): void {
    this.offUpdate();
    this.live.clear();
  }

  private onUpdate(params: Notification | null): void {
    if (!params) return;
    const sessionId = str(params.sessionId);
    if (sessionId === null) {
      this.lateEvents += 1;
      return;
    }
    const prompt = this.live.get(sessionId);
    if (!prompt) {
      this.lateEvents += 1;
      return;
    }
    if (prompt.state === "ended" || prompt.untrusted) {
      // After a terminal response (or once delivery is unknown) the stream is
      // no longer this prompt's story; counting it is more honest than merging.
      this.lateEvents += 1;
      return;
    }
    const update = asRecord(params.update);
    if (!update) {
      this.lateEvents += 1;
      return;
    }
    prompt.state = "running";
    const event = prompt.projectUpdate(update);
    if (event !== null) prompt.emit(event);
  }
}

const brokers = new WeakMap<HarnessConnection, PromptBroker>();

function brokerFor(connection: HarnessConnection): PromptBroker {
  const existing = brokers.get(connection);
  if (existing) return existing;
  const created = new PromptBroker(connection);
  brokers.set(connection, created);
  return created;
}

export function resetDeepseekPrompts(connection: HarnessConnection): void {
  brokers.get(connection)?.dispose();
  brokers.delete(connection);
}

/** Exposed for tests: notifications not attributable to a live prompt. */
export function deepseekPromptLateEvents(connection: HarnessConnection): number {
  return brokers.get(connection)?.lateEvents ?? 0;
}

export const DEFAULT_PROMPT_TIMEOUT_MS = 30 * 60_000;
export const DEFAULT_CANCEL_TIMEOUT_MS = 60_000;

/**
 * Send a prompt on an established session.
 *
 * Returns the handle synchronously, because the caller needs it while the prompt
 * is still running: to subscribe, and above all to cancel. Awaiting the receipt
 * would mean the handle only appears once the turn is already over. Every outcome
 * — including a refusal — lands on `prompt.ended`; only programmer errors (an
 * empty prompt, a session without an id) throw.
 *
 * Registration happens before the frame is written, because the agent starts
 * emitting `session/update` as soon as it accepts the prompt. The state chain
 * (`session` → `started` → `ended`) is emitted up front so a turn that ends with
 * no activity at all is still readable end to end.
 */
export function startDeepseekPrompt(
  connection: HarnessConnection,
  session: DeepseekSession,
  input: DeepseekPromptInput,
  options: DeepseekPromptOptions = {},
): DeepseekPrompt {
  if (typeof input.text !== "string" || input.text.trim() === "") {
    throw new DeepseekPromptError("invalid-input", "a prompt needs non-empty text");
  }
  if (typeof session.sessionId !== "string" || session.sessionId === "") {
    throw new DeepseekPromptError("unknown-session", "the session has no id");
  }

  const now = options.now ?? (() => new Date());
  const broker = brokerFor(connection);
  const prompt = new InternalPrompt(connection, session.sessionId, now, {
    cancelTimeoutMs: options.cancelTimeoutMs ?? DEFAULT_CANCEL_TIMEOUT_MS,
  });
  broker.register(prompt);

  prompt.emit({
    type: "session",
    at: now().toISOString(),
    session: { sessionId: prompt.sessionId, harness: "deepseek-acp" },
  });
  prompt.state = "running";
  prompt.emit({
    type: "started",
    at: now().toISOString(),
    session: { sessionId: prompt.sessionId, harness: "deepseek-acp" },
    turnId: null,
  });

  const finishWith = (outcome: Omit<DeepseekPromptOutcome, "sessionId" | "at">): void => {
    prompt.finish({ ...outcome, sessionId: prompt.sessionId, at: now().toISOString() });
    broker.release(prompt);
  };

  connection
    .request<{ stopReason?: unknown }>(
      "session/prompt",
      { sessionId: prompt.sessionId, prompt: [{ type: "text", text: input.text }] },
      { timeoutMs: options.timeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS },
    )
    .then((response) => {
      prompt.deliveryState = "delivered";
      const native = str(response?.stopReason);
      const stopReason = mapStopReason(native);
      finishWith({
        stopReason,
        nativeStopReason: isAcpStopReason(native) ? native : null,
        endedBy: "response",
        delivery: "delivered",
        error: stopReason === "failed" && native !== null ? `stop reason ${native}` : null,
      });
      prompt.emit({
        type: "ended",
        at: now().toISOString(),
        session: { sessionId: prompt.sessionId, harness: "deepseek-acp" },
        turnId: null,
        stopReason,
        error: prompt.outcome?.error ?? null,
      });
    })
    .catch((error: unknown) => {
      const name = (error as { name?: string } | null)?.name;
      const code = (error as { code?: unknown } | null)?.code;
      const numeric = typeof code === "number" ? code : null;
      const message = error instanceof Error ? clip(error.message) : "session/prompt failed";

      if (numeric !== null && !isAmbiguousPeerError(numeric)) {
        // The peer answered and did not take the prompt: nothing is queued.
        finishWith({
          stopReason: "failed",
          nativeStopReason: null,
          endedBy: "response",
          delivery: "not-sent",
          error: message,
        });
        prompt.emit({
          type: "ended",
          at: now().toISOString(),
          session: { sessionId: prompt.sessionId, harness: "deepseek-acp" },
          turnId: null,
          stopReason: "failed",
          error: message,
        });
        return;
      }

      // A timeout, a dead stream or an internal error: the frame may already be
      // queued, so the transcript is untrustworthy and nothing may be reconciled
      // onto it. A retry here would stack a second turn on the first.
      const unsent =
        name === "JsonlClosedError" && (error as { sent?: unknown }).sent === false;
      prompt.deliveryState = unsent ? "not-sent" : "unknown";
      prompt.untrusted = true;
      finishWith({
        stopReason: "unknown",
        nativeStopReason: null,
        endedBy: unsent ? "eof" : "delivery-unknown",
        delivery: prompt.deliveryState,
        error: message,
      });
      prompt.emit({
        type: "unknown",
        at: now().toISOString(),
        session: { sessionId: prompt.sessionId, harness: "deepseek-acp" },
        nativeType: unsent ? "session/prompt:unsent-eof" : "session/prompt:sent-then-eof",
      });
    });

  return prompt;
}

/**
 * Peer errors that do not prove the prompt was refused.
 *
 * `-32603` (internal error) is raised both before and after a prompt is accepted,
 * so it cannot be used to decide that nothing was queued.
 */
function isAmbiguousPeerError(code: number): boolean {
  return code === -32603;
}

/**
 * Cancel a running prompt and drain until the agent answers.
 *
 * `session/cancel` is a notification: success means "the agent heard us", never
 * "the turn is over". Only the terminal `session/prompt` response ends the prompt.
 */
export async function cancelDeepseekPrompt(
  connection: HarnessConnection,
  prompt: DeepseekPrompt,
  options: { timeoutMs?: number; now?: () => Date } = {},
): Promise<DeepseekPromptOutcome> {
  const internal = prompt as unknown as InternalPrompt;
  if (internal.outcome !== null) return internal.outcome;

  const timeoutMs = options.timeoutMs ?? DEFAULT_CANCEL_TIMEOUT_MS;
  internal.cancelRequested = true;
  connection.notify("session/cancel", { sessionId: internal.sessionId });

  const outcome = await Promise.race([
    internal.ended,
    new Promise<null>((resolve) => {
      const timer = setTimeout(() => resolve(null), timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (outcome === null) {
    throw new DeepseekCancelTimeoutError(internal.sessionId, timeoutMs);
  }
  return outcome;
}

export interface CloseSessionResult {
  /** False when the agent does not advertise `session/close`. */
  supported: boolean;
  closed: boolean;
}

/**
 * Close a session when the agent supports it.
 *
 * ACP makes `session/close` optional, so this discovers support by attempting the
 * call: method-not-found means "not available", not "failure". Anything else is
 * propagated, because a session that refused to close is a real problem.
 */
export async function closeDeepseekSession(
  connection: HarnessConnection,
  session: DeepseekSession | string,
  options: { timeoutMs?: number } = {},
): Promise<CloseSessionResult> {
  const sessionId = typeof session === "string" ? session : session.sessionId;
  if (typeof sessionId !== "string" || sessionId === "") {
    throw new DeepseekPromptError("unknown-session", "the session has no id");
  }
  try {
    await connection.request(
      "session/close",
      { sessionId },
      { timeoutMs: options.timeoutMs ?? 10_000 },
    );
    return { supported: true, closed: true };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === -32601) return { supported: false, closed: false };
    throw new DeepseekPromptError(
      "rejected",
      `DeepSeek refused session/close: ${error instanceof Error ? error.message : String(error)}`,
      { code: typeof code === "number" ? code : null, cause: error },
    );
  }
}
