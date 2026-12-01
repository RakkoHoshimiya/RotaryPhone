/**
 * 已验证候选的集成操作（RP-U36）。
 *
 * 这一页要防住两种错，它们方向相反：
 *
 * 1. **把「已申请」当成「已落上」。** 申请只是排队。`applied` 才是事实，而
 *    `applied` 只能由「读回来的 ref」证明——所以本页显示的交付 SHA 永远取
 *    `observedSha`，从不取自己提交上去的 `newSha`。界面上把两者混为一谈，等于
 *    让一次 HTTP 202 冒充一次成功的 Git 推送。
 * 2. **把「不知道」当成「失败」重来一次。** 回执超时、ref 被别人推进、执行者
 *    失联，这三种情况在页面上必须各自说话：需要重测、待裁决、执行中。给它们
 *    一句统一的「集成失败，请重试」，操作者下一步多半是再点一次，而那正好是
 *    最危险的动作。
 *
 * 另外两条约束来自 plan：
 *
 * - **同一次提交的重试沿原键**（`commandKey` 由内容决定，重试复用），所以超时
 *   后再点一次只是把同一份申请取回来，不会在队列里多一条。
 * - **无权限用户只读**：没有 `integration.request` 时按钮根本不渲染，而不是渲染
 *   成禁用。
 *
 * 本模块不做的事：不判断批准是否仍然有效（那是服务端的锁与复查）、不替执行者
 * 读 ref、不把裁决写成「默认确认」。`resolve` 的证据必须由人给。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApiRequestError, isApiRequestError, type FailureKind } from "../lib/http.ts";

/* ------------------------------------------------------------------ */
/* 词表                                                               */
/* ------------------------------------------------------------------ */

/** 与服务端 `integration.request` 一致。 */
export const INTEGRATION_PERMISSION = "integration.request" as const;

/** 只读权限：能看意图，看不到动作。 */
export const INTEGRATION_READ_PERMISSION = "feature.read" as const;

/** 与服务端 `INTEGRATION_STATES` 一致。顺序也一致，别按字母重排。 */
export const INTEGRATION_STATES = ["pending", "applied", "unknown", "conflict", "aborted"] as const;
export type IntegrationState = (typeof INTEGRATION_STATES)[number];

export const INTEGRATION_STATE_LABELS: Readonly<Record<IntegrationState, string>> = {
  pending: "等待执行",
  applied: "已确认交付",
  unknown: "结果未确定",
  conflict: "待裁决",
  aborted: "已终止",
};

/**
 * 页面的相位。**它不是服务端状态的镜像**，是「操作者现在能做什么」。
 *
 * `pending` 在有效期内叫 `waiting`，过期后叫 `expired`——两者状态码相同，
 * 但一个是「等一等」，一个是「没人来领，得处理」。只看 state 的页面会永远
 * 显示「等待执行」，而它已经等了两小时。
 */
export const INTEGRATION_PHASES = [
  "idle",
  "requesting",
  "waiting",
  "expired",
  "applied",
  "unknown",
  "needs-decision",
  "retest-required",
] as const;
export type IntegrationPhase = (typeof INTEGRATION_PHASES)[number];

export const PHASE_HEADLINES: Readonly<Record<IntegrationPhase, string>> = {
  idle: "尚未申请集成",
  requesting: "正在提交申请…",
  waiting: "已受理，等待受信服务执行",
  expired: "已受理，但有效期已过仍没有执行者领取",
  applied: "已确认落上目标分支",
  unknown: "执行结果未确定，需要按受信 Git 证据对账",
  "needs-decision": "目标分支被外部推进，需要人裁决",
  "retest-required": "这次尝试已终止，需要在新基线上重新组合并复测",
};

/** 每个相位给一句「所以该做什么」。结论之外没有动词的句子，读者看完仍然不知道下一步。 */
export const PHASE_ACTIONS: Readonly<Record<IntegrationPhase, string>> = {
  idle: "核对目标与候选后申请集成。",
  requesting: "等这一次提交返回；超时请稍后用同一份表单重试，不会重复排队。",
  waiting: "受信服务会按仓库与分支领取；这里只显示它读回来的结果。",
  expired: "没有执行者在有效期内领取。可以重新申请一次；旧的意图已计入审计。",
  applied: "交付卡已按这个 SHA 更新。",
  unknown: "请在下方按受信 Git 证据提交核对结果；证据不足会被拒绝。",
  "needs-decision": "请核对实际 ref 后裁决：确认落上，或终止并要求复测。",
  "retest-required": "在新基线上重新发布组合工单与测试单，复测通过后重新批准。",
};

