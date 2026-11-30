/**
 * 条件式集成：把一个**已经验证过**的候选提交搬到目标 ref 上，并且在动手之前
 * 就把「我要做什么」写进库里。
 *
 * 这一单只有一句话值得反复读：**先记意图，再动 ref；动完读回来，才算数。**
 * 围绕这句话有六条规则，每条都对应一种「事后没人说得清发生了什么」的翻车：
 *
 * 1. **意图先于动作。** 条件更新成功、进程在落库前崩掉，是这一单最危险的
 *    窗口。此时 ref 已经变了，而库里什么都没写；能救回来的唯一办法是
 *    「意图早就在库里」。所以顺序是 `create(intent)` → `conditionalUpdate` →
 *    `settle`，不是反过来。
 *
 * 2. **目标是别人也能改的东西。** 我们读到的 `expectedTargetSha` 只是「发起
 *    这一刻我看到的值」。真正做条件更新的是拿**同一个** old 值去比；比完
 *    还必须再读一次 ref，看它是不是真的变成了 new。三次观察，三个不同的
 *    问题：「我以为它在哪」「更新时它还在不在那」「更新后它去了哪」。
 *
 * 3. **测试结果不随 SHA 迁移。** 一张通过了的验证记录，说的是「这个 SHA 在
 *    那个用例下通过」。把它的结论套到另一个 SHA 上，等于让「测过」变成
 *    「测过别的东西」。所以验证记录的 `candidateSha` 与本次候选不等，一律
 *    拒绝，并要求在新基线上重新验证。
 *
 * 4. **非快进不是失败，是需要重新组合。** 两个候选从同一个提交起步，第一个
 *    集成后第二个就不再是快进。这时把第二个硬推上去，等于提交了一个**没有
 *    验证过的组合**。正确动作是：拒绝、保留候选、让人用新基线发布组合单并
 *    复测。这一条不靠调用方自觉，在这一层就判。
 *
 * 5. **未知不等于失败，也不等于成功。** 条件更新超时、连接断了、进程崩了，
 *    这些都是「不知道」。`unknown` 是一个独立状态，它的出路是**对账**：
 *    读真实 ref，对照 intent 里的 old/new 决定结果，而不是重试一次「也许
 *    已经成功过」的写。
 *
 * 6. **同一个 ref 上只能有一个未决意图。** 两个执行器同时想推同一个分支时，
 *    第二个必须看见第一个。这条由库里的部分唯一索引兜底，这一层只负责把
 *    「已有未决意图」翻译成一个可读的拒绝。
 *
 * 受信 Git 的读写全部走注入端口：这一层不连数据库、不连网络，生产里由
 * RP-V08 提供 HTTP 持久化与执行回执，测试里给内存实现即可。
 */

import { createHash, randomUUID } from "node:crypto";

import { assertAllowedRef, type MirrorRepository } from "../git/mirror.ts";

/* ------------------------------------------------------------------ */
/* 词汇表                                                             */
/* ------------------------------------------------------------------ */

export const INTEGRATE_VERSION = 1;

/**
 * 拒绝执行的理由。前六个是「没动手」或「动手前就发现不该动手」，后三个是
 * 「动了，但结果不能当成成功」。
 */
export const INTEGRATE_FAILURES = [
  "invalid-input",
  "ref-not-allowed",
  "approval-missing",
  "approval-not-approved",
  "approval-for-another-sha",
  "validation-missing",
  "validation-not-for-candidate",
  "validation-not-passing",
  "not-fast-forward",
  "target-moved",
  "ref-slot-taken",
  "intent-expired",
  "store-failed",
  "git-failed",
] as const;

export type IntegrateFailure = (typeof INTEGRATE_FAILURES)[number];

export class IntegrateError extends Error {
  readonly reason: IntegrateFailure;
  readonly details: Record<string, unknown>;

  constructor(reason: IntegrateFailure, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "IntegrateError";
    this.reason = reason;
    this.details = details;
  }
}

/**
 * 意图的生命周期。
 *
 * - `pending`：已落库，尚未确认结果。**默认状态**，因为「还没读回来」是
 *   最诚实的状态。
 * - `applied`：读回 ref 后确认等于 new。
 * - `unknown`：动作发出去了，但没有拿到可信回执。只能对账。
 * - `conflict`：读回 ref 后发现它既不是 old 也不是 new，或不是快进。这个 ref
 *   的后续系统写入应当暂停，直到有人裁决。
 * - `aborted`：动手之前就放弃了（批准失效、候选缺失、目标已推进）。ref 没被
 *   碰过。
 */
export const INTENT_STATES = ["pending", "applied", "unknown", "conflict", "aborted"] as const;

export type IntentState = (typeof INTENT_STATES)[number];

/** 对外报告的结论。与状态不同：它是给调用方分派的，不是给库看的。 */
export const INTEGRATE_OUTCOMES = ["applied", "already-applied", "retest-required", "blocked"] as const;

export type IntegrateOutcome = (typeof INTEGRATE_OUTCOMES)[number];

/** 对账之后，一个意图可以走向哪里。 */
export const RECONCILE_DECISIONS = ["applied", "retry", "conflict", "still-unknown"] as const;

export type ReconcileDecision = (typeof RECONCILE_DECISIONS)[number];

export const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const FENCE_PATTERN = /^[0-9]{1,32}$/;
export const MAX_REF_LENGTH = 200;
export const MAX_DETAIL_LENGTH = 1000;
export const MAX_EVIDENCE_ITEMS = 32;
export const DEFAULT_INTENT_TTL_MS = 15 * 60_000;
export const MIN_INTENT_TTL_MS = 30_000;
export const MAX_INTENT_TTL_MS = 24 * 60 * 60_000;
export const MAX_WALK_DEPTH = 4_096;

