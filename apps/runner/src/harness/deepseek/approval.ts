/**
 * ACP permission requests (`session/request_permission`), projected onto the
 * normalized contract.
 *
 * The agent decides the shape of the question: it sends a list of
 * `PermissionOption`s, each with an `optionId`, a `name` and a `kind`. The client
 * may only answer by `optionId`, or with the `cancelled` outcome. Two things
 * follow, and both are the point of this module:
 *
 * 1. **`allow_always` and `reject_always` are permanent grants.** Their own
 *    schema descriptions say so ("remember the choice"). Selecting one lets a
 *    single click remove every future prompt for that operation. They are never
 *    selected, never offered to the platform, and never forwarded — even when
 *    they are the only allow-ish option the agent sent, in which case `allow`
 *    fails instead of silently becoming a standing grant. Standing policy belongs
 *    to the platform (project role and policy version, RP-Q10).
 *
 * 2. **An option id is only valid for the request that offered it.** Ids are
 *    scoped to one request and go stale as soon as the request settles or the
 *    turn is cancelled. Answering with an id that is not in *this* request's
 *    option list, or answering a request that already settled, is refused locally
 *    instead of being written back — the agent would otherwise receive a
 *    selection it never offered.
 *
 * Fail-closed by default: a request nobody answers is answered with `reject_once`
 * when the agent offered one and with the `cancelled` outcome otherwise, and a
 * cancellation of the turn settles every pending permission request of that
 * session with `cancelled`, as the protocol requires.
 */

import type { ApprovalScope, HarnessSessionRef, NormalizedApprovalEvent } from "@rotaryphone/contracts";
import type { HarnessConnection } from "../jsonl.ts";

/** The ACP method this module owns. */
export const ACP_PERMISSION_METHOD = "session/request_permission" as const;

/** Option kinds ACP defines for a permission request. */
export const PERMISSION_OPTION_KINDS = ["allow_once", "allow_always", "reject_once", "reject_always"] as const;
export type PermissionOptionKind = (typeof PERMISSION_OPTION_KINDS)[number];

/**
 * Kinds that store the decision. The schema text for each is "… and remember the
 * choice", so selecting one is a standing grant. Never selected by this runner.
 */
export const PERMANENT_OPTION_KINDS = ["allow_always", "reject_always"] as const;

/** What the platform may ask for. Deliberately narrower than the ACP vocabulary. */
export const PERMISSION_DECISIONS = ["allow", "deny", "cancel"] as const;
export type PermissionDecision = (typeof PERMISSION_DECISIONS)[number];

/** What was written back. `cancelled` carries no option id. */
export type PermissionOutcome =
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" };

export type AcpApprovalFailure =
  | "unknown-approval"
  | "already-answered"
  | "invalid-decision"
  | "wrong-session"
  | "expired-option"
  | "no-one-time-option"
  | "malformed-request"
  | "closed";

export class AcpApprovalError extends Error {
  readonly reason: AcpApprovalFailure;

  constructor(reason: AcpApprovalFailure, message: string) {
    super(message);
    this.name = "AcpApprovalError";
    this.reason = reason;
  }
}

/** One offered option, filtered to what this runner will ever present or select. */
export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: PermissionOptionKind;
  /** False for `allow_always` / `reject_always`: shown, never selectable. */
  oneTime: boolean;
}

/** One pending or answered permission request, as the platform sees it. */
export interface AcpApprovalRequest {
  approvalId: string;
  sessionId: string;
  toolCallId: string;
  /** Tool name when the agent sent one; otherwise the human-readable title. */
  tool: string;
  /** Redacted, one-line description written for the deciding human. */
  summary: string;
  scope: ApprovalScope;
  /** Every option the agent offered, permanent ones included but flagged. */
  options: readonly AcpPermissionOption[];
  /** The only decisions the platform may return. */
  alternatives: readonly PermissionDecision[];
  pending: boolean;
  receivedAt: string;
}

/**
 * `delivery` records how far the answer got. `unknown` is a real state here: the
 * answer is handed to the transport as the handler's return value, so once it is
 * resolved the connection may still close before the frame is written.
 */
export type AcpApprovalDelivery = "sent" | "unknown";