/** 服务端 `INTEGRATION_REFUSALS` 的 24 个码。 */
export const INTEGRATION_REFUSALS = [
  "invalid-input",
  "feature-not-found",
  "repository-not-found",
  "ref-not-allowed",
  "candidate-missing",
  "candidate-not-approved",
  "approval-missing",
  "approval-revoked",
  "approval-target-mismatch",
  "validation-missing",
  "validation-not-passing",
  "validation-other-candidate",
  "ref-slot-taken",
  "intent-not-found",
  "intent-already-settled",
  "claim-expired",
  "claim-held-elsewhere",
  "not-the-owner",
  "stale-fence",
  "intent-sha-mismatch",
  "evidence-insufficient",
  "attempt-mismatch",
  "state-not-open",
  "target-unchanged",
] as const;
export type IntegrationRefusal = (typeof INTEGRATION_REFUSALS)[number];

/**
 * 每个拒绝码一句人话。
 *
 * 写成表而不是 `switch`，是为了让「新加的码忘了写文案」变成类型错误；写成
 * 「理由码 + 人话」两部分，是因为页面要按码分支、日志要按句读，混在一起
 * 第二天就有人开始匹配中文。
 */
export const INTEGRATION_REFUSAL_TEXT: Readonly<Record<IntegrationRefusal, string>> = {
  "invalid-input": "请求参数不成立。",
  "feature-not-found": "功能不存在或无权访问。",
  "repository-not-found": "仓库不存在或无权访问。",
  "ref-not-allowed": "这个分支不在仓库允许的范围内。",
  "candidate-missing": "没有找到可集成的候选：这个功能还没有通过审核的交付。",
  "candidate-not-approved": "候选没有对应的批准记录。",
  "approval-missing": "找不到批准这张候选的记录。",
  "approval-revoked": "这条批准已经被撤销。",
  "approval-target-mismatch": "批准的是另一个候选；拿通过了的批准去集成别的提交不算被批准。",
  "validation-missing": "候选没有独立验证记录。",
  "validation-not-passing": "候选的独立验证没有通过。",
  "validation-other-candidate": "验证记录测的是另一个 SHA；测试结果不随 SHA 迁移。",
  "ref-slot-taken": "这个分支上已经有一条未裁决的集成意图，先把它处理掉。",
  "intent-not-found": "找不到这条集成意图。",
  "intent-already-settled": "这条意图已经有结论，不能重复裁决。",
  "claim-expired": "这次领取已经过期。",
  "claim-held-elsewhere": "已经有别的执行者持有这个分支。",
  "not-the-owner": "这条意图不属于当前执行者。",
  "stale-fence": "执行令牌已过期，这次回执不予采纳。",
  "intent-sha-mismatch": "回执里的 SHA 与这条意图不符。",
  "evidence-insufficient": "证据不足：确认落上必须给出与候选一致的实际 ref 值。",
  "attempt-mismatch": "这条意图在你读取之后又被处理过一次，请刷新后重新裁决。",
  "state-not-open": "这条意图当前状态不接受这个操作。",
  "target-unchanged": "目标分支已经在这个候选上，无需集成。",
};

/** 裁决的两个选项。`confirm` 不能凭空给，必须带读回来的 ref 值。 */
export const RESOLVE_DECISIONS = ["confirm", "abort"] as const;
export type ResolveDecision = (typeof RESOLVE_DECISIONS)[number];

export const RESOLVE_DECISION_LABELS: Readonly<Record<ResolveDecision, string>> = {
  confirm: "确认已落上",
  abort: "终止并要求复测",
};

export const MAX_REASON_LENGTH = 1_000;
export const MAX_EVIDENCE_ITEMS = 32;
export const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/* ------------------------------------------------------------------ */
/* 文案                                                               */
/* ------------------------------------------------------------------ */

export const NO_INTENTS_TEXT = "这个功能还没有集成记录。";
export const READER_ONLY_TEXT = "你是只读身份：可以看到集成状态，但不能发起或裁决。";
export const NO_DELIVERY_TEXT = "尚未确认交付：这里显示的是候选，不是目标分支的实际值。";
export const DELIVERED_TEXT = "目标分支的实际值（由执行者读回并确认）：";
export const STALE_TARGET_TEXT = "目标分支在你打开这一页之后被推进过，请刷新再确认。";
export const NOT_A_PROOF_TEXT = "申请被受理只说明排上了队，不说明已经落上。";
export const EVIDENCE_REQUIRED_TEXT = "确认落上必须填写读回来的实际 ref 值，并与候选一致。";
export const RESOLVE_REASON_REQUIRED = "裁决必须写理由。";

/* ------------------------------------------------------------------ */
/* 类型                                                               */
/* ------------------------------------------------------------------ */

/** 证据引用：与服务端 `EvidenceRef` 一致。 */
export interface EvidenceRef {
  readonly kind: string;
  readonly id: string;
  readonly sha256?: string | null;
}

