/**
 * Codex approval requests, projected onto the normalized contract.
 *
 * Codex asks the client for permission mid-turn by issuing a *reverse request*:
 * a JSON-RPC request the client must answer, and the answer decides what happens
 * to that one action. This module answers those requests — and only those.
 *
 * Four properties matter more than anything else here:
 *
 * 1. **No permanent approval.** The native protocol offers `acceptForSession`,
 *    `acceptWithExecpolicyAmendment` and `applyNetworkPolicyAmendment`. Each one
 *    stores a rule that removes a future prompt, i.e. it grants permission nobody
 *    saw. None of them is offered, accepted or forwarded here. A decision answers
 *    one request, once. Standing policy lives in the platform (project role and
 *    policy version, RP-Q10), never in a harness's approval cache.
 *
 * 2. **The scope cannot grow.** A caller may only return a decision from
 *    `APPROVAL_DECISIONS`, and each maps to a native decision that cannot extend
 *    the agent's reach. An unknown or widening decision is refused locally rather
 *    than forwarded, because forwarding it would be a grant.
 *
 * 3. **One answer per request.** Each native request is answered exactly once.
 *    The transport answers a reverse request with whatever its handler resolves
 *    to, so the handler returns a promise that settles once; a second attempt to
 *    answer the same approval is rejected before it can touch that promise.
 *
 * 4. **Fail closed.** An unanswered request resolves as `decline` after a
 *    timeout, and a request kind this runner does not implement is answered with
 *    an error (never with an `accept`).
 */

import type { ApprovalScope, HarnessSessionRef, NormalizedApprovalEvent } from "@rotaryphone/contracts";
import type { HarnessConnection } from "../jsonl.ts";

/** The two approval requests the locked-down Codex build emits for `turn/start` turns. */
export const CODEX_APPROVAL_METHODS = [
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
] as const;
export type CodexApprovalMethod = (typeof CODEX_APPROVAL_METHODS)[number];

/**
 * Codex server requests this runner recognises but deliberately does not answer.
 * Refusing them means the agent cannot obtain a grant through a channel that is
 * not wired to a human decision.
 */
export const UNSUPPORTED_CODEX_REQUESTS = [
  "item/permissions/requestApproval",
  "item/tool/requestUserInput",
  "mcpServer/elicitation/request",
  "applyPatchApproval",
  "execCommandApproval",
] as const;

/** What the platform may ask for. Deliberately narrower than the native set. */
export const APPROVAL_DECISIONS = ["allow", "deny", "deny_and_interrupt"] as const;
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];

/**
 * Native decisions each method may be answered with. `acceptForSession` and the
 * amendment variants are absent on purpose — see the module comment.
 */
const NATIVE_DECISION_TABLE: Readonly<Record<CodexApprovalMethod, Readonly<Record<ApprovalDecision, string>>>> = {
  "item/commandExecution/requestApproval": {
    allow: "accept",
    deny: "decline",
    deny_and_interrupt: "cancel",
  },
  "item/fileChange/requestApproval": {
    allow: "accept",
    deny: "decline",
    deny_and_interrupt: "cancel",
  },
};

/** Native decisions this runner will never send, whatever the caller asks for. */
export const WIDENING_NATIVE_DECISIONS = [
  "acceptForSession",
  "acceptWithExecpolicyAmendment",
  "applyNetworkPolicyAmendment",
] as const;

const SCOPE_BY_METHOD: Readonly<Record<CodexApprovalMethod, ApprovalScope>> = {
  "item/commandExecution/requestApproval": "execute",
  "item/fileChange/requestApproval": "write",
};

/** One pending or answered approval, as the platform sees it. */
export interface CodexApprovalRequest {
  /** Stable id the platform uses to answer. Derived from native fields. */
  approvalId: string;
  method: CodexApprovalMethod;
  threadId: string;
  turnId: string;
  itemId: string;
  scope: ApprovalScope;
  /** Redacted, one-line description written for the deciding human. */
  summary: string;
  /** The only decisions the platform may return. */
  alternatives: readonly ApprovalDecision[];
  /** True while the request is still waiting for an answer. */
  pending: boolean;
  receivedAt: string;
}