/* ------------------------------------------------------------------ */
/* 接口                                                               */
/* ------------------------------------------------------------------ */

/** 一条证据引用：批准时人看到的那几样东西。 */
export interface EvidenceRef {
  readonly kind: string;
  readonly id: string;
  readonly sha256?: string | null;
}

/**
 * 一次批准。
 *
 * `version` 与 `candidateSha` 都在这里，因为这个模块要回答两个不同的问题：
 * 「它被批准了吗」（decision）和「它批准的是**这个**候选吗」（candidateSha）。
 * 后者不能靠调用方保证：拿一个通过了的批准去集成另一个候选，是这类系统里
 * 最容易发生、也最难发现的一类越权。
 */
export interface Approval {
  readonly approvalId: string;
  readonly version: number;
  readonly decision: "pass" | "return" | "block";
  readonly candidateSha: string;
  /** 批准发生在什么时候。用于判断「意图是否过期」。 */
  readonly decidedAt?: string | null;
  /** 批准是否已被撤销。撤销了的批不准许新的集成。 */
  readonly revoked?: boolean;
}

/**
 * 一条验证记录。
 *
 * 只要三样：它是谁（`validationId`）、它测的是谁（`candidateSha`）、结论
 * 是什么（`status`）。多一个字段都不需要——判定只依赖这三样，而「测的是谁」
 * 正是本单第四条规则的核心。
 */
export interface ValidationRecord {
  readonly validationId: string;
  readonly candidateSha: string;
  readonly status: "passed" | "failed" | "errored" | "timed-out" | "uncovered" | "refused";
}

/** 调用方要集成的那个候选。 */
export interface ApprovedCandidate {
  readonly projectId: string;
  readonly repositoryId: string;
  readonly workOrderId?: string | null;
  readonly ref: string;
  /** 要搬上去的提交。必须是被批准、且被验证过的那个。 */
  readonly candidateSha: string;
  readonly approval: Approval | null;
  readonly validation: ValidationRecord | null;
  readonly evidence?: readonly EvidenceRef[];
}

/** 落库之后的一条意图。字段与 076 迁移一一对应。 */
export interface IntegrationIntent {
  readonly intentId: string;
  readonly projectId: string;
  readonly repositoryId: string;
  readonly ref: string;
  /** 发起时目标 ref 的值。**为 null 表示从未读过**，不是「空」。 */
  readonly oldSha: string | null;
  readonly newSha: string;
  readonly approvalId: string;
  readonly approvalVersion: number;
  readonly workOrderId: string | null;
  readonly evidence: readonly EvidenceRef[];
  readonly owner: string;
  readonly fence: string;
  readonly deadline: string;
  readonly state: IntentState;
  readonly attempt: number;
  readonly observedSha: string | null;
  readonly detail: string | null;
  readonly requestedAt: string;
  readonly settledAt: string | null;
}

/** 新建意图的输入（`intentId` 由本层生成，也可以由调用方指定以便重放）。 */
export interface NewIntent {
  readonly intentId: string;
  readonly projectId: string;
  readonly repositoryId: string;
  readonly ref: string;
  readonly oldSha: string | null;
  readonly newSha: string;
  readonly approvalId: string;
  readonly approvalVersion: number;
  readonly workOrderId: string | null;
  readonly evidence: readonly EvidenceRef[];
  readonly owner: string;
  readonly fence: string;
  readonly deadline: string;
  readonly now: string;
}

/**
 * 落定一条意图时能改的字段。**old/new/ref 永远不能改**。
 *
 * `state` 允许写回 `pending`，但只有一个正当用法：对账判定「可以按原条件
 * 重试」时把 `unknown` 退回 `pending` 并把 `attempt` 加一。其他任何路径都
 * 不该把一个已定论的意图改回未决。
 */
export interface SettlePatch {
  readonly state: IntentState;
  readonly observedSha: string | null;
  readonly detail: string | null;
  readonly settledAt: string;
  readonly attempt?: number;
}

/**
 * 意图端口。
 *
 * 生产由 RP-V08 用 HTTP 实现；测试里是内存。**这一层不认识 SQL**，因为受信
 * Git 执行器跑在 runner 上，它不该有数据库连接，也不该因为「顺手写一行」而
 * 拿到库的凭据。
 */
export interface IntentStore {
  /** 落一条意图。同一个 ref 已有未决意图时必须抛 `ref-slot-taken`。 */
  create(input: NewIntent): Promise<IntegrationIntent>;
  settle(intentId: string, patch: SettlePatch): Promise<IntegrationIntent>;
  /** 按 id 读回。重放与对账都靠它。 */
  find(intentId: string): Promise<IntegrationIntent | null>;
  /** 读某个 ref 上未结的意图（`pending`/`unknown`/`conflict`）。 */
  findOpen(repositoryId: string, ref: string): Promise<IntegrationIntent | null>;
}

/** 条件更新收到的回执。**它不是结论**，结论要靠读回 ref 得到。 */
export interface UpdateReceipt {
  /** 命令是否跑完了。跑完 ≠ 成功。 */
  readonly completed: boolean;
  /** Git 自己的说法：`ok`、`rejected`、`transport-failed`、`timeout`。 */
  readonly status: "ok" | "rejected" | "transport-failed" | "timeout" | "unknown";
  readonly detail?: string | null;
  /** 退出码，能给就给；不知道就 null。 */
  readonly exitCode?: number | null;
}

