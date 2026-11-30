/**
 * Turning a run's chatter into a progress line a human can trust.
 *
 * Three inputs, three different trust levels, and the whole job of this module is
 * to keep them apart:
 *
 * 1. **Activity** — normalized harness events and tool results the runner
 *    observed itself. It can be repeated verbatim, so it is evidence.
 * 2. **File observations** — what actually changed in the workspace and at which
 *    Git origin. Also evidence, and the only kind that survives the agent's own
 *    opinion of itself.
 * 3. **The self-report** — a small `progress.json` the agent was asked to keep.
 *    It is written by the thing being reported on, so it is a *claim*.
 *
 * The failure this module exists to prevent is a plausible sentence. An agent
 * that has done nothing for twenty minutes will still produce "正在实现核心逻辑，
 * 进展顺利", and a reader has no way to tell that from real work. So:
 *
 * - A claim is only `verified` when something the runner observed supports it.
 *   Otherwise it ships as `self-reported`, labelled as such.
 * - Heartbeat is kept separate from last substantive activity. A run that is
 *   alive and idle says so instead of inventing a stage.
 * - A failed command can never appear in `completed`. It appears in `blockers`
 *   with its exit code, and a self-report that claims otherwise is refused.
 * - Every line carries a citation, or the report says plainly that there is no
 *   locatable evidence. "No evidence" is an answer; a confident summary without
 *   one is not.
 *
 * The output is bounded on purpose. This is a progress line, not a transcript:
 * if a reader needs more than a dozen items they need the event log, and a
 * truncated line that says so is more useful than an unbounded one nobody reads.
 */

import type { ActivityKind } from "@rotaryphone/contracts";

/** Where a statement came from, in decreasing order of trust. */
export const PROGRESS_SOURCES = ["verified", "self-reported", "inferred"] as const;
export type ProgressSource = (typeof PROGRESS_SOURCES)[number];

/** Coarse stages. Deliberately few: a reader needs to know what kind of work is happening. */
export const PROGRESS_STAGES = [
  "planning",
  "editing",
  "testing",
  "reviewing",
  "blocked",
  "done",
  "unknown",
] as const;
export type ProgressStage = (typeof PROGRESS_STAGES)[number];

export const STAGE_LABELS: Readonly<Record<ProgressStage, string>> = {
  planning: "规划中",
  editing: "修改代码",
  testing: "验证中",
  reviewing: "复核中",
  blocked: "受阻",
  done: "已完成",
  unknown: "进展不明",
};

/** Bounds. A progress line that needs more than this is a transcript. */
export const SUMMARY_MAX_LENGTH = 600;
export const ITEM_MAX_LENGTH = 200;
export const MAX_COMPLETED = 8;
export const MAX_BLOCKERS = 6;
export const MAX_CITATIONS = 12;
export const MAX_SELF_REPORT_ITEMS = 20;
export const MAX_SELF_REPORT_TEXT = 2000;

/** Allowed keys in `progress.json`. Anything else is a programming error, not data. */
export const SELF_REPORT_KEYS = [
  "stage",
  "summary",
  "completed",
  "nextStep",
  "blockers",
  "citations",
] as const;

export class ProgressError extends Error {
  readonly field: string;

  constructor(message: string, field: string) {
    super(message);
    this.name = "ProgressError";
    this.field = field;
  }
}

/** One thing the run observed. Mirrors the normalized activity kinds plus tool outcomes. */
export interface ActivityRecord {
  /** ISO-8601 UTC instant. */
  readonly at: string;
  readonly kind: ActivityKind;
  /** Already redacted, human-readable. Never raw reasoning. */
  readonly text?: string | null;
  readonly tool?: string | null;
  /** For tool_result records: the command that produced this result. */
  readonly command?: string | null;
  /** For tool_result records: the process exit status, when the harness reports one. */
  readonly exitCode?: number | null;
}

/**
 * Liveness, kept apart from progress.
 *
 * `heartbeatAt` moving while `lastSubstantiveAt` does not is exactly the
 * situation that produces fake progress: the run is alive, the agent has nothing
 * to say, and a summariser that only knows "still alive" will invent a stage.
 */
