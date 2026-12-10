/**
 * Normalized harness events.
 *
 * Every adapter, regardless of whether it speaks Codex JSONL or ACP, projects
 * its native wire format onto exactly this shape. Nothing else may cross the
 * adapter boundary: raw reasoning, raw wire payloads and vendor-specific
 * fields stay inside the adapter.
 */

/** Which native interface an event originally came from. */
export const HARNESS_KINDS = ["codex", "deepseek-acp"] as const;
export type HarnessKind = (typeof HARNESS_KINDS)[number];

/** Event categories. `unknown` is a real category, not an error. */
export const NORMALIZED_EVENT_TYPES = [
  "session",
  "started",
  "activity",
  "approval",
  "ended",
  "unknown",
] as const;
export type NormalizedEventType = (typeof NORMALIZED_EVENT_TYPES)[number];

/** How a run finished. Mirrors the native stop reason, normalized. */
export const STOP_REASONS = [
  "completed",
  "failed",
  "canceled",
  "interrupted",
  "refused",
  "unknown",
] as const;
export type StopReason = (typeof STOP_REASONS)[number];

export interface HarnessSessionRef {
  /** Stable id issued by the native harness for this conversation/thread. */
  sessionId: string;
  /** Which interface produced it. */
  harness: HarnessKind;
}

export interface NormalizedSessionEvent {
  type: "session";
  /** When the adapter observed the event, ISO-8601 UTC. */
  at: string;
  session: HarnessSessionRef;
}

export interface NormalizedStartedEvent {
  type: "started";
  at: string;
  session: HarnessSessionRef;
  /** Native turn id when the interface exposes one. */
  turnId: string | null;
}

/** What the agent is doing, kept deliberately coarse. */
export const ACTIVITY_KINDS = [
  "message",
  "tool_call",
  "tool_result",
  "file_change",
  "plan",
  "status",
] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export interface NormalizedActivityEvent {
  type: "activity";
  at: string;
  session: HarnessSessionRef;
  turnId: string | null;
  activity: {
    kind: ActivityKind;
    /** Already-redacted human-readable text. Never raw reasoning. */
    text: string | null;
    /** Tool name for tool_* kinds; null otherwise. */
    tool: string | null;
  };
}

/** Permission scopes an approval request may name. */
export const APPROVAL_SCOPES = [
  "read",
  "write",
  "execute",
  "network",
  "other",
] as const;
export type ApprovalScope = (typeof APPROVAL_SCOPES)[number];

export interface NormalizedApprovalEvent {
  type: "approval";
  at: string;
  session: HarnessSessionRef;
  /** Native approval id, used to answer it. */
  approvalId: string;
  scope: ApprovalScope;
  /** Redacted description shown to the deciding human. */
  summary: string;
}

export interface NormalizedEndedEvent {
  type: "ended";
  at: string;
  session: HarnessSessionRef;
  turnId: string | null;
  stopReason: StopReason;
  /** Short redacted failure description when stopReason is failed. */
  error: string | null;
}

/**
 * A native event the adapter does not project. It carries a category and a very
 * short note, never the original payload.
 */
export interface NormalizedUnknownEvent {
  type: "unknown";
  at: string;
  session: HarnessSessionRef;
  /** Native event/method name, so gaps can be catalogued. */
  nativeType: string;
}

export type NormalizedEvent =
  | NormalizedSessionEvent
  | NormalizedStartedEvent
  | NormalizedActivityEvent
  | NormalizedApprovalEvent
  | NormalizedEndedEvent
  | NormalizedUnknownEvent;

/** Fields that may never appear anywhere in a serialized NormalizedEvent. */
export const FORBIDDEN_WIRE_FIELDS = [
  "reasoning",
  "reasoningContent",
  "thinking",
  "analysis",
  "rawEvent",
  "wire",
  "nativeEvent",
  "apiKey",
  "authorization",
  "token",
  "environment",
] as const;

export type ForbiddenWireField = (typeof FORBIDDEN_WIRE_FIELDS)[number];