/**
 * 受信 Git 端口。
 *
 * 只暴露三件这一层真正需要的事：读一个 ref、按旧值条件更新、判断祖先关系。
 * 不给「无条件推」的入口——本单的存在理由就是拒绝无条件写。
 */
export interface IntegrateGit {
  /** 读 ref 当前指向。ref 不存在时返回 null（**不是抛错**）。 */
  readRef(ref: string): Promise<string | null>;
  /** 旧值条件更新。`expectedOld` 不匹配时返回 `rejected`，绝不动 ref。 */
  conditionalUpdate(input: {
    readonly ref: string;
    readonly expectedOld: string;
    readonly newSha: string;
    readonly intentId: string;
  }): Promise<UpdateReceipt>;
  /** new 是否是 old 的后代（快进判定的全部内容）。 */
  isAncestor(ancestor: string, descendant: string): Promise<boolean>;
}

export interface IntegrateDeps {
  readonly intents: IntentStore;
  readonly git: IntegrateGit;
  readonly repository: MirrorRepository;
  readonly owner: string;
  readonly fence: string;
  readonly now?: () => Date;
  readonly newId?: () => string;
  readonly intentTtlMs?: number;
}

/** 一次集成的结果。 */
export interface IntegrateResult {
  readonly version: number;
  readonly outcome: IntegrateOutcome;
  readonly intent: IntegrationIntent;
  /** 读回的 ref 值。`blocked` 且从未动过时为 null。 */
  readonly observedSha: string | null;
  readonly replayed: boolean;
  readonly failure: IntegrateFailure | null;
  readonly detail: string | null;
  /** 需要人做的事。`outcome` 说的是结论，这里是下一步。 */
  readonly nextStep: string | null;
}

/* ------------------------------------------------------------------ */
/* 小工具                                                             */
/* ------------------------------------------------------------------ */

function fail(reason: IntegrateFailure, message: string, details: Record<string, unknown> = {}): never {
  throw new IntegrateError(reason, message, details);
}

function assertSha(value: unknown, field: string): string {
  if (typeof value !== "string" || !SHA_PATTERN.test(value)) {
    fail("invalid-input", `${field} 必须是 40 位或 64 位小写十六进制提交号`, { field, value: String(value).slice(0, 80) });
  }
  return value;
}

function assertIntentId(value: unknown, field = "intentId"): string {
  if (typeof value !== "string" || !/^[0-9a-fA-F-]{8,64}$/.test(value)) {
    fail("invalid-input", `${field} 形状异常`, { field, value: String(value).slice(0, 80) });
  }
  return value;
}

function assertFence(value: unknown): string {
  if (typeof value !== "string" || !FENCE_PATTERN.test(value)) {
    fail("invalid-input", "fence 必须是 1 到 32 位数字", { value: String(value).slice(0, 40) });
  }
  return value;
}

function assertOwner(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 200) {
    fail("invalid-input", "owner 不能为空且不超过 200 个字符");
  }
  return value;
}

function assertRef(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_REF_LENGTH) {
    fail("invalid-input", `ref 必须是 1 到 ${MAX_REF_LENGTH} 个字符的字符串`);
  }
  return value;
}

function clip(text: string | null | undefined, limit = MAX_DETAIL_LENGTH): string | null {
  if (text === null || text === undefined) return null;
  const value = String(text);
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

function normaliseEvidence(raw: readonly EvidenceRef[] | undefined): EvidenceRef[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) fail("invalid-input", "evidence 必须是数组");
  if (raw.length > MAX_EVIDENCE_ITEMS) {
    fail("invalid-input", `evidence 最多 ${MAX_EVIDENCE_ITEMS} 条`, { count: raw.length });
  }
  return raw.map((item, index) => {
    if (typeof item !== "object" || item === null) {
      fail("invalid-input", `evidence[${index}] 必须是对象`);
    }
    const kind = typeof item.kind === "string" ? item.kind.trim() : "";
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (kind.length === 0 || kind.length > 40) {
      fail("invalid-input", `evidence[${index}].kind 必须是 1 到 40 个字符`, { index });
    }
    if (id.length === 0 || id.length > 200) {
      fail("invalid-input", `evidence[${index}].id 必须是 1 到 200 个字符`, { index });
    }
    const sha256 = typeof item.sha256 === "string" && /^[0-9a-f]{64}$/.test(item.sha256) ? item.sha256 : null;
    return { kind, id, sha256 };
  });
}

/**
 * 意图的指纹。
 *
 * 用来判断「同一个 intentId 的两次提交是不是同一件事」。**不含时间**：一个
 * 重试的请求时间一定会变，把它折进指纹会让每次重试都变成「另一个意图」。
 */
export function intentFingerprint(input: {
  readonly projectId: string;
  readonly repositoryId: string;
  readonly ref: string;
  readonly oldSha: string;
  readonly newSha: string;
  readonly approvalId: string;
  readonly approvalVersion: number;
}): string {
  const material = [
    `v${INTEGRATE_VERSION}`,
    input.projectId,
    input.repositoryId,
    input.ref,
    input.oldSha,
    input.newSha,
    input.approvalId,
    String(input.approvalVersion),
  ].join("\u0000");
  return createHash("sha256").update(material).digest("hex");
}

/* ------------------------------------------------------------------ */
/* 判定的纯函数部分                                                    */
/* ------------------------------------------------------------------ */

