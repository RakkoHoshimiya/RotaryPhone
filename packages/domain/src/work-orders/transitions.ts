/**
 * Work-order state machine.
 *
 * Pure functions only: no database, no clock, no side effects. The caller is
 * responsible for locking and persisting the transition it is told to make.
 */

/** Every state a work order can be in. */
export const WORK_ORDER_STATES = [
  "draft",
  "ready",
  "queued",
  "running",
  "waiting_input",
  "canceling",
  "review",
  "blocked",
  "failed",
  "done",
  "canceled",
] as const;

export type WorkOrderState = (typeof WORK_ORDER_STATES)[number];

/** Terminal states: a work order here keeps its conclusion forever. */
export const TERMINAL_STATES: readonly WorkOrderState[] = ["done", "canceled"];

/** Events a work order can receive. */
export const WORK_ORDER_EVENTS = [
  "publish", // draft -> ready (发布包)
  "discard", // draft -> canceled
  "enqueue", // ready -> queued (Agent 进入排队)
  "start", // ready|queued -> running
  "claim_stop", // queued -> canceling (已领取时申请停止)
  "stop", // running|waiting_input -> canceling
  "request_input", // running -> waiting_input
  "answer", // waiting_input -> running
  "submit", // running -> review
  "approve", // review -> done
  "rework", // review -> ready (获准返工)
  "reject", // review -> blocked (审核退回)
  "block", // any active -> blocked
  "fail", // running -> failed
  "resume", // blocked|failed -> ready
  "cancel", // most non-terminal -> canceled
  "confirm_exit", // canceling -> canceled
  "mark_unknown", // canceling -> blocked (进程状态未知)
] as const;

export type WorkOrderEvent = (typeof WORK_ORDER_EVENTS)[number];

/** Who is asking. A human may start a work order directly from ready. */
export type ActorKind = "human" | "agent" | "system";

/** How the work order is executed. Manual orders never pass through queued. */
export type ExecutionMode = "agent" | "manual";

export interface TransitionInput {
  from: WorkOrderState;
  event: WorkOrderEvent;
  mode: ExecutionMode;
  actorKind: ActorKind;
  /** Human-readable justification. Required for review rejections. */
  reason?: string | null;
}

export interface TransitionResult {
  next: WorkOrderState;
  /** True when the target state demands a recorded reason from the caller. */
  requiresReason: boolean;
}

/** Raised when a transition is not permitted. Carries why, for the API layer. */
export class IllegalTransitionError extends Error {
  readonly from: WorkOrderState;
  readonly event: WorkOrderEvent;
  readonly reason: string;

  constructor(from: WorkOrderState, event: WorkOrderEvent, detail: string) {
    super(`transition ${from} --${event}--> rejected: ${detail}`);
    this.name = "IllegalTransitionError";
    this.from = from;
    this.event = event;
    this.reason = detail;
  }
}

type Rule = {
  to: WorkOrderState;
  /** Optional narrowing beyond the base state table. */
  allow?: (input: TransitionInput) => string | null;
  needsReason?: boolean;
};

/**
 * The business table from RP-W01, transcribed literally:
 * `from -> event -> to`, with the condition column turned into predicates.
 */