export interface AcpApprovalReceipt {
  approvalId: string;
  sessionId: string | null;
  toolCallId: string | null;
  decision: PermissionDecision | "timed-out" | "refused";
  optionId: string | null;
  outcome: "selected" | "cancelled" | null;
  delivery: AcpApprovalDelivery;
  at: string;
  duplicateAttempts: number;
}

export interface AcpApprovalOptions {
  /**
   * How long a request may wait for a human before it is failed closed. `0`
   * disables the timer, which is only reasonable when the caller guarantees an
   * answer.
   */
  timeoutMs?: number;
  logger?: { warn?(message: string): void; debug?(message: string): void };
  now?: () => Date;
}

export const DEFAULT_PERMISSION_TIMEOUT_MS = 5 * 60_000;

const MAX_SUMMARY_LENGTH = 300;
const MAX_RECEIPTS = 200;

const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/gu,
  /\bBearer\s+[A-Za-z0-9._-]{8,}/giu,
  /\b(?:api[_-]?key|access[_-]?token|password|secret)\s*[:=]\s*\S+/giu,
];

/** Tool kinds that mean the request is about writing, executing or reaching the network. */
const SCOPE_BY_TOOL_KIND: Readonly<Record<string, ApprovalScope>> = {
  read: "read",
  search: "read",
  fetch: "network",
  execute: "execute",
  edit: "write",
  delete: "write",
  move: "write",
};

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

function isOptionKind(value: unknown): value is PermissionOptionKind {
  return typeof value === "string" && (PERMISSION_OPTION_KINDS as readonly string[]).includes(value);
}

/** Reads the agent's option list, dropping entries this runner cannot act on. */
export function readPermissionOptions(raw: unknown): AcpPermissionOption[] {
  if (!Array.isArray(raw)) return [];
  const options: AcpPermissionOption[] = [];
  for (const entry of raw) {
    const body = asRecord(entry);
    const optionId = str(body?.optionId);
    const name = str(body?.name);
    const kind = body?.kind;
    if (optionId === null || name === null || !isOptionKind(kind)) continue;
    options.push({
      optionId,
      name,
      kind,
      oneTime: !(PERMANENT_OPTION_KINDS as readonly string[]).includes(kind),
    });
  }
  return options;
}

/**
 * The option this runner would select for a decision, or `null` when it refuses.
 *
 * `allow` resolves only to `allow_once`. A request whose only allow-ish option is
 * `allow_always` returns `null`, so the caller fails instead of turning one click
 * into a standing grant.
 */
export function selectOption(
  options: readonly AcpPermissionOption[],
  decision: PermissionDecision,
): AcpPermissionOption | null {
  if (decision === "allow") {
    return options.find((option) => option.kind === "allow_once") ?? null;
  }
  if (decision === "deny") {
    return options.find((option) => option.kind === "reject_once") ?? null;
  }
  return null; // `cancel` is answered with the `cancelled` outcome, not an option.
}

interface PendingApproval {
  request: AcpApprovalRequest;
  timer: ReturnType<typeof setTimeout> | null;
  settled: boolean;
  resolve: (outcome: PermissionOutcome) => void;
  reject: (error: Error) => void;
}

interface BrokerState {
  pending: Map<string, PendingApproval>;
  receipts: AcpApprovalReceipt[];
  listeners: Set<(request: AcpApprovalRequest) => void>;
  disposers: Array<() => void>;
  options: AcpApprovalOptions;
  /** Counter used to keep approval ids unique when a tool call asks twice. */
  sequence: number;
}

const brokers = new WeakMap<HarnessConnection, BrokerState>();

function stateFor(connection: HarnessConnection, options: AcpApprovalOptions): BrokerState {
  const existing = brokers.get(connection);
  if (existing) return existing;

  const state: BrokerState = {
    pending: new Map(),
    receipts: [],
    listeners: new Set(),
    disposers: [],
    options,
    sequence: 0,
  };
  brokers.set(connection, state);
  state.disposers.push(connection.handleRequest(ACP_PERMISSION_METHOD, handleInbound(state)));
  return state;
}