/**
 * 批准与验证的门。
 *
 * 顺序是有意的：先说「批准存在」，再说「批准的是这个候选」，最后说「这个候选
 * 被验证过」。反过来报错会让一个「批准了别的 SHA」的问题显示成「没有验证
 * 记录」，排查方向整个歪掉。
 */
export function checkApproval(input: ApprovedCandidate): void {
  const { approval, validation, candidateSha } = input;

  if (approval === null) {
    fail("approval-missing", "没有批准记录；未经审阅的候选不能集成", { candidateSha });
  }
  if (approval.decision !== "pass") {
    fail("approval-not-approved", `批准记录的结论是 ${approval.decision}，只有通过的批准才能集成`, {
      approvalId: approval.approvalId,
      decision: approval.decision,
    });
  }
  if (approval.revoked === true) {
    fail("approval-not-approved", "这份批准已被撤销；撤销是新的决定，需要重新审阅", {
      approvalId: approval.approvalId,
    });
  }
  if (approval.candidateSha !== candidateSha) {
    fail("approval-for-another-sha", "批准的是另一个候选；拿通过了的批准去集成别的提交不算被批准", {
      approvalId: approval.approvalId,
      approvedSha: approval.candidateSha,
      candidateSha,
    });
  }
  if (validation === null) {
    fail("validation-missing", "没有验证记录；被批准的候选必须先在独立测试里跑过", { candidateSha });
  }
  if (validation.candidateSha !== candidateSha) {
    fail("validation-not-for-candidate", "这条验证记录测的是另一个 SHA；测试结果不随 SHA 迁移", {
      validationId: validation.validationId,
      validatedSha: validation.candidateSha,
      candidateSha,
    });
  }
  if (validation.status !== "passed") {
    fail("validation-not-passing", `验证结论是 ${validation.status}，只有通过才能集成`, {
      validationId: validation.validationId,
      status: validation.status,
    });
  }
}

/**
 * 对账：拿读回来的 ref 值与意图里的 old/new 比对，给出结论。
 *
 * 这是整单最需要写清楚的一个函数，因为「未知」在真实世界里是常态而不是
 * 异常。四条出路各自对应一种真实情形：
 *
 * - ref === new：条件更新**已经生效**，只是回执丢了。等于成功。
 * - ref === old：ref 没动。若执行器确定那次写没发出去（或已被判失败），
 *   可以按原条件重试；否则仍然未知。
 * - 其他 SHA：有人在这期间推了别的东西。这是**冲突**，不是「再试一次」。
 *   重试会把别人的提交悄悄挤掉，所以 ref 的后续系统写入要暂停。
 */
export function decideReconciliation(input: {
  readonly intent: Pick<IntegrationIntent, "oldSha" | "newSha" | "state">;
  readonly observedSha: string | null;
  readonly executorExited: boolean;
}): { decision: ReconcileDecision; detail: string } {
  const { intent, observedSha, executorExited } = input;

  if (intent.oldSha === null) {
    // 没有旧值就没有「条件」可言；这条意图本就不该走到读回这一步。
    return { decision: "still-unknown", detail: "这条意图没有记录旧值，无法按条件判断它是否生效" };
  }
  if (observedSha === null) {
    return { decision: "still-unknown", detail: "读不到这个 ref 的当前值，无法判断集成是否生效" };
  }
  if (observedSha === intent.newSha) {
    return { decision: "applied", detail: "ref 的实际值就是目标候选，条件更新已生效（回执丢失不影响结论）" };
  }
  if (observedSha === intent.oldSha) {
    if (!executorExited) {
      return { decision: "still-unknown", detail: "ref 仍是旧值，但上一次执行还没有结束，不能断言它不会生效" };
    }
    return { decision: "retry", detail: "ref 仍是旧值且执行已结束，可以按原条件重试" };
  }
  return {
    decision: "conflict",
    detail: "ref 既不是旧值也不是新值：这期间有人推进了它，需要人裁决，不能自动重试",
  };
}

/**
 * 快进判定。
 *
 * `expectedOld` 是发起时看到的那个值。真正的判定要读**当下**的 ref：如果它
 * 已经被别人推进，`expectedOld` 就不再是判定基准了。
 */
export function isFastForward(ancestor: boolean): boolean {
  return ancestor;
}

/* ------------------------------------------------------------------ */
/* 主流程                                                             */
/* ------------------------------------------------------------------ */

interface Prepared {
  readonly candidate: ApprovedCandidate;
  readonly ref: string;
  readonly candidateSha: string;
  readonly evidence: readonly EvidenceRef[];
}

function prepare(candidate: ApprovedCandidate, repository: MirrorRepository): Prepared {
  if (typeof candidate !== "object" || candidate === null) {
    fail("invalid-input", "必须提供待集成的候选");
  }
  const ref = assertRef(candidate.ref);
  const candidateSha = assertSha(candidate.candidateSha, "candidateSha");
  assertIntentId(candidate.projectId, "projectId");
  assertIntentId(candidate.repositoryId, "repositoryId");
  if (candidate.repositoryId !== repository.id) {
    fail("invalid-input", "候选所属仓库与执行器持有的仓库不是同一个", {
      candidateRepositoryId: candidate.repositoryId,
      repositoryId: repository.id,
    });
  }
  if (candidate.projectId !== repository.projectId) {
    fail("invalid-input", "候选所属项目与仓库所属项目不一致", {
      candidateProjectId: candidate.projectId,
      repositoryProjectId: repository.projectId,
    });
  }
  try {
    assertAllowedRef(repository, ref);
  } catch (error) {
    fail("ref-not-allowed", error instanceof Error ? error.message : `ref ${ref} 不在受信清单内`, { ref });
  }
  return { candidate, ref, candidateSha, evidence: normaliseEvidence(candidate.evidence) };
}