/** 与服务端 `IntegrationIntent` 一致（只带页面用得上的字段）。 */
export interface IntegrationIntentRecord {
  readonly intentId: string;
  readonly repositoryId: string;
  readonly ref: string;
  readonly oldSha: string | null;
  readonly newSha: string;
  readonly approvalId: string;
  readonly approvalVersion: number;
  readonly workOrderId: string | null;
  readonly evidence: readonly EvidenceRef[];
  readonly owner: string;
  readonly deadline: string;
  readonly state: IntegrationState;
  readonly attempt: number;
  readonly observedSha: string | null;
  readonly detail: string | null;
  readonly requestedAt: string;
  readonly settledAt: string | null;
}

/** 目标：仓库 + 分支。页面只显示名字，提交用 id。 */
export interface IntegrationTarget {
  readonly repositoryId: string;
  readonly repositoryName: string;
  readonly ref: string;
}

/** 候选：批准 + 验证证据的摘要。 */
export interface IntegrationCandidate {
  readonly candidateSha: string;
  readonly approvalId: string;
  readonly approvalVersion?: number | null;
  readonly evidenceHash: string;
  readonly validationId?: string | null;
  readonly validationStatus?: string | null;
}

export interface IntegrationActionProps {
  readonly projectId: string;
  readonly featureId: string;
  readonly target: IntegrationTarget;
  readonly candidate: IntegrationCandidate;
  /** 操作者看到的当前目标值。它是「条件更新」的那个条件。 */
  readonly expectedTargetSha: string;
  readonly canRequest: boolean;
  /** 重进页面时从意图列表恢复。 */
  readonly intents?: readonly IntegrationIntentRecord[];
  readonly onSubmit?: (input: IntegrationRequestInput) => Promise<IntegrationRequestResult>;
  readonly onResolve?: (intentId: string, input: ResolveInput) => Promise<ResolveResult>;
  readonly onRequested?: (outcome: IntegrationRequestResult) => void;
  readonly onResolved?: (outcome: ResolveResult) => void;
  readonly now?: () => number;
}

export interface IntegrationRequestInput {
  readonly repositoryId: string;
  readonly ref: string;
  readonly expectedTargetSha: string;
  readonly candidateSha: string;
  readonly approvalId: string;
  readonly evidence: readonly EvidenceRef[];
  readonly commandKey: string;
}

export interface IntegrationRequestResult {
  readonly intent: IntegrationIntentRecord;
  readonly location: string;
  readonly replayed: boolean;
}

export interface ResolveInput {
  readonly expectedAttempt: number;
  readonly decision: ResolveDecision;
  readonly observedSha: string | null;
  readonly evidence: readonly EvidenceRef[];
  readonly reason: string;
  readonly commandKey: string;
}

export interface ResolveResult {
  readonly intent: IntegrationIntentRecord;
  readonly retestRequired: boolean;
  readonly replayed: boolean;
}

/** 失败分档。与 `classifyReviewFailure` 同形，页面可以共用一套渲染。 */
export interface IntegrationFailure {
  readonly kind: "refusal" | "stale" | "forbidden" | "not-found" | "offline" | "server" | "unknown";
  readonly message: string;
  readonly refusal: IntegrationRefusal | null;
  readonly reloadRequired: boolean;
  readonly retryable: boolean;
}

/* ------------------------------------------------------------------ */
/* 纯函数                                                             */
/* ------------------------------------------------------------------ */

/** 意图是否仍在「未裁决」集合里。与服务端 `INTENT_OPEN_STATES` 一致。 */
export function isOpen(state: IntegrationState): boolean {
  return state === "pending" || state === "unknown" || state === "conflict";
}

/** 是否已经确认落上。**只有 `applied`**：`unknown` 不是「大概成了」。 */
export function isConfirmed(state: IntegrationState): boolean {
  return state === "applied";
}

/** 有效期是否已过。`deadline` 坏掉时按「已过期」处理——宁可让人去看一眼。 */
export function isExpired(intent: IntegrationIntentRecord, now: number): boolean {
  const at = Date.parse(intent.deadline);
  if (!Number.isFinite(at)) return true;
  return at <= now;
}

/**
 * 意图 → 相位。
 *
 * 顺序有讲究：`pending` 先看是否过期（过期的等待与进行中的等待是两件事），
 * `aborted` 恒为「需重测」（终止的目的就是重测），其余一一对应。
 */
export function intentPhase(intent: IntegrationIntentRecord, now: number): IntegrationPhase {
  switch (intent.state) {
    case "pending":
      return isExpired(intent, now) ? "expired" : "waiting";
    case "applied":
      return "applied";
    case "unknown":
      return "unknown";
    case "conflict":
      return "needs-decision";
    case "aborted":
      return "retest-required";
    default:
      return "unknown";
  }
}