export interface Checkpoint {
  readonly attemptNo: number;
  readonly startedAt: string;
  readonly heartbeatAt?: string | null;
  readonly lastSubstantiveAt?: string | null;
  /** Stage carried over from the previous report, so an idle run does not lose it. */
  readonly lastStage?: ProgressStage | null;
  /** True when the previous report was itself derived rather than self-reported. */
  readonly lastSource?: ProgressSource | null;
}

/** What changed on disk, independent of what the agent says it did. */
export interface ObservedChange {
  readonly path: string;
  /** `A`, `M`, `D`, `R`, … as reported by git. */
  readonly status: string;
  readonly origin: "commit" | "index" | "worktree";
}

export interface FileObservations {
  readonly changes: readonly ObservedChange[];
  readonly headSha?: string | null;
  readonly dirty?: boolean;
}

/** The validated shape of `progress.json`. */
export interface SelfReport {
  readonly stage: ProgressStage | null;
  readonly summary: string | null;
  readonly completed: readonly string[];
  readonly nextStep: string | null;
  readonly blockers: readonly string[];
  readonly citations: readonly { readonly label: string; readonly ref: string }[];
}

export interface Citation {
  readonly label: string;
  /** A locator a reader can act on: an event index, a path, a commit or a command. */
  readonly ref: string;
  readonly source: ProgressSource;
}

export interface Claim {
  readonly text: string;
  readonly source: ProgressSource;
  readonly citation: Citation | null;
}

export interface ProgressReport {
  readonly stage: ProgressStage;
  readonly stageLabel: string;
  readonly summary: string;
  readonly completed: readonly Claim[];
  readonly nextStep: Claim | null;
  readonly blockers: readonly Claim[];
  readonly citations: readonly Citation[];
  /** False when nothing locatable supports the report. */
  readonly evidenceAvailable: boolean;
  readonly evidenceNote: string;
  /** True when the checkpoint moved but nothing substantive happened. */
  readonly idle: boolean;
  readonly heartbeat: HeartbeatState;
  /** Claims the self-report made that were refused, with the reason. */
  readonly rejectedClaims: readonly { readonly claim: string; readonly reason: string }[];
  readonly source: ProgressSource;
  readonly attemptNo: number;
  readonly generatedAt: string;
}

export interface HeartbeatState {
  readonly lastSubstantiveAt: string | null;
  readonly heartbeatAt: string | null;
  /** Milliseconds between the last substantive activity and `now`; null when unknown. */
  readonly idleMs: number | null;
}

export interface SummariseOptions {
  /** Raw `progress.json` contents, or a parsed object. Unvalidated by definition. */
  readonly selfReport?: unknown;
  /** Clock injection. Defaults to the latest timestamp seen in the activity. */
  readonly now?: string;
}

const ACTIVITY_KINDS: readonly ActivityKind[] = [
  "message",
  "tool_call",
  "tool_result",
  "file_change",
  "plan",
  "status",
];

function isProgressStage(value: unknown): value is ProgressStage {
  return typeof value === "string" && (PROGRESS_STAGES as readonly string[]).includes(value);
}

function isActivityKind(value: unknown): value is ActivityKind {
  return typeof value === "string" && (ACTIVITY_KINDS as readonly string[]).includes(value);
}