function handleInbound(state: BrokerState) {
  return (params: unknown): Promise<PermissionOutcome> =>
    new Promise<PermissionOutcome>((resolve, reject) => {
      const body = asRecord(params);
      const sessionId = str(body?.sessionId);
      const toolCall = asRecord(body?.toolCall);
      const toolCallId = str(toolCall?.toolCallId);
      if (sessionId === null || toolCallId === null || !Array.isArray(body?.options)) {
        // `sessionId`, `toolCall` and `options` are required by the ACP v1 schema;
        // without them there is nothing to bind an answer to.
        reject(
          Object.assign(new Error(`malformed ${ACP_PERMISSION_METHOD} request: missing required fields`), {
            code: -32602,
          }),
        );
        return;
      }

      state.sequence += 1;
      const approvalId = `acp:${sessionId}:${toolCallId}:${state.sequence}`;
      const options = readPermissionOptions(body.options);
      const tool = str(toolCall?.name) ?? str(toolCall?.title) ?? toolCallId;

      const request: AcpApprovalRequest = {
        approvalId,
        sessionId,
        toolCallId,
        tool,
        summary: summarise(tool, toolCall ?? {}),
        scope: SCOPE_BY_TOOL_KIND[str(toolCall?.kind) ?? ""] ?? "other",
        options,
        alternatives: PERMISSION_DECISIONS,
        pending: true,
        receivedAt: (state.options.now?.() ?? new Date()).toISOString(),
      };

      const timeoutMs = state.options.timeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS;
      const timer = timeoutMs > 0 ? setTimeout(() => timeOut(state, request), timeoutMs) : null;
      timer?.unref?.();

      state.pending.set(approvalId, { request, timer, settled: false, resolve, reject });
      for (const listener of state.listeners) listener(request);
    });
}

function summarise(tool: string, toolCall: Record<string, unknown>): string {
  const title = str(toolCall.title);
  const locations = Array.isArray(toolCall.locations)
    ? toolCall.locations
        .map((entry) => str(asRecord(entry)?.path))
        .filter((path): path is string => path !== null)
    : [];
  const where = locations.length > 0 ? `（${locations.join(", ")}）` : "";
  return clip(`${tool}：${title ?? tool}${where}`);
}

function timeOut(state: BrokerState, request: AcpApprovalRequest): void {
  const entry = state.pending.get(request.approvalId);
  if (!entry || entry.settled) return;
  entry.settled = true;
  entry.request.pending = false;
  if (entry.timer) clearTimeout(entry.timer);
  state.options.logger?.warn?.(`permission ${request.approvalId} timed out; failing closed`);

  // Fail closed. Prefer the agent's own one-time rejection so it sees a normal
  // refusal; fall back to `cancelled`, which ACP defines as "no selection".
  const rejection = selectOption(request.options, "deny");
  const outcome: PermissionOutcome =
    rejection === null ? { outcome: "cancelled" } : { outcome: "selected", optionId: rejection.optionId };
  recordReceipt(state, {
    approvalId: request.approvalId,
    sessionId: request.sessionId,
    toolCallId: request.toolCallId,
    decision: "timed-out",
    optionId: rejection?.optionId ?? null,
    outcome: outcome.outcome,
    delivery: "sent",
    duplicateAttempts: 0,
  });
  entry.resolve(outcome);
}

function recordReceipt(state: BrokerState, receipt: Omit<AcpApprovalReceipt, "at">): AcpApprovalReceipt {
  const full: AcpApprovalReceipt = { ...receipt, at: (state.options.now?.() ?? new Date()).toISOString() };
  state.receipts.push(full);
  if (state.receipts.length > MAX_RECEIPTS) state.receipts.shift();
  return full;
}

/**
 * Registers the permission handler on a connection. Idempotent per connection:
 * registering twice does not double-dispatch, so it is safe for a caller that
 * cannot tell whether a previous attempt already ran.
 */
export function registerAcpApprovals(connection: HarnessConnection, options: AcpApprovalOptions = {}): void {
  stateFor(connection, options);
}