function requirePassed(prepared: Prepared): { approval: Approval; validation: ValidationRecord } {
  checkApproval(prepared.candidate);
  return {
    approval: prepared.candidate.approval as Approval,
    validation: prepared.candidate.validation as ValidationRecord,
  };
}

function deadlineFor(now: Date, ttlMs: number): string {
  const ttl = Math.min(Math.max(ttlMs, MIN_INTENT_TTL_MS), MAX_INTENT_TTL_MS);
  return new Date(now.getTime() + ttl).toISOString();
}

function blocked(
  intent: IntegrationIntent,
  failure: IntegrateFailure,
  detail: string,
  nextStep: string,
): IntegrateResult {
  return {
    version: INTEGRATE_VERSION,
    outcome: "blocked",
    intent,
    observedSha: intent.observedSha,
    replayed: false,
    failure,
    detail,
    nextStep,
  };
}

/**
 * 集成一个已验证的候选。
 *
 * 五步，与工单的伪代码一一对应：
 *
 * 1. 确认人批准和候选已验证（`requirePassed`，失败即 `aborted`）；
 * 2. 比较目标 ref（读一次，与 `expectedTargetSha` 比）；
 * 3. 条件更新（old → new，或什么都不做）；
 * 4. 读取真实 ref 确认（**这一步才是结论**）；
 * 5. 保存交付 SHA（把读到的值写回意图）。
 */