/** 从一组意图里挑出这条分支「现在该看的那条」：未裁决优先，其次最新。 */
export function pickCurrentIntent(
  intents: readonly IntegrationIntentRecord[],
  target: { repositoryId: string; ref: string },
): IntegrationIntentRecord | null {
  const mine = intents.filter((it) => it.repositoryId === target.repositoryId && it.ref === target.ref);
  if (mine.length === 0) return null;
  const open = mine.filter((it) => isOpen(it.state));
  const pool = open.length > 0 ? open : mine;
  // `requestedAt` 是 ISO 串，字典序即时间序；同刻用 intentId 兜底保证确定性。
  return pool.reduce((best, it) => {
    if (it.requestedAt > best.requestedAt) return it;
    if (it.requestedAt < best.requestedAt) return best;
    return it.intentId > best.intentId ? it : best;
  });
}

/**
 * 申请前的本地闸。
 *
 * 它挡不住「候选过期」这类只有服务端才知道的事，但能挡住「SHA 形状不对就
 * 发出去」——那会得到一个 400，而操作者会以为是自己操作错了。
 */
export function requestGate(props: {
  canRequest: boolean;
  expectedTargetSha: string;
  candidate: IntegrationCandidate;
  current?: IntegrationIntentRecord | null;
  now?: number;
}): { allowed: boolean; reasons: readonly string[] } {
  const reasons: string[] = [];
  if (!props.canRequest) reasons.push(READER_ONLY_TEXT);
  if (!SHA_PATTERN.test(props.expectedTargetSha)) reasons.push("目标 SHA 形状不对，请刷新页面重新读取目标分支。");
  if (!SHA_PATTERN.test(props.candidate.candidateSha)) reasons.push("候选 SHA 形状不对。");
  if (props.candidate.approvalId.trim() === "") reasons.push("缺少批准编号，无法证明这个候选被批准过。");
  if (props.candidate.evidenceHash.trim().length !== 64) reasons.push("缺少验证证据摘要。");
  const current = props.current ?? null;
  if (current !== null && isOpen(current.state)) {
    reasons.push(
      isExpired(current, props.now ?? Date.now())
        ? PHASE_ACTIONS.expired
        : "这个分支上已经有一条未裁决的集成意图，先把它处理掉。",
    );
  }
  return { allowed: reasons.length === 0, reasons };
}

export function shortSha(value: string | null | undefined): string {
  return value === null || value === undefined || value === "" ? "—" : value.slice(0, 12);
}

export function shortHash(value: string | null | undefined): string {
  return value === null || value === undefined || value === "" ? "—" : value.slice(0, 8);
}