function isInstant(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

/**
 * Clip to `max` with a visible marker.
 *
 * Silent truncation is worse than a long line: a reader who cannot tell that
 * something was cut will read a partial command as the whole one, and a partial
 * blocker as the whole reason.
 */
export function clip(text: string, max: number): string {
  const normalised = text.replace(/\s+/g, " ").trim();
  if (normalised.length <= max) return normalised;
  const marker = "…（已截断）";
  const room = Math.max(0, max - marker.length);
  return `${normalised.slice(0, room)}${marker}`;
}

function optionalString(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new ProgressError(`${field} 必须是字符串`, field);
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (trimmed === "") return null;
  if (trimmed.length > max) throw new ProgressError(`${field} 超过 ${max} 个字符`, field);
  return trimmed;
}

function stringList(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new ProgressError(`${field} 必须是字符串数组`, field);
  if (value.length > MAX_SELF_REPORT_ITEMS) {
    throw new ProgressError(`${field} 最多 ${MAX_SELF_REPORT_ITEMS} 条`, field);
  }
  return value.map((item, index) => {
    if (typeof item !== "string") throw new ProgressError(`${field}[${index}] 必须是字符串`, `${field}[${index}]`);
    const trimmed = item.replace(/\s+/g, " ").trim();
    if (trimmed === "") throw new ProgressError(`${field}[${index}] 不能为空`, `${field}[${index}]`);
    if (trimmed.length > ITEM_MAX_LENGTH) {
      throw new ProgressError(`${field}[${index}] 超过 ${ITEM_MAX_LENGTH} 个字符`, `${field}[${index}]`);
    }
    return trimmed;
  });
}

/**
 * Validate `progress.json`.
 *
 * Unknown keys are rejected rather than ignored. The agent is told exactly which
 * fields it may write; a key it invented is almost always a misunderstood
 * instruction, and dropping it silently means the instruction stays misunderstood
 * while the report looks complete.
 */
export function validateSelfReport(raw: unknown): SelfReport {
  if (raw === undefined || raw === null) {
    return { stage: null, summary: null, completed: [], nextStep: null, blockers: [], citations: [] };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ProgressError("progress.json 必须是一个对象", "$");
  }
  const record = raw as Record<string, unknown>;
  const known = new Set<string>(SELF_REPORT_KEYS);
  for (const key of Object.keys(record)) {
    if (!known.has(key)) throw new ProgressError(`progress.json 不支持字段 ${key}`, key);
  }

  let stage: ProgressStage | null = null;
  if (record.stage !== undefined && record.stage !== null) {
    if (!isProgressStage(record.stage)) {
      throw new ProgressError(`stage 必须是 ${PROGRESS_STAGES.join("/")} 之一`, "stage");
    }
    stage = record.stage;
  }

  const summary = optionalString(record.summary, "summary", SUMMARY_MAX_LENGTH);
  const nextStep = optionalString(record.nextStep, "nextStep", ITEM_MAX_LENGTH);
  const completed = stringList(record.completed, "completed");
  const blockers = stringList(record.blockers, "blockers");

  let citations: { label: string; ref: string }[] = [];
  if (record.citations !== undefined && record.citations !== null) {
    if (!Array.isArray(record.citations)) {
      throw new ProgressError("citations 必须是数组", "citations");
    }
    if (record.citations.length > MAX_CITATIONS) {
      throw new ProgressError(`citations 最多 ${MAX_CITATIONS} 条`, "citations");
    }
    citations = record.citations.map((item, index) => {
      if (typeof item !== "object" || item === null) {
        throw new ProgressError(`citations[${index}] 必须是对象`, `citations[${index}]`);
      }
      const entry = item as Record<string, unknown>;
      const label = optionalString(entry.label, `citations[${index}].label`, ITEM_MAX_LENGTH);
      const ref = optionalString(entry.ref, `citations[${index}].ref`, ITEM_MAX_LENGTH);
      if (label === null || ref === null) {
        throw new ProgressError(`citations[${index}] 需要 label 与 ref`, `citations[${index}]`);
      }
      return { label, ref };
    });
  }

  return { stage, summary, completed, nextStep, blockers, citations };
}

/** True for records that say something happened, as opposed to liveness noise. */
function isSubstantive(record: ActivityRecord): boolean {
  if (record.kind === "status") return false;
  return true;
}

/** A tool result that reported a non-zero exit status. */
function isFailure(record: ActivityRecord): boolean {
  return record.kind === "tool_result" && typeof record.exitCode === "number" && record.exitCode !== 0;
}

function succeeded(record: ActivityRecord): boolean {
  return record.kind === "tool_result" && record.exitCode === 0;
}

function activityCitation(record: ActivityRecord, index: number): Citation {
  return {
    label: clip(describeActivity(record), ITEM_MAX_LENGTH),
    ref: `activity[${index}]@${record.at}`,
    source: "verified",
  };
}

function describeActivity(record: ActivityRecord): string {
  if (record.kind === "tool_result") {
    const command = record.command ?? record.tool ?? "命令";
    const status = typeof record.exitCode === "number" ? `退出码 ${record.exitCode}` : "已返回";
    return `${command}（${status}）`;
  }
  if (record.kind === "tool_call") return `调用 ${record.tool ?? "工具"}`;
  if (record.kind === "file_change") return `修改 ${record.text ?? "文件"}`;
  return record.text ?? record.kind;
}

/**
 * Does anything the runner observed support this claim?
 *
 * Deliberately conservative: a keyword must appear in an observed tool command,
 * a successful tool result, or a changed path. Substring matching on a natural
 * language sentence would pass almost everything, so we compare against the short
 * mechanical facts instead — and when we cannot match, the claim stays a claim.
 */
export function corroborate(
  claim: string,
  activity: readonly ActivityRecord[],
  changes: readonly ObservedChange[],
): Citation | null {
  const needles = claim
    .split(/[\s，。；、,.;:()（）"'“”]+/)
    .map((token) => token.trim())
    .filter((token) => token.length >= 3);

  for (const change of changes) {
    for (const needle of needles) {
      if (change.path.includes(needle)) {
        return { label: `${change.status} ${change.path}`, ref: `change:${change.path}`, source: "verified" };
      }
    }
  }

  for (let index = 0; index < activity.length; index += 1) {
    const record = activity[index];
    if (!record || isFailure(record)) continue;
    if (record.kind !== "tool_result" && record.kind !== "tool_call" && record.kind !== "file_change") continue;
    const haystack = [record.command, record.tool, record.text].filter((part): part is string => typeof part === "string").join(" ");
    for (const needle of needles) {
      if (haystack.includes(needle)) return activityCitation(record, index);
    }
  }

  return null;
}

/** Stages implied by the strongest evidence available, in priority order. */
export function inferStage(
  activity: readonly ActivityRecord[],
  observations: FileObservations,
  selfReportStage: ProgressStage | null,
): ProgressStage {
  if (activity.some(isFailure)) {
    // A failure gets its own stage only when nothing after it succeeded — one red
    // test followed by a green one is progress, not a block.
    const lastFailure = [...activity].reverse().find(isFailure);
    if (lastFailure) {
      const later = activity.slice(activity.indexOf(lastFailure) + 1);
      if (!later.some(succeeded)) return "blocked";
    }
  }
  if (observations.changes.length > 0 || activity.some((record) => record.kind === "file_change")) return "editing";
  if (activity.some((record) => record.kind === "tool_result")) return "testing";
  if (activity.some((record) => record.kind === "plan")) return "planning";
  if (selfReportStage) return selfReportStage;
  if (activity.length > 0) return "reviewing";
  return "unknown";
}

function pickNow(activity: readonly ActivityRecord[], explicit: string | undefined, checkpoint: Checkpoint): string {
  if (explicit !== undefined) {
    if (!isInstant(explicit)) throw new ProgressError("now 必须是 ISO-8601 时间", "now");
    return explicit;
  }
  const stamps = [...activity.map((record) => record.at), checkpoint.heartbeatAt, checkpoint.lastSubstantiveAt, checkpoint.startedAt]
    .filter((value): value is string => isInstant(value))
    .sort();
  return stamps[stamps.length - 1] ?? new Date(0).toISOString();
}

function toMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * `summarizeProgress(activity, checkpoint, observations)`.
 *
 * The self-report is passed in `options` because it is the least trusted input
 * and must never be mistaken for one of the three positional arguments the
 * plan names as evidence.
 */
export function summarizeProgress(
  activity: readonly ActivityRecord[],
  checkpoint: Checkpoint,
  observations: FileObservations,
  options: SummariseOptions = {},
): ProgressReport {
  if (!Number.isInteger(checkpoint.attemptNo) || checkpoint.attemptNo < 1) {
    throw new ProgressError("checkpoint.attemptNo 必须是正整数", "checkpoint.attemptNo");
  }
  for (const record of activity) {
    if (!isInstant(record.at)) throw new ProgressError("activity 记录的 at 必须是 ISO-8601 时间", "activity.at");
    if (!isActivityKind(record.kind)) throw new ProgressError("activity 记录的 kind 不合法", "activity.kind");
  }

  const selfReport = validateSelfReport(options.selfReport);
  const now = pickNow(activity, options.now, checkpoint);
  const nowMs = toMs(now) ?? 0;

  const substantive = activity.filter(isSubstantive);
  const failures = activity.map((record, index) => ({ record, index })).filter(({ record }) => isFailure(record));
  const successes = activity
    .map((record, index) => ({ record, index }))
    .filter(({ record }) => succeeded(record));
  const lastSubstantiveAt =
    checkpoint.lastSubstantiveAt ??
    (substantive.length > 0 ? substantive[substantive.length - 1]?.at ?? null : null);

  const idle = substantive.length === 0 && observations.changes.length === 0;
  const rejectedClaims: { claim: string; reason: string }[] = [];

  // Claims: keep the ones evidence supports, mark the rest as claims, and refuse
  // the ones a failed command contradicts outright.
  const completed: Claim[] = [];
  for (const claim of selfReport.completed) {
    const contradiction = failures.find(({ record }) => {
      const haystack = [record.command, record.tool, record.text]
        .filter((part): part is string => typeof part === "string")
        .join(" ");
      return haystack.length > 0 && claim.split(/[\s，。；、,.;:()（）"'“”]+/).some((token) => token.length >= 3 && haystack.includes(token));
    });
    if (contradiction) {
      rejectedClaims.push({ claim, reason: `命令 ${describeActivity(contradiction.record)} 退出码非 0，不能记为完成` });
      continue;
    }
    const citation = corroborate(claim, activity, observations.changes);
    completed.push({
      text: clip(claim, ITEM_MAX_LENGTH),
      source: citation ? "verified" : "self-reported",
      citation,
    });
  }
  const completedBounded = completed.slice(0, MAX_COMPLETED);

  const blockers: Claim[] = failures.slice(-MAX_BLOCKERS).map(({ record, index }) => ({
    text: clip(`命令失败：${describeActivity(record)}`, ITEM_MAX_LENGTH),
    source: "verified" as const,
    citation: activityCitation(record, index),
  }));
  for (const blocker of selfReport.blockers.slice(0, MAX_BLOCKERS)) {
    const citation = corroborate(blocker, activity, observations.changes);
    blockers.push({ text: clip(blocker, ITEM_MAX_LENGTH), source: citation ? "verified" : "self-reported", citation });
  }
  const blockersBounded = blockers.slice(0, MAX_BLOCKERS);

  const stage = idle && checkpoint.lastStage ? checkpoint.lastStage : inferStage(activity, observations, selfReport.stage);

  const citations: Citation[] = [];
  for (const { record, index } of failures) citations.push(activityCitation(record, index));
  for (const change of observations.changes.slice(0, MAX_CITATIONS)) {
    citations.push({ label: `${change.status} ${change.path}`, ref: `change:${change.path}`, source: "verified" });
  }
  if (observations.headSha) {
    citations.push({ label: `候选提交 ${observations.headSha.slice(0, 12)}`, ref: `git:${observations.headSha}`, source: "verified" });
  }
  for (const { record, index } of successes.slice(-MAX_CITATIONS)) {
    citations.push(activityCitation(record, index));
  }
  for (const item of selfReport.citations) {
    citations.push({ label: clip(item.label, ITEM_MAX_LENGTH), ref: item.ref, source: "self-reported" });
  }
  const citationsBounded = citations.slice(0, MAX_CITATIONS);

  const evidenceAvailable = citationsBounded.some((citation) => citation.source === "verified");
  const evidenceNote = evidenceAvailable
    ? `依据：${citationsBounded.length} 条可定位记录（事件序号、文件路径或提交哈希）`
    : "无依据：本轮没有任何可核证的活动或文件观察，以下内容来自自报或推断";

  const summary = buildSummary({
    stage,
    idle,
    selfReport,
    completed: completedBounded,
    failures,
    successes,
    changes: observations.changes,
    attemptNo: checkpoint.attemptNo,
    rejected: rejectedClaims,
  });

  const nextStep: Claim | null = selfReport.nextStep
    ? {
        text: clip(selfReport.nextStep, ITEM_MAX_LENGTH),
        source: corroborate(selfReport.nextStep, activity, observations.changes) ? "verified" : "self-reported",
        citation: corroborate(selfReport.nextStep, activity, observations.changes),
      }
    : inferNextStep(stage, blockersBounded, failures, idle);

  const source: ProgressSource = completedBounded.some((claim) => claim.source === "verified") || failures.length > 0
    ? "verified"
    : selfReport.summary !== null || completedBounded.length > 0
      ? "self-reported"
      : "inferred";

  return {
    stage,
    stageLabel: STAGE_LABELS[stage],
    summary,
    completed: completedBounded,
    nextStep,
    blockers: blockersBounded,
    citations: citationsBounded,
    evidenceAvailable,
    evidenceNote,
    idle,
    heartbeat: {
      lastSubstantiveAt,
      heartbeatAt: checkpoint.heartbeatAt ?? null,
      idleMs: toMs(checkpoint.heartbeatAt) !== null ? Math.max(0, nowMs - (toMs(checkpoint.heartbeatAt) as number)) : null,
    },
    rejectedClaims,
    source,
    attemptNo: checkpoint.attemptNo,
    generatedAt: now,
  };
}

/** Alias matching the plan's spelling in some cards. */
export const summariseProgress = summarizeProgress;

/**
 * A next step we can defend when the agent did not write one.
 *
 * Only two cases get an answer, and both are statements about the evidence
 * rather than about the work: after a failure the next step is to deal with it,
 * and when nothing happened the next step is to find out why. Everything else
 * returns null — inventing a plan for the agent is exactly the fabrication this
 * module exists to refuse.
 */
function inferNextStep(
  stage: ProgressStage,
  blockers: readonly Claim[],
  failures: readonly { record: ActivityRecord; index: number }[],
  idle: boolean,
): Claim | null {
  const first = blockers[0];
  if (first && failures.length > 0) {
    return {
      text: "处理失败的命令后重新验证",
      source: "inferred",
      citation: first.citation,
    };
  }
  if (stage === "done") return null;
  if (idle) {
    return {
      text: "本轮无新进展，需要确认是在思考还是已卡住",
      source: "inferred",
      citation: null,
    };
  }
  return null;
}

interface SummaryInput {
  readonly stage: ProgressStage;
  readonly idle: boolean;
  readonly selfReport: SelfReport;
  readonly completed: readonly Claim[];
  readonly failures: readonly { record: ActivityRecord; index: number }[];
  readonly successes: readonly { readonly record: ActivityRecord; readonly index: number }[];
  readonly changes: readonly ObservedChange[];
  readonly attemptNo: number;
  readonly rejected: readonly { claim: string; reason: string }[];
}

function buildSummary(input: SummaryInput): string {
  const parts: string[] = [`第 ${input.attemptNo} 次尝试，${STAGE_LABELS[input.stage]}`];

  if (input.idle) {
    // The whole point of the module: say nothing happened, then say what is known.
    parts.push("本轮没有新的活动或文件改动");
  } else {
    if (input.changes.length > 0) {
      const committed = input.changes.filter((change) => change.origin === "commit").length;
      const worktree = input.changes.filter((change) => change.origin === "worktree").length;
      const pieces: string[] = [];
      if (committed > 0) pieces.push(`已提交 ${committed} 处`);
      if (worktree > 0) pieces.push(`工作区未提交 ${worktree} 处`);
      const stated = pieces.length > 0 ? pieces.join("、") : `${input.changes.length} 处`;
      parts.push(`文件改动：${stated}`);
    }
    if (input.successes.length > 0) parts.push(`${input.successes.length} 条命令成功`);
    if (input.failures.length > 0) parts.push(`${input.failures.length} 条命令失败`);
  }

  if (input.completed.length > 0) {
    const verified = input.completed.filter((claim) => claim.source === "verified").length;
    const reported = input.completed.length - verified;
    const pieces: string[] = [];
    if (verified > 0) pieces.push(`${verified} 项已核证`);
    if (reported > 0) pieces.push(`${reported} 项仅为自报`);
    parts.push(`完成：${pieces.join("、")}`);
  } else if (!input.idle) {
    parts.push("没有可核证的完成项");
  }

  if (input.rejected.length > 0) parts.push(`${input.rejected.length} 条自报被拒绝`);

  const ownSummary = input.selfReport.summary;
  if (ownSummary) {
    parts.push(`自报：${ownSummary}`);
  } else if (input.idle) {
    parts.push("自报为空");
  }

  return clip(parts.join("；"), SUMMARY_MAX_LENGTH);
}

/**
 * Is this a progress line at all, or just a liveness line?
 *
 * An idle checkpoint still produces a report — readers need to see that the run
 * is alive and doing nothing — but it is not progress, and callers that post
 * updates to a human should skip it rather than repeat "still nothing" every
 * heartbeat.
 */
export function isProgressReport(report: ProgressReport): boolean {
  return !report.idle;
}