export async function integrate(
  deps: IntegrateDeps,
  candidate: ApprovedCandidate,
  expectedTargetSha: string,
): Promise<IntegrateResult> {
  const prepared = prepare(candidate, deps.repository);
  const expected = assertSha(expectedTargetSha, "expectedTargetSha");
  const owner = assertOwner(deps.owner);
  const fence = assertFence(deps.fence);
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => cryptoRandomId());
  const startedAt = now();

  // ---- 1. 批准与验证 -------------------------------------------------
  // 这一段的三个拒绝都发生在**动 ref 之前**，所以它们都能直接落 `aborted`：
  // 意图存在过、被拒绝过，这是审计需要的事实；而 ref 没被碰过，这也是事实。
  let approval: Approval;
  let validation: ValidationRecord;
  try {
    const passed = requirePassed(prepared);
    approval = passed.approval;
    validation = passed.validation;
  } catch (error) {
    if (!(error instanceof IntegrateError)) throw error;
    const aborted = await recordAborted(deps, {
      intentId: newId(),
      prepared,
      owner,
      fence,
      observedSha: null,
      detail: error.message,
      now: startedAt,
    });
    return blocked(
      aborted,
      error.reason,
      error.message,
      error.reason === "validation-not-for-candidate" || error.reason === "validation-missing"
        ? "在新基线上重新跑独立测试，绑定这个候选 SHA 后再申请集成"
        : "重新审阅这个候选并取得通过的批准",
    );
  }

  // ---- 2. 比较目标 ---------------------------------------------------
  let targetNow: string | null;
  try {
    targetNow = await deps.git.readRef(prepared.ref);
  } catch (error) {
    fail("git-failed", `读取 ${prepared.ref} 的当前值失败：${describe(error)}`, { ref: prepared.ref });
  }
  if (targetNow === prepared.candidateSha) {
    // 目标上已经就是这个候选。再推一次毫无意义，但**说「已经生效了」是有
    // 意义的**：调用方重试时最想知道的就是「我上次到底成没成」。这里落一条
    // 结论为 applied 的意图，`replayed: true` 说明它不是这次推上去的。
    const already = await recordSettled(deps, {
      intentId: newId(),
      prepared,
      approval,
      owner,
      fence,
      observedSha: targetNow,
      detail: `目标 ${prepared.ref} 已经指向候选 ${prepared.candidateSha}，无需再次集成`,
      now: startedAt,
    });
    return {
      version: INTEGRATE_VERSION,
      outcome: "already-applied",
      intent: already,
      observedSha: targetNow,
      replayed: true,
      failure: null,
      detail: already.detail,
      nextStep: null,
    };
  }

  if (targetNow !== expected) {
    const aborted = await recordAborted(deps, {
      intentId: newId(),
      prepared,
      owner,
      fence,
      observedSha: targetNow,
      detail:
        targetNow === null
          ? `目标 ref ${prepared.ref} 当前不存在；发起时的观察是 ${expected}`
          : `目标 ref 已被推进到 ${targetNow}，与你看到的 ${expected} 不一致`,
      now: startedAt,
    });
    return blocked(
      aborted,
      "target-moved",
      aborted.detail ?? "目标已被推进",
      "在新基线（" + (targetNow ?? "未知") + "）上重新发布组合工单并复测，通过后重新申请集成",
    );
  }

  // 快进判定：不是快进就不是「搬上去」，而是「合出一个没验过的组合」。
  let ancestor: boolean;
  try {
    ancestor = await deps.git.isAncestor(expected, prepared.candidateSha);
  } catch (error) {
    fail("git-failed", `判断祖先关系失败：${describe(error)}`, { base: expected, candidate: prepared.candidateSha });
  }
  if (!isFastForward(ancestor)) {
    const aborted = await recordAborted(deps, {
      intentId: newId(),
      prepared,
      owner,
      fence,
      observedSha: targetNow,
      detail: `候选 ${prepared.candidateSha} 不是 ${prepared.ref} 当前值 ${expected} 的后代；把非快进推上去等于提交一个没有验证过的组合`,
      now: startedAt,
    });
    return blocked(
      aborted,
      "not-fast-forward",
      aborted.detail ?? "非快进",
      "用开发包在新基线上组合原候选，冲突在这张单里解决；独立测试绑定新 SHA 后再申请集成",
    );
  }

  // ---- 3. 先落意图 ---------------------------------------------------
  //
  // 同一个 ref 上只能有一个未决意图（库里还有一条部分唯一索引兜底）。先自己
  // 查一次，是为了把「有个旧意图还没结」和「刚才撞了唯一索引」区分开：前者
  // 要告诉人先去对账，后者是并发，话术不同。
  const open = await deps.intents.findOpen(deps.repository.id, prepared.ref).catch(() => null);
  if (open !== null) {
    const expired = Date.parse(open.deadline) <= startedAt.getTime();
    return blocked(
      open,
      expired ? "intent-expired" : "ref-slot-taken",
      expired
        ? `这个 ref 上有一条已过期的未结意图（${open.intentId}，期限 ${open.deadline}）`
        : `这个 ref 上还有一条未结的集成意图（${open.intentId}，状态 ${open.state}）`,
      expired
        ? "先对账这条过期意图：读真实 ref 裁决它到底生效没有，再重新申请"
        : "先对账那条意图；同一个 ref 不能有两个同时进行中的集成",
    );
  }

  const intentId = newId();
  const deadline = deadlineFor(startedAt, deps.intentTtlMs ?? DEFAULT_INTENT_TTL_MS);
  let intent: IntegrationIntent;
  try {
    intent = await deps.intents.create({
      intentId,
      projectId: prepared.candidate.projectId,
      repositoryId: deps.repository.id,
      ref: prepared.ref,
      oldSha: expected,
      newSha: prepared.candidateSha,
      approvalId: approval.approvalId,
      approvalVersion: approval.version,
      workOrderId: prepared.candidate.workOrderId ?? null,
      evidence: prepared.evidence,
      owner,
      fence,
      deadline,
      now: startedAt.toISOString(),
    });
  } catch (error) {
    if (error instanceof IntegrateError && error.reason === "ref-slot-taken") {
      const open = await deps.intents.findOpen(deps.repository.id, prepared.ref).catch(() => null);
      if (open !== null) {
        return blocked(
          open,
          "ref-slot-taken",
          `这个 ref 上还有一条未结的集成意图（${open.intentId}，状态 ${open.state}）`,
          "先对账那条意图；同一个 ref 不能有两个同时进行中的集成",
        );
      }
    }
    if (error instanceof IntegrateError) throw error;
    fail("store-failed", `写入集成意图失败：${describe(error)}`, { intentId });
  }

  // ---- 4. 条件更新 ---------------------------------------------------
  let receipt: UpdateReceipt;
  try {
    receipt = await deps.git.conditionalUpdate({
      ref: prepared.ref,
      expectedOld: expected,
      newSha: prepared.candidateSha,
      intentId,
    });
  } catch (error) {
    // 抛错 = 不知道发出去没有。这是 `unknown`，不是失败。
    receipt = { completed: false, status: "unknown", detail: describe(error), exitCode: null };
  }

  // ---- 5. 读回真实 ref -----------------------------------------------
  let observed: string | null = null;
  let readError: string | null = null;
  try {
    observed = await deps.git.readRef(prepared.ref);
  } catch (error) {
    readError = describe(error);
  }

  const settledAt = now().toISOString();

  if (readError !== null) {
    const marked = await settleQuietly(deps, intentId, {
      state: "unknown",
      observedSha: null,
      detail: clip(`条件更新回执：${receipt.status}；但读回 ref 失败：${readError}`),
      settledAt,
      attempt: receipt.status === "ok" ? 1 : 0,
    });
    return {
      version: INTEGRATE_VERSION,
      outcome: "blocked",
      intent: marked,
      observedSha: null,
      replayed: false,
      failure: "git-failed",
      detail: marked.detail,
      nextStep: "读不到 ref 就无法确认结果；等待对账（先读真实 ref，再裁决）",
    };
  }

  if (observed === prepared.candidateSha) {
    const applied = await settleQuietly(deps, intentId, {
      state: "applied",
      observedSha: observed,
      detail: clip(`条件更新回执：${receipt.status}；读回 ref 已等于候选`),
      settledAt,
      attempt: 1,
    });
    return {
      version: INTEGRATE_VERSION,
      outcome: "applied",
      intent: applied,
      observedSha: observed,
      replayed: false,
      failure: null,
      detail: `已将 ${prepared.ref} 从 ${expected} 推进到 ${prepared.candidateSha}`,
      nextStep: null,
    };
  }

  if (observed === expected) {
    // ref 没动。回执说成功了？（Git 的成功回执在无独占锁的远端上并不少见。）
    // 一律记 unknown：**没有变化的 ref 不能证明写入生效过**。
    const marked = await settleQuietly(deps, intentId, {
      state: receipt.status === "rejected" ? "aborted" : "unknown",
      observedSha: observed,
      detail: clip(
        `条件更新回执 ${receipt.status}${receipt.detail ? `（${receipt.detail}）` : ""}，但读回 ref 仍是旧值 ${expected}`,
      ),
      settledAt,
      attempt: receipt.status === "rejected" ? 0 : 1,
    });
    return {
      version: INTEGRATE_VERSION,
      outcome: "blocked",
      intent: marked,
      observedSha: observed,
      replayed: false,
      failure: receipt.status === "rejected" ? "target-moved" : "git-failed",
      detail: marked.detail,
      nextStep:
        receipt.status === "rejected"
          ? "条件更新被拒绝（目标已在别处推进）；重新读目标，基于新基线复测后再集成"
          : "结果未知：等待对账读取真实 ref 后再决定",
    };
  }

  // 既不是 old 也不是 new：有人在这期间推了别的东西。
  const conflicted = await settleQuietly(deps, intentId, {
    state: "conflict",
    observedSha: observed,
    detail: clip(`读回 ref 是 ${observed}，既不是旧值也不是候选；这期间有人推进了它`),
    settledAt,
    attempt: 1,
  });
  return {
    version: INTEGRATE_VERSION,
    outcome: "retest-required",
    intent: conflicted,
    observedSha: observed,
    replayed: false,
    failure: "target-moved",
    detail: conflicted.detail,
    nextStep: "外部推进了目标；由人裁决后在新基线上重新组合并复测，本候选保留不丢弃",
  };
}