/** What happened, kept so a decision can be audited after the fact. */
export interface CodexApprovalReceipt {
  approvalId: string;
  method: string;
  threadId: string | null;
  turnId: string | null;
  itemId: string | null;
  decision: ApprovalDecision | "refused" | "timed-out";
  /** The native decision that was actually written back. */
  nativeDecision: string | null;
  at: string;
  /** False when only a timeout or refusal produced the outcome. */
  sent: boolean;
  /** How many later attempts were rejected locally. */
  duplicateAttempts: number;
}

export type CodexApprovalFailure =
  | "unknown-approval"
  | "already-answered"
  | "invalid-decision"
  | "widening-decision"
  | "malformed-request"
  | "closed";

export class CodexApprovalError extends Error {
  readonly reason: CodexApprovalFailure;

  constructor(reason: CodexApprovalFailure, message: string) {
    super(message);
    this.name = "CodexApprovalError";
    this.reason = reason;
  }
}

export interface CodexApprovalOptions {
  /**
   * How long a request may wait for a human before it is answered `decline`.
   * `0` disables the timer, which is only reasonable when the caller guarantees
   * an answer. Defaults to `DEFAULT_APPROVAL_TIMEOUT_MS`.
   */
  timeoutMs?: number;
  /** Diagnostics sink. Never part of the RPC stream. */
  logger?: { warn?(message: string): void; debug?(message: string): void };
  /** Clock, injectable for tests. */
  now?: () => Date;
}

export const DEFAULT_APPROVAL_TIMEOUT_MS = 5 * 60_000;

/** Summaries are one line and short: they are read next to a button. */
const MAX_SUMMARY_LENGTH = 300;
const MAX_RECEIPTS = 200;

/** Patterns that must never reach a human-facing summary. */
const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/gu,
  /\bBearer\s+[A-Za-z0-9._-]{8,}/giu,
  /\b(?:api[_-]?key|access[_-]?token|password|secret)\s*[:=]\s*\S+/giu,
];

function redact(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, "[redacted]");
  return out;
}