export function formatStamp(iso: string | null | undefined): string {
  if (iso === null || iso === undefined || iso === "") return "—";
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "—";
  const d = new Date(at);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 命令键。
 *
 * 内容相同就相同键——这是「超时后重试只取回同一份回执」的全部机制。
 * 内容变了（换目标、换候选）才是另一件事，必须换键。
 */
export function commandKeyFor(input: {
  repositoryId: string;
  ref: string;
  expectedTargetSha: string;
  candidateSha: string;
  approvalId: string;
}): string {
  const seed = [
    "integrate/v1",
    input.repositoryId,
    input.ref,
    input.expectedTargetSha,
    input.candidateSha,
    input.approvalId,
  ].join("\u0000");
  // 前 32 字节的 FNV-1a 两轮：足够避免同一次会话里的碰撞，且不引依赖。
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < seed.length; i += 1) {
    const c = seed.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
  }
  return `integrate-${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export function resolveCommandKeyFor(input: {
  intentId: string;
  attempt: number;
  decision: ResolveDecision;
  observedSha: string | null;
  reason: string;
}): string {
  const seed = [
    "integrate-resolve/v1",
    input.intentId,
    String(input.attempt),
    input.decision,
    input.observedSha ?? "",
    input.reason,
  ].join("\u0000");
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < seed.length; i += 1) {
    const c = seed.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
  }
  return `integrate-resolve-${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

/** 裁决前校验。`confirm` 没有实际 ref 值就是没有证据。 */
export function resolveGate(input: {
  decision: ResolveDecision;
  observedSha: string;
  reason: string;
  newSha: string;
}): { allowed: boolean; reasons: readonly string[] } {
  const reasons: string[] = [];
  const observed = input.observedSha.trim();
  if (input.reason.trim() === "") reasons.push(RESOLVE_REASON_REQUIRED);
  if (input.decision === "confirm") {
    if (observed === "") reasons.push(EVIDENCE_REQUIRED_TEXT);
    else if (!SHA_PATTERN.test(observed)) reasons.push("实际 ref 值不是合法的提交号。");
    else if (observed !== input.newSha) {
      reasons.push("读回来的值与候选不一致：要么没落上，要么落上的是别的提交。");
    }
  }
  return { allowed: reasons.length === 0, reasons };
}

/**
 * 失败分档。
 *
 * `ref-slot-taken` 与 `attempt-mismatch` 都要求**重读**而不是重试：它们的
 * 意思是「你手里的前提已经过期」，再点一次只会得到同样的答案。
 */
export function classifyIntegrationFailure(error: unknown): IntegrationFailure {
  const refusalOf = (details: unknown): IntegrationRefusal | null => {
    if (details === null || typeof details !== "object") return null;
    const raw = (details as { refusal?: unknown }).refusal;
    if (typeof raw !== "string") return null;
    return (INTEGRATION_REFUSALS as readonly string[]).includes(raw) ? (raw as IntegrationRefusal) : null;
  };
  if (!isApiRequestError(error)) {
    return {
      kind: "unknown",
      message: "未预期的错误。",
      refusal: null,
      reloadRequired: false,
      retryable: false,
    };
  }
  const err = error as ApiRequestError;
  const refusal = refusalOf(err.details);
  if (refusal !== null) {
    const reloadRequired = refusal === "ref-slot-taken" || refusal === "attempt-mismatch";
    return {
      kind: reloadRequired ? "stale" : "refusal",
      message: INTEGRATION_REFUSAL_TEXT[refusal],
      refusal,
      reloadRequired,
      retryable:
        !reloadRequired &&
        (refusal === "claim-expired" || refusal === "evidence-insufficient" || refusal === "target-unchanged"),
    };
  }
  const kind = err.kind as FailureKind;
  if (kind === "network") {
    return {
      kind: "offline",
      message: "网络中断。重试会用同一份申请把原回执取回来，不会重复排队。",
      refusal: null,
      reloadRequired: false,
      retryable: true,
    };
  }
  if (err.status === 409 || err.code === "STALE_VERSION") {
    return {
      kind: "stale",
      message: "目标或意图在你操作之后变了，请刷新后重新确认。",
      refusal: null,
      reloadRequired: true,
      retryable: false,
    };
  }
  if (err.status === 403) {
    return {
      kind: "forbidden",
      message: "没有在这个仓库上申请集成的权限。",
      refusal: null,
      reloadRequired: false,
      retryable: false,
    };
  }
  if (err.status === 404) {
    return {
      kind: "not-found",
      message: "功能或仓库不存在，或无权访问。",
      refusal: null,
      reloadRequired: true,
      retryable: false,
    };
  }
  if (err.status >= 500) {
    return {
      kind: "server",
      message: "服务暂时不可用；申请没有落库，稍后可以重试。",
      refusal: null,
      reloadRequired: false,
      retryable: true,
    };
  }
  return { kind: "unknown", message: err.message, refusal: null, reloadRequired: false, retryable: false };
}

/* ------------------------------------------------------------------ */
/* 传输                                                               */
/* ------------------------------------------------------------------ */

export interface IntegrationTransport {
  request(input: IntegrationRequestInput): Promise<IntegrationRequestResult>;
  read(intentId: string): Promise<IntegrationIntentRecord>;
  list(): Promise<readonly IntegrationIntentRecord[]>;
  resolve(intentId: string, input: ResolveInput): Promise<ResolveResult>;
}

interface TransportOptions {
  readonly projectId: string;
  readonly featureId: string;
  readonly fetch?: typeof globalThis.fetch;
}

interface RawIntent {
  intent?: Record<string, unknown>;
  intentId?: string;
  result?: Record<string, unknown>;
  replayed?: boolean;
  retestRequired?: boolean;
}

function asState(raw: unknown): IntegrationState {
  return typeof raw === "string" && (INTEGRATION_STATES as readonly string[]).includes(raw)
    ? (raw as IntegrationState)
    : "unknown";
}

function asEvidence(raw: unknown): readonly EvidenceRef[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    if (item === null || typeof item !== "object") return [];
    const row = item as { kind?: unknown; id?: unknown; sha256?: unknown };
    if (typeof row.kind !== "string" || typeof row.id !== "string") return [];
    return [{ kind: row.kind, id: row.id, sha256: typeof row.sha256 === "string" ? row.sha256 : null }];
  });
}