async function settleQuietly(
  deps: IntegrateDeps,
  intentId: string,
  patch: SettlePatch,
): Promise<IntegrationIntent> {
  try {
    return await deps.intents.settle(intentId, patch);
  } catch (error) {
    // 落库失败不能吞掉「ref 已经变了」这个事实，所以要把它带回调用方。这里
    // 没有 intent 可返回时，用一条合成的内存对象把已经观察到的东西交出去，
    // 让调用方能落日志、能对账。
    return {
      intentId,
      projectId: "",
      repositoryId: deps.repository.id,
      ref: "",
      oldSha: null,
      newSha: "",
      approvalId: "",
      approvalVersion: 1,
      workOrderId: null,
      evidence: [],
      owner: deps.owner,
      fence: deps.fence,
      deadline: "",
      state: patch.state,
      attempt: patch.attempt ?? 0,
      observedSha: patch.observedSha,
      detail: clip(`${patch.detail ?? ""}（落库失败：${describe(error)}）`),
      requestedAt: "",
      settledAt: patch.settledAt,
    };
  }
}

/**
 * 一条「本来就已经达成」的审计。
 *
 * 与 `recordAborted` 相反：ref 上确实已经是候选了，只是**不是这次**推上去的。
 * 落一条 applied 是为了让重放的调用方拿到确定的答复，而不是被 `target-moved`
 * 吓一跳。
 */
async function recordSettled(
  deps: IntegrateDeps,
  input: {
    intentId: string;
    prepared: Prepared;
    approval: Approval;
    owner: string;
    fence: string;
    observedSha: string;
    detail: string;
    now: Date;
  },
): Promise<IntegrationIntent> {
  const deadline = deadlineFor(input.now, deps.intentTtlMs ?? DEFAULT_INTENT_TTL_MS);
  let intent: IntegrationIntent;
  try {
    intent = await deps.intents.create({
      intentId: input.intentId,
      projectId: input.prepared.candidate.projectId,
      repositoryId: deps.repository.id,
      ref: input.prepared.ref,
      // oldSha 就是候选本身：这条意图没有「从哪推到哪」，它记录的是「我来时
      // ref 已经在这儿了」。
      oldSha: input.observedSha,
      newSha: input.prepared.candidateSha,
      approvalId: input.approval.approvalId,
      approvalVersion: input.approval.version,
      workOrderId: input.prepared.candidate.workOrderId ?? null,
      evidence: input.prepared.evidence,
      owner: input.owner,
      fence: input.fence,
      deadline,
      now: input.now.toISOString(),
    });
  } catch (error) {
    if (error instanceof IntegrateError && error.reason === "ref-slot-taken") {
      const held = await deps.intents.findOpen(deps.repository.id, input.prepared.ref).catch(() => null);
      if (held !== null) return held;
    }
    // 端口坏了也不能让调用方拿到一句「成功了」。把已经观察到的事实原样交
    // 出去，并如实标成还没落库。
    return {
      intentId: input.intentId,
      projectId: input.prepared.candidate.projectId,
      repositoryId: deps.repository.id,
      ref: input.prepared.ref,
      oldSha: input.observedSha,
      newSha: input.prepared.candidateSha,
      approvalId: input.approval.approvalId,
      approvalVersion: input.approval.version,
      workOrderId: input.prepared.candidate.workOrderId ?? null,
      evidence: input.prepared.evidence,
      owner: input.owner,
      fence: input.fence,
      deadline,
      state: "applied",
      attempt: 0,
      observedSha: input.observedSha,
      detail: clip(`${input.detail}（落库失败：${describe(error)}）`),
      requestedAt: input.now.toISOString(),
      settledAt: input.now.toISOString(),
    };
  }
  return settleQuietly(deps, intent.intentId, {
    state: "applied",
    observedSha: input.observedSha,
    detail: clip(input.detail),
    settledAt: input.now.toISOString(),
    attempt: 0,
  });
}