const TABLE: Readonly<Record<WorkOrderState, Partial<Record<WorkOrderEvent, Rule>>>> = {
  draft: {
    publish: { to: "ready" },
    discard: { to: "canceled" },
  },
  ready: {
    enqueue: {
      to: "queued",
      // Only agent orders queue. A manual order is started by an authorized
      // human and goes straight to running.
      allow: (i) =>
        i.mode === "agent" ? null : "manual orders never enter the queued state",
    },
    start: {
      to: "running",
      // The mirror image of `enqueue`: `ready` may only be started by hand. An
      // agent order has to go through `queued` first, because that is where the
      // native start confirmation lives — and that confirmation is the only thing
      // proving a runner actually picked the work up.
      allow: (i) => (i.mode === "manual" ? null : "agent orders must enqueue before starting"),
    },
    block: { to: "blocked" },
    cancel: { to: "canceled" },
  },
  queued: {
    start: {
      to: "running",
      // Native confirmation must arrive before a queued order starts running.
      allow: (i) => (i.actorKind === "system" ? null : "queued orders start only on native confirmation"),
    },
    claim_stop: { to: "canceling" },
    block: { to: "blocked" },
    cancel: { to: "canceled" },
  },
  running: {
    request_input: { to: "waiting_input" },
    submit: { to: "review" },
    fail: { to: "failed" },
    block: { to: "blocked" },
    stop: { to: "canceling" },
  },
  waiting_input: {
    answer: { to: "running" },
    fail: { to: "failed" },
    block: { to: "blocked" },
    stop: { to: "canceling" },
  },
  canceling: {
    confirm_exit: { to: "canceled" },
    mark_unknown: { to: "blocked" },
  },
  review: {
    approve: { to: "done" },
    reject: { to: "blocked", needsReason: true },
    rework: { to: "ready" },
    block: { to: "blocked" },
    cancel: { to: "canceled" },
  },
  blocked: {
    resume: { to: "ready" },
    cancel: { to: "canceled" },
  },
  failed: {
    resume: { to: "ready" },
    cancel: { to: "canceled" },
  },
  // Terminal states accept nothing: a fix is a new work order, not a reopen.
  done: {},
  canceled: {},
};

/** True for `done` and `canceled`. */
export function isTerminal(state: WorkOrderState): boolean {
  return TERMINAL_STATES.includes(state);
}

/** True when the mode/actor pair may act at all. */
function actorCanAct(input: TransitionInput): string | null {
  // A system principal may only drive state that tracks the runner's own
  // observations (start on confirmation, exit confirmation), never author a
  // human decision such as approving review.
  if (input.actorKind === "system" && input.event === "approve") {
    return "approval requires a human or agent decision, not a system event";
  }
  if (input.mode === "manual" && input.actorKind === "agent") {
    return "a manual work order cannot be driven by an agent";
  }
  return null;
}

/**
 * Compute the next state, or throw `IllegalTransitionError`.
 *
 * Checks, in order: terminal guard, event existence, actor/mode legality, the
 * row-specific condition, and finally the reason requirement.
 */
export function assertTransition(input: TransitionInput): TransitionResult {
  const { from, event } = input;

  if (isTerminal(from)) {
    throw new IllegalTransitionError(from, event, "terminal state cannot be reopened");
  }

  // `TABLE` is a plain object literal, so `TABLE["toString"]` and
  // `row["constructor"]` resolve up the prototype chain to a function — truthy,
  // and therefore "a rule exists". A caller passing an unvalidated state or event
  // name got `{ next: undefined }` back instead of an error. Both lookups are own
  // property checks now.
  if (!Object.hasOwn(TABLE, from)) {
    throw new IllegalTransitionError(from, event, `unknown state ${String(from)}`);
  }
  const row = TABLE[from];
  if (!Object.hasOwn(row, event)) {
    throw new IllegalTransitionError(from, event, `event is not allowed from ${from}`);
  }
  const rule = row[event];
  if (!rule) {
    throw new IllegalTransitionError(from, event, `event is not allowed from ${from}`);
  }

  const actorProblem = actorCanAct(input);
  if (actorProblem) throw new IllegalTransitionError(from, event, actorProblem);

  const conditionalProblem = rule.allow?.(input);
  if (conditionalProblem) throw new IllegalTransitionError(from, event, conditionalProblem);

  const reason = input.reason?.trim() ?? "";
  const requiresReason = rule.needsReason === true;
  if (requiresReason && reason.length === 0) {
    throw new IllegalTransitionError(from, event, "a reason is required");
  }

  return { next: rule.to, requiresReason };
}

/** Non-throwing probe: the next state, or `null` when the transition is illegal. */
export function nextState(input: TransitionInput): WorkOrderState | null {
  try {
    return assertTransition(input).next;
  } catch {
    return null;
  }
}

/** Every event accepted from `from`, ignoring actor/mode conditions. */
export function allowedEvents(from: WorkOrderState): WorkOrderEvent[] {
  if (isTerminal(from)) return [];
  return Object.keys(TABLE[from] ?? {}) as WorkOrderEvent[];
}