/** True when the value is one of the event categories. */
export function isNormalizedEventType(value: unknown): value is NormalizedEventType {
  return typeof value === "string" && (NORMALIZED_EVENT_TYPES as readonly string[]).includes(value);
}

/**
 * Structural check for a projected event. It verifies the required keys of each
 * category and that every enumerated value is one of the known ones — a shallow
 * check let a consumer dereference `event.activity.kind` or `event.stopReason`
 * from a payload that had passed, and get a `TypeError` instead.
 */
export function isNormalizedEvent(value: unknown): value is NormalizedEvent {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (!isNormalizedEventType(candidate["type"])) return false;
  if (typeof candidate["at"] !== "string" || Number.isNaN(Date.parse(candidate["at"]))) return false;
  const session = candidate["session"];
  if (typeof session !== "object" || session === null) return false;
  const ref = session as Record<string, unknown>;
  if (typeof ref["sessionId"] !== "string" || ref["sessionId"] === "") return false;
  if (!isHarnessKind(ref["harness"])) return false;

  switch (candidate["type"]) {
    case "session":
      return true;
    case "started":
      return isNullableString(candidate["turnId"]);
    case "activity": {
      if (!isNullableString(candidate["turnId"])) return false;
      const activity = candidate["activity"];
      if (typeof activity !== "object" || activity === null) return false;
      const fields = activity as Record<string, unknown>;
      const kind = fields["kind"];
      if (typeof kind !== "string" || !(ACTIVITY_KINDS as readonly string[]).includes(kind)) return false;
      return isNullableString(fields["text"]) && isNullableString(fields["tool"]);
    }
    case "approval": {
      if (typeof candidate["approvalId"] !== "string" || candidate["approvalId"] === "") return false;
      const scope = candidate["scope"];
      if (typeof scope !== "string" || !(APPROVAL_SCOPES as readonly string[]).includes(scope)) return false;
      return typeof candidate["summary"] === "string";
    }
    case "ended": {
      const stopReason = candidate["stopReason"];
      if (typeof stopReason !== "string" || !(STOP_REASONS as readonly string[]).includes(stopReason)) {
        return false;
      }
      return isNullableString(candidate["turnId"]) && isNullableString(candidate["error"]);
    }
    case "unknown":
      return typeof candidate["nativeType"] === "string" && candidate["nativeType"] !== "";
    default:
      return false;
  }
}

function isHarnessKind(value: unknown): boolean {
  return typeof value === "string" && (HARNESS_KINDS as readonly string[]).includes(value);
}

function isNullableString(value: unknown): boolean {
  return value === null || typeof value === "string";
}

/**
 * Walk a serialized event and collect every forbidden wire field name found.
 * The adapters' self-test uses this to prove nothing leaked.
 */
export function findForbiddenFields(value: unknown, path = "$"): string[] {
  const found: string[] = [];
  // Normalised comparison, so the snake_case spellings the native protocols
  // actually use (`reasoning_content`, `api_key`, `raw_event`) and the
  // capitalised HTTP header names (`Authorization`) are caught too, not just the
  // exact camelCase keys in the list.
  const forbidden = new Set<string>(FORBIDDEN_WIRE_FIELDS.map(normaliseFieldName));
  const visited = new WeakSet<object>();

  const walk = (node: unknown, at: string): void => {
    if (Array.isArray(node)) {
      // A cyclic payload used to blow the stack; a self-referencing array or
      // object now just stops at the second visit.
      if (visited.has(node)) return;
      visited.add(node);
      node.forEach((item, index) => walk(item, `${at}[${index}]`));
      return;
    }
    if (typeof node !== "object" || node === null) return;
    if (visited.has(node)) return;
    visited.add(node);
    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      if (forbidden.has(normaliseFieldName(key))) found.push(`${at}.${key}`);
      walk(child, `${at}.${key}`);
    }
  };

  walk(value, path);
  return found;
}

/** `reasoning_content` → `reasoningcontent`, `api-key` → `apikey`. */
function normaliseFieldName(name: string): string {
  return name.toLowerCase().replace(/[_-]/g, "");
}