async function recordAborted(
  deps: IntegrateDeps,
  input: {
    intentId: string;
    prepared: Prepared;
    owner: string;
    fence: string;
    observedSha: string | null;
    detail: string;
    now: Date;
  },
): Promise<IntegrationIntent> {
  // 一段「什么都没做」的审计。它必须落库：否则事后只能看到「没有集成」，
  // 看不出「有人试过、被拒绝了、理由是什么」。
  const deadline = deadlineFor(input.now, deps.intentTtlMs ?? DEFAULT_INTENT_TTL_MS);
  let intent: IntegrationIntent;
  try {
    intent = await deps.intents.create({
      intentId: input.intentId,
      projectId: input.prepared.candidate.projectId,
      repositoryId: deps.repository.id,
      ref: input.prepared.ref,
      oldSha: input.observedSha,
      newSha: input.prepared.candidateSha,
      approvalId: input.prepared.candidate.approval?.approvalId ?? "00000000-0000-0000-0000-000000000000",
      approvalVersion: input.prepared.candidate.approval?.version ?? 1,
      workOrderId: input.prepared.candidate.workOrderId ?? null,
      evidence: input.prepared.evidence,
      owner: input.owner,
      fence: input.fence,
      deadline,
      now: input.now.toISOString(),
    });
  } catch (error) {
    if (error instanceof IntegrateError && error.reason === "ref-slot-taken") {
      const open = await deps.intents.findOpen(deps.repository.id, input.prepared.ref).catch(() => null);
      if (open !== null) return open;
    }
    return {
      intentId: input.intentId,
      projectId: input.prepared.candidate.projectId,
      repositoryId: deps.repository.id,
      ref: input.prepared.ref,
      oldSha: input.observedSha,
      newSha: input.prepared.candidateSha,
      approvalId: "",
      approvalVersion: 1,
      workOrderId: input.prepared.candidate.workOrderId ?? null,
      evidence: input.prepared.evidence,
      owner: input.owner,
      fence: input.fence,
      deadline,
      state: "aborted",
      attempt: 0,
      observedSha: input.observedSha,
      detail: clip(input.detail),
      requestedAt: input.now.toISOString(),
      settledAt: input.now.toISOString(),
    };
  }
  return settleQuietly(deps, intent.intentId, {
    state: "aborted",
    observedSha: input.observedSha,
    detail: clip(input.detail),
    settledAt: input.now.toISOString(),
    attempt: 0,
  });
}

/* ------------------------------------------------------------------ */
/* 对账                                                               */
/* ------------------------------------------------------------------ */

export interface ReconcileInput {
  readonly intentId: string;
  /** 上一次执行（那次 Git 命令）是否已经结束。 */
  readonly executorExited: boolean;
  /** 批准在**此刻**是否仍然有效。已撤销的批准不允许按原条件重试。 */
  readonly approvalStillValid?: boolean;
}

/**
 * 对账：把一个未决意图推进到一个确定状态。
 *
 * 这一步**只能由人触发**（RP-V08 的接口），因为没有哪个执行器能证明自己
 * 「肯定没成功」。它做的唯一一件事是读真实 ref，然后按 `decideReconciliation`
 * 的规则落一个状态。
 */
export async function reconcileIntent(
  deps: IntegrateDeps,
  input: ReconcileInput,
): Promise<{ outcome: "applied" | "retry-allowed" | "conflict" | "still-unknown"; intent: IntegrationIntent; detail: string }> {
  const intentId = assertIntentId(input.intentId);
  const intent = await deps.intents.find(intentId);
  if (intent === null) {
    fail("invalid-input", `找不到意图 ${intentId}`, { intentId });
  }
  if (intent.state === "applied" || intent.state === "aborted") {
    // 已经定论的不再对账；重放一遍对账会让人以为「又发生了一次」。
    return { outcome: intent.state === "applied" ? "applied" : "still-unknown", intent, detail: "这条意图已经有结论，不再对账" };
  }

  let observed: string | null = null;
  let readError: string | null = null;
  try {
    observed = await deps.git.readRef(intent.ref);
  } catch (error) {
    readError = describe(error);
  }
  if (readError !== null) {
    return { outcome: "still-unknown", intent, detail: `读 ref 失败，仍然未知：${readError}` };
  }

  const verdict = decideReconciliation({ intent, observedSha: observed, executorExited: input.executorExited });
  const settledAt = (deps.now ?? (() => new Date()))().toISOString();

  if (verdict.decision === "applied") {
    const settled = await settleQuietly(deps, intentId, {
      state: "applied",
      observedSha: observed,
      detail: clip(verdict.detail),
      settledAt,
    });
    return { outcome: "applied", intent: settled, detail: verdict.detail };
  }

  if (verdict.decision === "retry") {
    if (input.approvalStillValid === false) {
      const settled = await settleQuietly(deps, intentId, {
        state: "aborted",
        observedSha: observed,
        detail: clip("批准已被撤销；ref 未动，因此不重试，需要重新审阅"),
        settledAt,
      });
      return { outcome: "conflict", intent: settled, detail: settled.detail ?? "批准已撤销" };
    }
    // 重试不改状态：仍是 pending，但 attempt 加一，让别人看得出试过几次。
    const retried = await deps.intents.settle(intentId, {
      state: "pending",
      observedSha: observed,
      detail: clip(`${verdict.detail}（第 ${intent.attempt + 1} 次）`),
      settledAt: intent.settledAt as string,
      attempt: intent.attempt + 1,
    });
    return { outcome: "retry-allowed", intent: retried, detail: verdict.detail };
  }

  if (verdict.decision === "conflict") {
    const settled = await settleQuietly(deps, intentId, {
      state: "conflict",
      observedSha: observed,
      detail: clip(verdict.detail),
      settledAt,
    });
    return { outcome: "conflict", intent: settled, detail: verdict.detail };
  }

  return { outcome: "still-unknown", intent, detail: verdict.detail };
}

/* ------------------------------------------------------------------ */
/* 辅助                                                               */
/* ------------------------------------------------------------------ */

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function cryptoRandomId(): string {
  // intentId 要先落库再动 ref，所以它必须在**动手之前**就有一个形状正确、
  // 全局唯一的值。`crypto.randomUUID` 满足 uuid 列的形状要求。
  return randomUUID();
}