/** 把服务端返回的意图读成页面记录。**缺的字段一律按最保守的值**。 */
export function asIntent(raw: unknown): IntegrationIntentRecord {
  if (raw === null || typeof raw !== "object") {
    throw new Error("服务端返回的集成意图不是对象");
  }
  const outer = raw as Record<string, unknown>;
  // 服务端有两种形状：列表里是 `{intent: {...}, featureId, confirmed, ...}` 的视图，
  // 申请回执里是 `{intent: {...}, location, replayed}`。两种都把意图包在 `intent`
  // 下面。只看外层会让每一行都读成空意图——`intentId` 变成空串之后，
  // 页面再也点不到那一行，用户以为自己的申请凭空消失了。
  const row =
    outer.intent !== null && typeof outer.intent === "object"
      ? (outer.intent as Record<string, unknown>)
      : outer;
  const str = (value: unknown, fallback: string): string => (typeof value === "string" ? value : fallback);
  const int = (value: unknown, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return {
    intentId: str(row.intentId, ""),
    repositoryId: str(row.repositoryId, ""),
    ref: str(row.ref, ""),
    oldSha: typeof row.oldSha === "string" ? row.oldSha : null,
    newSha: str(row.newSha, ""),
    approvalId: str(row.approvalId, ""),
    approvalVersion: int(row.approvalVersion, 1),
    workOrderId: typeof row.workOrderId === "string" ? row.workOrderId : null,
    evidence: asEvidence(row.evidence),
    owner: str(row.owner, ""),
    deadline: str(row.deadline, ""),
    state: asState(row.state),
    attempt: int(row.attempt, 0),
    observedSha: typeof row.observedSha === "string" ? row.observedSha : null,
    detail: typeof row.detail === "string" ? row.detail : null,
    requestedAt: str(row.requestedAt, ""),
    settledAt: typeof row.settledAt === "string" ? row.settledAt : null,
  };
}

export function createIntegrationTransport(options: TransportOptions): IntegrationTransport {
  const doFetch = options.fetch ?? globalThis.fetch;
  const base = `/api/v1/projects/${options.projectId}/features/${options.featureId}/integrations`;

  async function call(url: string, init: RequestInit): Promise<unknown> {
    const response = await doFetch(url, init);
    const text = await response.text();
    const parsed: unknown = text === "" ? null : safeJson(text);
    if (!response.ok) {
      const body = (parsed ?? {}) as { code?: unknown; message?: unknown; details?: unknown };
      throw new ApiRequestError({
        code: (typeof body.code === "string" ? body.code : "INTERNAL") as never,
        status: response.status,
        kind: (response.status === 0
          ? "network"
          : response.status >= 500
            ? "server"
            : response.status === 409
              ? "conflict"
              : response.status === 403
                ? "forbidden"
                : "validation") as FailureKind,
        message: typeof body.message === "string" ? body.message : `HTTP ${response.status}`,
        details: body.details,
        retryable: response.status >= 500,
      });
    }
    return parsed;
  }

  return {
    async request(input) {
      const parsed = (await call(base, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": input.commandKey },
        body: JSON.stringify({
          repositoryId: input.repositoryId,
          ref: input.ref,
          expectedTargetSha: input.expectedTargetSha,
          candidateSha: input.candidateSha,
          approvalId: input.approvalId,
          evidence: input.evidence,
        }),
      })) as RawIntent;
      // 申请回执是 `{result: {intent, location, replayed}}`：先落到 `result` 里再取意图。
      const receipt = parsed.intent ?? parsed.result ?? parsed;
      const location =
        typeof parsed.result === "object" && parsed.result !== null
          ? (parsed.result as { location?: unknown }).location
          : undefined;
      return {
        intent: asIntent(receipt),
        location: typeof location === "string" ? location : "",
        replayed: parsed.replayed === true,
      };
    },
    async read(intentId) {
      const parsed = (await call(`${base.replace(/\/features\/[^/]+\/integrations$/, "/integrations")}/${intentId}`, {
        method: "GET",
      })) as RawIntent;
      return asIntent(parsed.intent ?? parsed.result);
    },
    async list() {
      const parsed = (await call(base, { method: "GET" })) as { intents?: unknown };
      return Array.isArray(parsed.intents) ? parsed.intents.map(asIntent) : [];
    },
    async resolve(intentId, input) {
      const parsed = (await call(
        `${base.replace(/\/features\/[^/]+\/integrations$/, "/integrations")}/${intentId}/resolve`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": input.commandKey },
          body: JSON.stringify({
            expectedAttempt: input.expectedAttempt,
            decision: input.decision,
            observedSha: input.observedSha,
            evidence: input.evidence,
            reason: input.reason,
          }),
        },
      )) as RawIntent;
      return {
        intent: asIntent(parsed.intent ?? parsed.result),
        retestRequired: parsed.retestRequired === true,
        replayed: parsed.replayed === true,
      };
    },
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* 组件                                                               */
/* ------------------------------------------------------------------ */

/**
 * 集成操作面板。
 *
 * 三块：目标与候选（只读事实）、当前意图（相位 + 动作）、裁决表单（只在
 * `needs-decision` / `unknown` 时出现）。
 */
export function IntegrationAction(props: IntegrationActionProps): React.JSX.Element {
  const now = props.now ?? Date.now;
  const transport = useMemo(
    () => createIntegrationTransport({ projectId: props.projectId, featureId: props.featureId }),
    [props.projectId, props.featureId],
  );
  const submit = props.onSubmit ?? transport.request.bind(transport);
  const resolveFn = props.onResolve ?? transport.resolve.bind(transport);

  const [intents, setIntents] = useState<readonly IntegrationIntentRecord[]>(props.intents ?? []);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<IntegrationFailure | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const [decision, setDecision] = useState<ResolveDecision>("confirm");
  const [observedSha, setObservedSha] = useState("");
  const [reason, setReason] = useState("");

  // 同一个 tick 里两次点击都看到 busy === false，所以守卫必须是 ref。
  const inFlight = useRef(false);

  useEffect(() => {
    if (props.intents === undefined) return;
    setIntents(props.intents);
  }, [props.intents]);

  const current = useMemo(
    () => pickCurrentIntent(intents, { repositoryId: props.target.repositoryId, ref: props.target.ref }),
    [intents, props.target.repositoryId, props.target.ref],
  );

  const phase = useMemo<IntegrationPhase>(() => {
    if (busy) return "requesting";
    if (current === null) return "idle";
    return intentPhase(current, now());
  }, [busy, current, now]);

  const gate = useMemo(
    () =>
      requestGate({
        canRequest: props.canRequest,
        expectedTargetSha: props.expectedTargetSha,
        candidate: props.candidate,
        current,
        now: now(),
      }),
    [props.canRequest, props.expectedTargetSha, props.candidate, current, now],
  );

  const merge = useCallback((intent: IntegrationIntentRecord) => {
    setIntents((prev) => {
      const without = prev.filter((it) => it.intentId !== intent.intentId);
      return [...without, intent];
    });
  }, []);

  const onRequest = useCallback(async () => {
    if (inFlight.current || !gate.allowed) return;
    inFlight.current = true;
    setBusy(true);
    setFailure(null);
    setSuccess(null);
    try {
      const outcome = await submit({
        repositoryId: props.target.repositoryId,
        ref: props.target.ref,
        expectedTargetSha: props.expectedTargetSha,
        candidateSha: props.candidate.candidateSha,
        approvalId: props.candidate.approvalId,
        evidence: [],
        commandKey: commandKeyFor({
          repositoryId: props.target.repositoryId,
          ref: props.target.ref,
          expectedTargetSha: props.expectedTargetSha,
          candidateSha: props.candidate.candidateSha,
          approvalId: props.candidate.approvalId,
        }),
      });
      merge(outcome.intent);
      setSuccess(outcome.replayed ? "这条申请此前已经受理过，显示的是同一条意图。" : "已受理，等待受信服务执行。");
      props.onRequested?.(outcome);
    } catch (error) {
      setFailure(classifyIntegrationFailure(error));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, [gate.allowed, merge, props, submit]);

  const onResolve = useCallback(
    async (target: IntegrationIntentRecord) => {
      if (inFlight.current) return;
      const check = resolveGate({
        decision,
        observedSha,
        reason,
        newSha: target.newSha,
      });
      if (!check.allowed) {
        setFailure({
          kind: "refusal",
          message: check.reasons.join(" "),
          refusal: null,
          reloadRequired: false,
          retryable: false,
        });
        return;
      }
      inFlight.current = true;
      setBusy(true);
      setFailure(null);
      setSuccess(null);
      try {
        const outcome = await resolveFn(target.intentId, {
          expectedAttempt: target.attempt,
          decision,
          observedSha: observedSha.trim() === "" ? null : observedSha.trim(),
          evidence: [],
          reason: reason.trim(),
          commandKey: resolveCommandKeyFor({
            intentId: target.intentId,
            attempt: target.attempt,
            decision,
            observedSha: observedSha.trim() === "" ? null : observedSha.trim(),
            reason: reason.trim(),
          }),
        });
        merge(outcome.intent);
        setSuccess(
          outcome.retestRequired
            ? "这次尝试已终止：需要在新基线上重新组合候选并复测。"
            : "已按你给出的证据确认为落上。",
        );
        setObservedSha("");
        setReason("");
        props.onResolved?.(outcome);
      } catch (error) {
        setFailure(classifyIntegrationFailure(error));
      } finally {
        inFlight.current = false;
        setBusy(false);
      }
    },
    [decision, merge, observedSha, props, reason, resolveFn],
  );

  const deliveredSha = current !== null && isConfirmed(current.state) ? current.observedSha : null;
  // 裁决也是「动作」，读者一个都不能看见。把它挂在 canRequest 之外，等于给只读
  // 身份留了一个能改状态的按钮。
  const showResolve =
    props.canRequest && current !== null && (current.state === "unknown" || current.state === "conflict");

  return (
    <section data-testid="integrate-action" data-phase={phase} aria-label="集成操作">
      <header data-testid="integrate-header">
        <h2 data-testid="integrate-title">{PHASE_HEADLINES[phase]}</h2>
        <p data-testid="integrate-next">{PHASE_ACTIONS[phase]}</p>
      </header>

      <dl data-testid="integrate-target">
        <dt>仓库</dt>
        <dd data-testid="integrate-repository">{props.target.repositoryName}</dd>
        <dt>目标分支</dt>
        <dd data-testid="integrate-ref">{props.target.ref}</dd>
        <dt>目标 SHA</dt>
        <dd data-testid="integrate-target-sha">{shortSha(props.expectedTargetSha)}</dd>
        <dt>批准候选</dt>
        <dd data-testid="integrate-candidate">{shortSha(props.candidate.candidateSha)}</dd>
        <dt>验证证据</dt>
        <dd data-testid="integrate-evidence">
          {props.candidate.validationId ?? "—"}
          {props.candidate.validationStatus ? `（${props.candidate.validationStatus}）` : ""}
          {` · 摘要 ${shortHash(props.candidate.evidenceHash)}`}
        </dd>
      </dl>

      <section data-testid="integrate-delivered">
        {deliveredSha === null ? (
          <p data-testid="integrate-delivered-empty">{NO_DELIVERY_TEXT}</p>
        ) : (
          <p data-testid="integrate-delivered-sha">
            {DELIVERED_TEXT}
            <code>{deliveredSha}</code>
          </p>
        )}
        {current !== null && current.state === "pending" ? (
          <p data-testid="integrate-not-proof">{NOT_A_PROOF_TEXT}</p>
        ) : null}
      </section>

      <section data-testid="integrate-history" aria-label="集成记录">
        {intents.length === 0 ? (
          <p data-testid="integrate-history-empty">{NO_INTENTS_TEXT}</p>
        ) : (
          <ul>
            {intents.map((it) => (
              <li
                key={it.intentId}
                data-testid="integrate-intent"
                data-intent={it.intentId}
                data-state={it.state}
                data-phase={intentPhase(it, now())}
              >
                <span data-testid="integrate-intent-state">{INTEGRATION_STATE_LABELS[it.state]}</span>
                <span data-testid="integrate-intent-sha">{shortSha(it.observedSha ?? it.newSha)}</span>
                <span data-testid="integrate-intent-at">{formatStamp(it.requestedAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {props.canRequest ? (
        <div data-testid="integrate-actions">
          <button
            type="button"
            data-testid="integrate-submit"
            onClick={() => {
              void onRequest();
            }}
            disabled={busy || !gate.allowed}
          >
            申请集成
          </button>
          {!gate.allowed ? (
            <ul data-testid="integrate-gate">
              {gate.reasons.map((text) => (
                <li key={text}>{text}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : (
        <p data-testid="integrate-reader-note">{READER_ONLY_TEXT}</p>
      )}

      {showResolve ? (
        <fieldset data-testid="integrate-resolve" aria-label="裁决">
          <legend>{PHASE_HEADLINES[phase]}</legend>
          <label htmlFor="integrate-resolve-decision">裁决</label>
          <select
            id="integrate-resolve-decision"
            data-testid="integrate-resolve-decision"
            value={decision}
            onChange={(event) => setDecision(event.target.value as ResolveDecision)}
          >
            {RESOLVE_DECISIONS.map((value) => (
              <option key={value} value={value}>
                {RESOLVE_DECISION_LABELS[value]}
              </option>
            ))}
          </select>
          <label htmlFor="integrate-resolve-observed">读回的实际 ref 值</label>
          <input
            id="integrate-resolve-observed"
            data-testid="integrate-resolve-observed"
            value={observedSha}
            onChange={(event) => setObservedSha(event.target.value)}
          />
          <label htmlFor="integrate-resolve-reason">理由</label>
          <textarea
            id="integrate-resolve-reason"
            data-testid="integrate-resolve-reason"
            maxLength={MAX_REASON_LENGTH}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
          <button
            type="button"
            data-testid="integrate-resolve-submit"
            disabled={busy}
            onClick={() => {
              if (current !== null) void onResolve(current);
            }}
          >
            提交裁决
          </button>
        </fieldset>
      ) : null}

      {failure !== null ? (
        <div data-testid="integrate-failure" data-kind={failure.kind}>
          <p data-testid="integrate-failure-message">{failure.message}</p>
          {failure.refusal !== null ? (
            <p data-testid="integrate-failure-refusal" data-refusal={failure.refusal}>
              {failure.refusal}
            </p>
          ) : null}
          {failure.reloadRequired ? <p data-testid="integrate-failure-reload">请刷新后重新确认。</p> : null}
        </div>
      ) : null}

      {success !== null ? <p data-testid="integrate-success">{success}</p> : null}
    </section>
  );
}

/** 给路由注册用：把加载好的意图直接喂给组件。 */
export function createIntegrationActionRoute(options: {
  projectId: string;
  featureId: string;
  loadIntents?: () => Promise<readonly IntegrationIntentRecord[]>;
}): () => Promise<{ projectId: string; featureId: string; intents: readonly IntegrationIntentRecord[] }> {
  const transport = createIntegrationTransport({
    projectId: options.projectId,
    featureId: options.featureId,
  });
  const load = options.loadIntents ?? transport.list.bind(transport);
  return async () => ({
    projectId: options.projectId,
    featureId: options.featureId,
    intents: await load(),
  });
}