/** Every request still waiting for an answer, oldest first. */
export function listAcpApprovals(connection: HarnessConnection): readonly AcpApprovalRequest[] {
  const state = brokers.get(connection);
  if (!state) return [];
  // Answered requests stay in the map so a late second answer can be recognised
  // and rejected; they are not "pending" and must not be listed as such.
  return [...state.pending.values()].filter((entry) => !entry.settled).map((entry) => entry.request);
}

/** Receipts, oldest first, capped at `MAX_RECEIPTS`. */
export function acpApprovalReceipts(connection: HarnessConnection): readonly AcpApprovalReceipt[] {
  return brokers.get(connection)?.receipts ?? [];
}

/** Listen for new permission requests. Returns an unsubscribe function. */
export function onAcpApproval(
  connection: HarnessConnection,
  listener: (request: AcpApprovalRequest) => void,
  options: AcpApprovalOptions = {},
): () => void {
  const state = stateFor(connection, options);
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

/**
 * Answers one permission request, exactly once, with a one-time option.
 *
 * `allow` selects `allow_once`; `deny` selects `reject_once`; `cancel` answers
 * with the `cancelled` outcome. A request with no `allow_once` option cannot be
 * allowed — it fails with `no-one-time-option` rather than falling back to
 * `allow_always`.
 */
export function respondPermission(
  connection: HarnessConnection,
  approvalId: string,
  decision: PermissionDecision,
  expected?: { sessionId?: string },
): AcpApprovalReceipt {
  const state = brokers.get(connection);
  if (!state) {
    throw new AcpApprovalError("unknown-approval", `no permission request ${approvalId} is registered`);
  }
  if (!(PERMISSION_DECISIONS as readonly string[]).includes(decision)) {
    if ((PERMANENT_OPTION_KINDS as readonly string[]).includes(String(decision))) {
      throw new AcpApprovalError(
        "invalid-decision",
        `permanent option kind ${String(decision)} would remember the choice and is never selected`,
      );
    }
    throw new AcpApprovalError("invalid-decision", `unrecognised decision ${String(decision)}`);
  }

  const entry = state.pending.get(approvalId);
  if (!entry) {
    throw new AcpApprovalError("unknown-approval", `no permission request ${approvalId} is registered`);
  }
  // A decision taken in one session must never answer another session's request.
  if (expected?.sessionId !== undefined && expected.sessionId !== entry.request.sessionId) {
    throw new AcpApprovalError(
      "wrong-session",
      `permission request ${approvalId} belongs to session ${entry.request.sessionId}, not ${expected.sessionId}`,
    );
  }
  if (entry.settled) {
    const previous = [...state.receipts].reverse().find((receipt) => receipt.approvalId === approvalId);
    if (previous) previous.duplicateAttempts += 1;
    throw new AcpApprovalError(
      "already-answered",
      `permission request ${approvalId} was already answered as ${previous?.decision ?? "unknown"}`,
    );
  }
  if (connection.isClosed) {
    throw new AcpApprovalError("closed", "connection closed before the permission could be answered");
  }

  let outcome: PermissionOutcome;
  let optionId: string | null = null;
  if (decision === "cancel") {
    outcome = { outcome: "cancelled" };
  } else {
    const option = selectOption(entry.request.options, decision);
    if (option === null && decision === "allow") {
      throw new AcpApprovalError(
        "no-one-time-option",
        `permission request ${approvalId} offers no allow_once option; refusing to grant a standing permission`,
      );
    }
    if (option === null) {
      // No `reject_once` offered: `cancelled` is the protocol's "no selection".
      outcome = { outcome: "cancelled" };
    } else {
      optionId = option.optionId;
      outcome = { outcome: "selected", optionId };
    }
  }

  entry.settled = true;
  entry.request.pending = false;
  if (entry.timer) clearTimeout(entry.timer);

  // The transport answers the correlated reverse request with this value on the
  // same connection that asked. No option id is derived or remembered here: the
  // answer is exactly one of the ids this request offered.
  entry.resolve(outcome);
  return recordReceipt(state, {
    approvalId: entry.request.approvalId,
    sessionId: entry.request.sessionId,
    toolCallId: entry.request.toolCallId,
    decision,
    optionId,
    outcome: outcome.outcome,
    // The frame may still fail to write after the value leaves this module; the
    // honest answer is `unknown`, never a claim that the agent received it.
    delivery: connection.isClosed ? "unknown" : "sent",
    duplicateAttempts: 0,
  });
}

/**
 * Answers with a specific one-time `optionId` the platform chose from
 * `request.options`. Used when the UI shows the agent's own labels.
 */
export function respondPermissionWithOption(
  connection: HarnessConnection,
  approvalId: string,
  optionId: string,
  expected?: { sessionId?: string },
): AcpApprovalReceipt {
  const state = brokers.get(connection);
  const entry = state?.pending.get(approvalId);
  if (!state || !entry) {
    throw new AcpApprovalError("unknown-approval", `no permission request ${approvalId} is registered`);
  }
  if (expected?.sessionId !== undefined && expected.sessionId !== entry.request.sessionId) {
    throw new AcpApprovalError(
      "wrong-session",
      `permission request ${approvalId} belongs to session ${entry.request.sessionId}, not ${expected.sessionId}`,
    );
  }

  const option = entry.request.options.find((candidate) => candidate.optionId === optionId);
  if (option === undefined) {
    // Either a stale id from an earlier request or a fabricated one. Both would
    // put a selection on the wire that the agent never offered.
    throw new AcpApprovalError(
      "expired-option",
      `option ${optionId} is not part of permission request ${approvalId}`,
    );
  }
  if (!option.oneTime) {
    throw new AcpApprovalError(
      "invalid-decision",
      `option ${optionId} is ${option.kind}, which remembers the choice, and is never selected`,
    );
  }
  if (entry.settled) {
    throw new AcpApprovalError("already-answered", `permission request ${approvalId} was already answered`);
  }
  if (connection.isClosed) {
    throw new AcpApprovalError("closed", "connection closed before the permission could be answered");
  }

  entry.settled = true;
  entry.request.pending = false;
  if (entry.timer) clearTimeout(entry.timer);
  entry.resolve({ outcome: "selected", optionId });
  return recordReceipt(state, {
    approvalId: entry.request.approvalId,
    sessionId: entry.request.sessionId,
    toolCallId: entry.request.toolCallId,
    decision: option.kind === "allow_once" ? "allow" : "deny",
    optionId,
    outcome: "selected",
    delivery: connection.isClosed ? "unknown" : "sent",
    duplicateAttempts: 0,
  });
}

/**
 * Settles every pending permission request of one session with `cancelled`.
 *
 * ACP requires exactly this when the client sends `session/cancel`: the agent
 * must not be left waiting for an answer to a turn that is already over.
 */
export function cancelSessionApprovals(connection: HarnessConnection, sessionId: string): number {
  const state = brokers.get(connection);
  if (!state) return 0;
  let cancelled = 0;
  for (const entry of state.pending.values()) {
    if (entry.request.sessionId !== sessionId || entry.settled) continue;
    entry.settled = true;
    entry.request.pending = false;
    if (entry.timer) clearTimeout(entry.timer);
    entry.resolve({ outcome: "cancelled" });
    recordReceipt(state, {
      approvalId: entry.request.approvalId,
      sessionId: entry.request.sessionId,
      toolCallId: entry.request.toolCallId,
      decision: "cancel",
      optionId: null,
      outcome: "cancelled",
      delivery: "sent",
      duplicateAttempts: 0,
    });
    cancelled += 1;
  }
  return cancelled;
}

/** Drops handlers, timers and state for a connection. Used when a runtime ends. */
export function resetAcpApprovals(connection: HarnessConnection): void {
  const state = brokers.get(connection);
  if (!state) return;
  for (const entry of state.pending.values()) {
    if (entry.timer) clearTimeout(entry.timer);
    if (!entry.settled) {
      entry.settled = true;
      entry.request.pending = false;
      // Closing is not a grant: the reverse request settles as an error.
      entry.reject(Object.assign(new Error("connection closed before permission"), { code: -32800 }));
    }
  }
  for (const dispose of state.disposers) dispose();
  brokers.delete(connection);
}

/** Projects a request onto the normalized approval event. */
export function toAcpApprovalEvent(
  request: AcpApprovalRequest,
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