function clip(text: string): string {
  const flattened = redact(text).replace(/\s+/gu, " ").trim();
  return flattened.length <= MAX_SUMMARY_LENGTH ? flattened : `${flattened.slice(0, MAX_SUMMARY_LENGTH)}…`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function isApprovalMethod(method: string): method is CodexApprovalMethod {
  return (CODEX_APPROVAL_METHODS as readonly string[]).includes(method);
}

interface PendingApproval {
  request: CodexApprovalRequest;
  timer: ReturnType<typeof setTimeout> | null;
  settled: boolean;
  /** Settles the reverse request the transport is awaiting. */
  resolve: (result: { decision: string } | Promise<never>) => void;
  reject: (error: Error) => void;
}

interface BrokerState {
  pending: Map<string, PendingApproval>;
  receipts: CodexApprovalReceipt[];
  listeners: Set<(request: CodexApprovalRequest) => void>;
  disposers: Array<() => void>;
  options: CodexApprovalOptions;
}

const brokers = new WeakMap<HarnessConnection, BrokerState>();

function stateFor(connection: HarnessConnection, options: CodexApprovalOptions): BrokerState {
  const existing = brokers.get(connection);
  if (existing) return existing;

  const state: BrokerState = {
    pending: new Map(),
    receipts: [],
    listeners: new Set(),
    disposers: [],
    options,
  };
  brokers.set(connection, state);

  for (const method of UNSUPPORTED_CODEX_REQUESTS) {
    state.disposers.push(connection.handleRequest(method, refuseHandler(state, method)));
  }
  for (const method of CODEX_APPROVAL_METHODS) {
    state.disposers.push(connection.handleRequest(method, handleInbound(state, method)));
  }
  return state;
}

/**
 * Answers an unsupported request with an error. An error response grants
 * nothing, and it makes the agent fail the action instead of silently
 * continuing as if the permission had been given.
 */
function refuseHandler(state: BrokerState, method: string) {
  return (params: unknown): never => {
    const body = asRecord(params);
    state.options.logger?.warn?.(`refusing unsupported Codex request ${method}`);
    recordReceipt(state, {
      approvalId: `refused:${method}`,
      method,
      threadId: str(body?.threadId),
      turnId: str(body?.turnId),
      itemId: str(body?.itemId),
      decision: "refused",
      nativeDecision: null,
      sent: true,
      duplicateAttempts: 0,
    });
    throw Object.assign(new Error(`method not supported by this runner: ${method}`), { code: -32601 });
  };
}

function handleInbound(state: BrokerState, method: CodexApprovalMethod) {
  return (params: unknown): Promise<{ decision: string }> =>
    new Promise<{ decision: string }>((resolve, reject) => {
      const body = asRecord(params);
      // `itemId`, `turnId`, `threadId` and a numeric `startedAtMs` are required by
      // both locked schemas; their absence means this is not the request we think
      // it is, and guessing would answer something we did not understand.
      const itemId = str(body?.itemId);
      const threadId = str(body?.threadId);
      const turnId = str(body?.turnId);
      if (!itemId || !threadId || !turnId || typeof body?.startedAtMs !== "number") {
        reject(
          Object.assign(new Error(`malformed ${method} request: missing required fields`), { code: -32602 }),
        );
        return;
      }

      const approvalId = `codex:${method}:${itemId}`;
      const request: CodexApprovalRequest = {
        approvalId,
        method,
        threadId,
        turnId,
        itemId,
        scope: SCOPE_BY_METHOD[method],
        summary: summarise(method, body),
        alternatives: APPROVAL_DECISIONS,
        pending: true,
        receivedAt: (state.options.now?.() ?? new Date()).toISOString(),
      };

      const timeoutMs = state.options.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
      const timer =
        timeoutMs > 0 ? setTimeout(() => timeOut(state, request), timeoutMs) : null;
      timer?.unref?.();

      state.pending.set(approvalId, { request, timer, settled: false, resolve, reject });
      for (const listener of state.listeners) listener(request);
    });
}

/** One line, redacted, and specific enough to decide on. */
function summarise(method: CodexApprovalMethod, body: Record<string, unknown>): string {
  const reason = str(body.reason);
  const suffix = reason === null ? "" : `（${reason}）`;
  if (method === "item/fileChange/requestApproval") {
    const paths = Array.isArray(body.fileChanges)
      ? body.fileChanges
          .map((entry) => str(asRecord(entry)?.path))
          .filter((path): path is string => path !== null)
      : [];
    const target = paths.length > 0 ? paths.join(", ") : `条目 ${String(body.itemId)}`;
    return clip(`写入文件：${target}${suffix}`);
  }
  const command = str(body.command);
  return clip(`执行命令：${command ?? `条目 ${String(body.itemId)}`}${suffix}`);
}

/**
 * Fail closed. Releasing the agent is the unsafe default, so a request nobody
 * answered is declined rather than left pending forever.
 */
function timeOut(state: BrokerState, request: CodexApprovalRequest): void {
  const entry = state.pending.get(request.approvalId);
  if (!entry || entry.settled) return;
  entry.settled = true;
  entry.request.pending = false;
  if (entry.timer) clearTimeout(entry.timer);
  state.options.logger?.warn?.(`approval ${request.approvalId} timed out; denying`);
  recordReceipt(state, {
    approvalId: request.approvalId,
    method: request.method,
    threadId: request.threadId,
    turnId: request.turnId,
    itemId: request.itemId,
    decision: "timed-out",
    nativeDecision: NATIVE_DECISION_TABLE[request.method].deny,
    sent: true,
    duplicateAttempts: 0,
  });
  entry.resolve({ decision: NATIVE_DECISION_TABLE[request.method].deny });
}

function recordReceipt(
  state: BrokerState,
  receipt: Omit<CodexApprovalReceipt, "at">,
): CodexApprovalReceipt {
  const full: CodexApprovalReceipt = {
    ...receipt,
    at: (state.options.now?.() ?? new Date()).toISOString(),
  };
  state.receipts.push(full);
  if (state.receipts.length > MAX_RECEIPTS) state.receipts.shift();
  return full;
}

/**
 * Registers the approval handlers on a connection. Idempotent per connection:
 * registering twice does not double-dispatch, so it is safe for a caller that
 * cannot tell whether a previous attempt already ran.
 */
export function registerCodexApprovals(
  connection: HarnessConnection,
  options: CodexApprovalOptions = {},
): void {
  stateFor(connection, options);
}

/** Every request still waiting for an answer, oldest first. */
export function listCodexApprovals(connection: HarnessConnection): readonly CodexApprovalRequest[] {
  const state = brokers.get(connection);
  if (!state) return [];
  // Settled entries stay in the map so a late second answer can be recognised and
  // rejected; they are not "pending" and must not be listed as such.
  return [...state.pending.values()].filter((entry) => !entry.settled).map((entry) => entry.request);
}

/** Receipts, oldest first, capped at `MAX_RECEIPTS`. */
export function codexApprovalReceipts(connection: HarnessConnection): readonly CodexApprovalReceipt[] {
  return brokers.get(connection)?.receipts ?? [];
}

/** Listen for new approval requests. Returns an unsubscribe function. */
export function onCodexApproval(
  connection: HarnessConnection,
  listener: (request: CodexApprovalRequest) => void,
  options: CodexApprovalOptions = {},
): () => void {
  const state = stateFor(connection, options);
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

/**
 * Answers one approval request, exactly once.
 *
 * `allow` writes the native `accept`; `deny` writes `decline`;
 * `deny_and_interrupt` writes `cancel`, which also ends the turn. Anything else
 * is refused locally — in particular the session-scoped and amendment decisions,
 * which would grant permission beyond this one request.
 */
export function respondApproval(
  connection: HarnessConnection,
  approvalId: string,
  decision: ApprovalDecision,
): CodexApprovalReceipt {
  const state = brokers.get(connection);
  if (!state) {
    throw new CodexApprovalError("unknown-approval", `no approval ${approvalId} is registered`);
  }
  if (!(APPROVAL_DECISIONS as readonly string[]).includes(decision)) {
    // Covers `acceptForSession`, `acceptWithExecpolicyAmendment` and anything
    // else a caller might forward from the native vocabulary.
    if ((WIDENING_NATIVE_DECISIONS as readonly string[]).includes(decision)) {
      throw new CodexApprovalError(
        "widening-decision",
        `decision ${String(decision)} would grant permission beyond this request and is never sent`,
      );
    }
    throw new CodexApprovalError("invalid-decision", `unrecognised decision ${String(decision)}`);
  }

  const entry = state.pending.get(approvalId);
  if (!entry) {
    throw new CodexApprovalError("unknown-approval", `no approval ${approvalId} is registered`);
  }
  if (entry.settled) {
    const previous = [...state.receipts].reverse().find((receipt) => receipt.approvalId === approvalId);
    if (previous) previous.duplicateAttempts += 1;
    throw new CodexApprovalError(
      "already-answered",
      `approval ${approvalId} was already answered as ${previous?.decision ?? "unknown"}`,
    );
  }
  if (connection.isClosed) {
    throw new CodexApprovalError("closed", "connection closed before the approval could be answered");
  }

  const native = NATIVE_DECISION_TABLE[entry.request.method][decision];
  entry.settled = true;
  entry.request.pending = false;
  if (entry.timer) clearTimeout(entry.timer);

  // The transport answers the correlated native request with exactly this value,
  // on the same connection that asked. Nothing is broadcast and no new request
  // is opened.
  entry.resolve({ decision: native });
  return recordReceipt(state, {
    approvalId: entry.request.approvalId,
    method: entry.request.method,
    threadId: entry.request.threadId,
    turnId: entry.request.turnId,
    itemId: entry.request.itemId,
    decision,
    nativeDecision: native,
    sent: true,
    duplicateAttempts: 0,
  });
}

/** Drops handlers, timers and state for a connection. Used when a runtime ends. */
export function resetCodexApprovals(connection: HarnessConnection): void {
  const state = brokers.get(connection);
  if (!state) return;
  for (const entry of state.pending.values()) {
    if (entry.timer) clearTimeout(entry.timer);
    if (!entry.settled) {
      // Closing the connection is not a grant: settle the reverse request with a
      // refusal so the transport never writes an `accept` it was not given.
      entry.settled = true;
      entry.request.pending = false;
      entry.reject(Object.assign(new Error("connection closed before approval"), { code: -32800 }));
    }
  }
  for (const dispose of state.disposers) dispose();
  brokers.delete(connection);
}

/** Projects a request onto the normalized approval event. */
export function toApprovalEvent(
  request: CodexApprovalRequest,
  session: HarnessSessionRef,
): NormalizedApprovalEvent {
  return {
    type: "approval",
    at: request.receivedAt,
    session,
    approvalId: request.approvalId,
    scope: request.scope,
    summary: request.summary,
  };
}

export { isApprovalMethod };
