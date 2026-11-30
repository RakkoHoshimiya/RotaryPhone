import type { HarnessKind, NormalizedEvent, NormalizedEventType } from "./events.ts";

/**
 * What a native interface can do. Capabilities are declared when the adapter is
 * registered, not discovered mid-run: the coordinator reads them to decide
 * whether an attempt is even admissible.
 */
export const CAPABILITY_FLAGS = [
  /** Can resume an existing session in the same directory. */
  "session.resume",
  /** Can stream activity while a turn is running. */
  "activity.stream",
  /** Can ask for human approval mid-turn. */
  "approval.request",
  /** Can be canceled while running. */
  "run.cancel",
  /** Reports a native stop reason on end. */
  "end.stopReason",
  /** Supports several turns on one session. */
  "session.multiTurn",
] as const;
export type CapabilityFlag = (typeof CAPABILITY_FLAGS)[number];

export type CapabilitySet = Readonly<Record<CapabilityFlag, boolean>>;

/** Build a capability set, defaulting every flag to false (nothing assumed). */
export function capabilities(declared: Partial<CapabilitySet> = {}): CapabilitySet {
  const out = {} as Record<CapabilityFlag, boolean>;
  for (const flag of CAPABILITY_FLAGS) out[flag] = declared[flag] === true;
  return out as CapabilitySet;
}

/** What the adapter needs from the host to start a run. */
export interface HarnessStartRequest {
  /** Directory the native harness runs in. */
  workdir: string;
  /** Session to resume; null starts a new one. */
  resumeSessionId: string | null;
  /** The user prompt for this turn. */
  prompt: string;
  /** Hard ceiling the adapter must not exceed. */
  timeoutMs: number;
}

export interface HarnessStartResult {
  sessionId: string;
  turnId: string | null;
}

/** An adapter's answer to an approval request. */
export interface HarnessApprovalDecision {
  approvalId: string;
  decision: "allow" | "deny";
}

/**
 * One native interface, projected onto the normalized contract.
 *
 * Implementations must be thin: translate, forward, project. Any policy
 * decision (retry, escalation, scheduling) belongs outside the adapter.
 */
export interface HarnessAdapter {
  readonly kind: HarnessKind;
  readonly capabilities: CapabilitySet;

  /** Start (or resume) a run and return the ids the host must track. */
  start(request: HarnessStartRequest): Promise<HarnessStartResult>;

  /** Deliver a projected event to the host. Called for each native event. */
  onEvent(listener: (event: NormalizedEvent) => void): () => void;

  /** Ask the native harness to stop; resolves once it acknowledged. */
  cancel(sessionId: string): Promise<void>;

  /** Answer a pending approval. */
  decide(decision: HarnessApprovalDecision): Promise<void>;

  /** Release processes and streams. Safe to call twice. */
  close(): Promise<void>;
}

/** A projected event plus the run it belongs to, as stored by the host. */
export interface HarnessEventEnvelope {
  runId: string;
  attemptNo: number;
  event: NormalizedEvent;
}

/** Map an event category to the storage table that keeps it. */
export const EVENT_STORAGE: Readonly<Record<NormalizedEventType, string>> = {
  session: "run_sessions",
  started: "run_events",
  activity: "run_events",
  approval: "run_events",
  ended: "run_events",
  unknown: "run_events",
};
