/**
 * 验收草稿：把「批准的标准」和「绑在这个候选上的证据」拼成一份逐条结论的
 * 草稿文档。
 *
 * ## 五条规则
 *
 * 1. **草稿是算出来的，签署是另一件事。** 本模块只写 `kind='acceptance_report'`
 *    文档的一个新修订；签署（RP-V07）会拿这份修订的 `{rev, sha256}` 去核对自己的
 *    输入。所以这里**不能**顺手把文档标成 approved，也不能替验收人下结论。
 *
 * 2. **结论的证据只能是绑在这个 SHA 上的验证记录。** 人工附件能说明「有人看过」，
 *    但它不是独立验证，也从不翻转任何一条标准——否则「上传一张截图 = 通过验收」
 *    就成了绕过测试的通道。人工附件单列一节，由验收人自己判断权重。
 *
 * 3. **没有证据就是「未验证」，不是「通过」。** 缺断言、断言 missing、断言列表里
 *    根本没有这条标准，三种情形都是 `unverified`，只是理由不同。把「没人验过」
 *    写成「通过」是这类工具最伤人的 bug。
 *
 * 4. **同一份输入只产生一个修订。** 幂等键由输入哈希派生（`acceptance-draft:<feature>
 *    :<candidate>:<evidenceHash>`），所以重复调用命中回执而不是又追加一版；候选变了
 *    就换哈希，另起一版，旧的那版原样留在历史里——「候选变化将保留历史草稿」。
 *
 * 5. **标准从批准的需求修订里取。** 读者看到的永远是 `approved_rev`，不是某人正在
 *    编辑的草稿；标准里引用的 `{documentId, rev}` 一起写进正文，报告才能被复现。
 *
 * 本模块不做的事：
 *  - 不判定功能能不能通过验收（那是 RP-V07 签署人的事）。
 *  - 不跑测试、不重算验证结论（那是 RP-V02 受信运行器与 RP-V04 登记口的事）。
 *  - 不改源文档、不改工单状态。
 */

import { createHash } from "node:crypto";

import type { Pool, PoolClient } from "pg";

import { apiError } from "../http/errors.ts";
import {
  requireProjectRole,
  type ProjectGuardDeps,
  type ProjectPermission,
} from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { canonicalJson } from "../db/command-receipt.ts";
import { requireApprovedRevision } from "../documents/review.ts";
import { createDocument, saveRevision, hashDocument } from "../documents/revision.ts";
import type { RevisionDetail } from "../documents/revision.ts";
import { assertUuid } from "../features/mutations.ts";

/* ------------------------------------------------------------------ */
/* vocabulary                                                          */
/* ------------------------------------------------------------------ */

/**
 * 写一份验收报告草稿是「写文档」，不是「签验收」。
 *
 * 所以权限取 `document.write`（作者及以上），而不是 `acceptance.sign`——后者
 * 只属于能签字的人。让签字人自己生成草稿、自己签，等于让同一个人准备证据又
 * 裁定证据。
 */
export const ACCEPTANCE_DRAFT_PERMISSION: ProjectPermission = "document.write";

export const ACCEPTANCE_DRAFT_SCHEMA = 1;

/** 每功能每 kind 只有一份文档（022 的 `documents_logical_key`），草稿逐版追加。 */
export const ACCEPTANCE_REPORT_KIND = "acceptance_report" as const;

export const ACCEPTANCE_DRAFT_TITLE = "验收报告";

export const CRITERION_OUTCOMES = ["verified", "failed", "unverified"] as const;
export type CriterionOutcome = (typeof CRITERION_OUTCOMES)[number];

export const CRITERION_OUTCOME_LABELS: Record<CriterionOutcome, string> = {
  verified: "已验证",
  failed: "未通过",
  unverified: "未验证",
};

/** 一条标准为什么落到这个结论。给人看的，也是页面上的「依据」列。 */
export const CRITERION_REASONS = [
  "assertion-passed",
  "assertion-failed",
  "assertion-missing",
  "assertion-uncovered",
  "no-assertion",
  "no-verification",
  "not-required",
] as const;
export type CriterionReason = (typeof CRITERION_REASONS)[number];

export const CRITERION_REASON_TEXT: Record<CriterionReason, string> = {
  "assertion-passed": "该候选的验证断言通过",
  "assertion-failed": "该候选的验证断言未通过",
  "assertion-missing": "必选断言没有出现在这次验证里",
  "assertion-uncovered": "验证配置覆盖了这条标准，但这次没有执行到",
  "no-assertion": "这次验证没有为这条标准产出断言",
  "no-verification": "该候选还没有任何独立验证记录",
  "not-required": "非必选标准，这次没有证据",
};

/** 生成草稿时可能拒绝的几种情形，给接口层翻译成人话用。 */
export const DRAFT_REFUSALS = [
  "invalid-candidate",
  "candidate-not-bound",
  "no-delivery-candidate",
  "requirement-missing",
  "plan-missing",
  "too-many-criteria",
  "report-too-large",
] as const;
export type DraftRefusal = (typeof DRAFT_REFUSALS)[number];

export const MAX_MANUAL_EVIDENCE = 100;
export const MAX_DRAFT_BODY_BYTES = 200_000;

const SHA_PATTERN = /^[0-9a-f]{40}$/;

/* ------------------------------------------------------------------ */
/* public shapes                                                       */
/* ------------------------------------------------------------------ */

export interface CriterionEvidence {
  /** 断言 id（已归一化，全大写、空格换成连字符）。 */
  readonly assertionId: string;
  readonly outcome: "passed" | "failed" | "missing";
  readonly detail: string | null;
}

export interface CriterionResult {
  readonly stableId: string;
  readonly description: string;
  readonly required: boolean;
  readonly ordinal: number;
  readonly outcome: CriterionOutcome;
  readonly reason: CriterionReason;
  readonly evidence: readonly CriterionEvidence[];
}

export interface DraftDocumentRef {
  readonly documentId: string;
  /** 这份草稿写成的修订号。签署时要拿它作为 `revision`。 */
  readonly rev: number;
  readonly sha256: string;
  readonly previousRev: number | null;
  readonly created: boolean;
}

export interface AcceptanceVerificationRef {
  readonly validationId: string;
  readonly status: string;
  readonly testRunId: string;
  readonly recordedAt: string;
  readonly profileRev: number;
  readonly logArtifactId: string | null;
  readonly logSha256: string | null;
}

export interface ManualEvidenceRef {
  readonly artifactId: string;
  readonly workOrderId: string;
  readonly kind: string;
  readonly filename: string;
  readonly sha256: string;
  readonly byteSize: number;
  readonly uploadedBy: string;
  readonly readyAt: string | null;
}

export interface DraftSummary {
  readonly total: number;
  readonly verified: number;
  readonly failed: number;
  readonly unverified: number;
  readonly required: number;
  readonly requiredVerified: number;
  readonly requiredUnverified: number;
  readonly allRequiredVerified: boolean;
}

export interface AcceptanceDraft {
  readonly schema: number;
  readonly featureId: string;
  readonly featureKey: string;
  readonly featureTitle: string;
  /** 这份草稿说的是哪个交付候选。 */
  readonly candidateSha: string;
  /** 功能当前「已通过审核」的交付 SHA；未集成时为 null。 */
  readonly deliverySha: string | null;
  readonly requirement: { readonly documentId: string; readonly rev: number; readonly sha256: string };
  readonly plan: { readonly documentId: string; readonly rev: number; readonly sha256: string };
  readonly document: DraftDocumentRef;
  readonly criteria: readonly CriterionResult[];
  readonly verification: AcceptanceVerificationRef | null;
  readonly failedAssertions: readonly string[];
  readonly uncovered: readonly string[];
  readonly openIssues: readonly string[];
  readonly manualEvidence: readonly ManualEvidenceRef[];
  readonly summary: DraftSummary;
  /** 输入证据的指纹：同一指纹 = 同一份草稿。 */
  readonly evidenceHash: string;
  /** 写完之后的文档修订哈希（= 签署时看到的 `sha256`）。 */
  readonly draftHash: string;
  /** true 表示这次没有追加新修订，返回的是内容相同的既有那一版。 */
  readonly reused: boolean;
  /** 实际用的幂等键，便于调用方重放同一次生成。 */
  readonly commandKey: string;
  readonly generatedAt: string;
}

export interface AcceptanceDraftInput {
  /** 省略时取功能已审核的交付 SHA。 */
  readonly candidate?: string | null;
  /** 幂等键；省略时按输入指纹派生。 */
  readonly commandKey?: string | null;
}

export interface AcceptanceDraftDeps extends ProjectGuardDeps {
  now?: () => Date;
  newId?: () => string;
}

/* ------------------------------------------------------------------ */
/* pure helpers                                                        */
/* ------------------------------------------------------------------ */

/**
 * 断言 id 与标准 id 的归一化。
 *
 * 两边都按「全大写、空格与下划线换成连字符」比较：`AC-001-01` 与 `ac 001 01`
 * 是同一条。规则与 RP-V02 的 `normaliseAssertionId` 保持一致，否则同一个
 * 断言在两张表里会有两种写法，「匹配上了没有」就取决于谁写得更规整。
 */
export function normaliseCriterionKey(value: string): string {
  return value.trim().toUpperCase().replace(/[\s_]+/g, "-");
}

export interface JudgeInput {
  readonly stableId: string;
  readonly required: boolean;
  readonly assertions: ReadonlyMap<string, CriterionEvidence>;
  readonly uncovered: ReadonlySet<string>;
  readonly hasVerification: boolean;
}

/**
 * 一条标准的结论。
 *
 * 判定顺序是有意义的：**先看断言有没有出现，再看它过没过**。反过来写的话，
 * 一条「断言 missing」的标准会因为「没有 failed 断言」被算成通过。
 */
export function judgeCriterion(input: JudgeInput): {
  outcome: CriterionOutcome;
  reason: CriterionReason;
  evidence: readonly CriterionEvidence[];
} {
  const key = normaliseCriterionKey(input.stableId);
  const assertion = input.assertions.get(key);

  if (assertion !== undefined) {
    if (assertion.outcome === "passed") {
      return { outcome: "verified", reason: "assertion-passed", evidence: [assertion] };
    }
    if (assertion.outcome === "failed") {
      return { outcome: "failed", reason: "assertion-failed", evidence: [assertion] };
    }
    return { outcome: "unverified", reason: "assertion-missing", evidence: [assertion] };
  }

  if (input.uncovered.has(key)) {
    return { outcome: "unverified", reason: "assertion-uncovered", evidence: [] };
  }

  if (!input.hasVerification) {
    return { outcome: "unverified", reason: "no-verification", evidence: [] };
  }

  // 有验证记录但没有这条标准的断言：必选标准是「缺证据」，非必选标准是
  // 「本来就没要求」。两者都不到通过，但页面上要说清楚差在哪。
  return {
    outcome: "unverified",
    reason: input.required ? "no-assertion" : "not-required",
    evidence: [],
  };
}

export function summarise(criteria: readonly CriterionResult[]): DraftSummary {
  const required = criteria.filter((c) => c.required);
  const requiredVerified = required.filter((c) => c.outcome === "verified").length;
  return {
    total: criteria.length,
    verified: criteria.filter((c) => c.outcome === "verified").length,
    failed: criteria.filter((c) => c.outcome === "failed").length,
    unverified: criteria.filter((c) => c.outcome === "unverified").length,
    required: required.length,
    requiredVerified,
    requiredUnverified: required.length - requiredVerified,
    // 没有必选标准的功能：走「不可判定」，由签署人看全部标准的状况。
    allRequiredVerified: required.length === 0 ? false : requiredVerified === required.length,
  };
}

/** 表格单元格里的 `|` 会把表格折断，换行同理。 */
function cell(value: string): string {
  return value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

export function renderDraftBody(input: {
  featureKey: string;
  featureTitle: string;
  candidateSha: string;
  requirement: { documentId: string; rev: number; sha256: string };
  plan: { documentId: string; rev: number; sha256: string };
  criteria: readonly CriterionResult[];
  summary: DraftSummary;
  verification: AcceptanceVerificationRef | null;
  failedAssertions: readonly string[];
  uncovered: readonly string[];
  openIssues: readonly string[];
  manualEvidence: readonly ManualEvidenceRef[];
}): string {
  const lines: string[] = [];
  lines.push("## 验收草稿");
  lines.push("");
  lines.push(`- 功能：${input.featureKey} ${cell(input.featureTitle)}`);
  lines.push(`- 交付候选：\`${input.candidateSha}\``);
  lines.push(
    `- 需求依据：\`${input.requirement.documentId}\` 修订 ${input.requirement.rev}（sha256 \`${input.requirement.sha256}\`）`,
  );
  lines.push(
    `- 方案依据：\`${input.plan.documentId}\` 修订 ${input.plan.rev}（sha256 \`${input.plan.sha256}\`）`,
  );
  if (input.verification === null) {
    lines.push("- 独立验证：**没有绑定该候选的验证记录**");
  } else {
    lines.push(
      `- 独立验证：${input.verification.status}（记录 \`${input.verification.validationId}\`，${input.verification.recordedAt}，规则第 ${input.verification.profileRev} 版）`,
    );
  }
  lines.push(
    `- 逐条结论：共 ${input.summary.total} 条，已验证 ${input.summary.verified}，未通过 ${input.summary.failed}，未验证 ${input.summary.unverified}`,
  );
  lines.push("");

  lines.push("## 逐条标准");
  lines.push("");
  if (input.criteria.length === 0) {
    lines.push("批准的需求修订里没有任何验收标准。");
  } else {
    lines.push("| 标准 | 要求 | 结果 | 依据 |");
    lines.push("| --- | --- | --- | --- |");
    for (const criterion of input.criteria) {
      const basis =
        criterion.evidence.length > 0
          ? criterion.evidence.map((item) => `断言 ${item.assertionId} ${item.outcome}`).join("；")
          : CRITERION_REASON_TEXT[criterion.reason];
      lines.push(
        `| ${cell(criterion.stableId)} | ${cell(criterion.description)} | ${
          CRITERION_OUTCOME_LABELS[criterion.outcome]
        } | ${cell(basis)} |`,
      );
    }
  }
  lines.push("");

  const failed = input.criteria.filter((c) => c.outcome === "failed");
  lines.push("## 未通过");
  lines.push("");
  if (failed.length === 0 && input.failedAssertions.length === 0) {
    lines.push("没有未通过的标准。");
  } else {
    for (const criterion of failed) {
      lines.push(`- ${criterion.stableId}：${cell(criterion.description)}`);
    }
    if (failed.length === 0) {
      lines.push(
        `- 有未通过的断言没有对应到任何标准：${input.failedAssertions.map((id) => cell(id)).join("、")}`,
      );
    }
  }
  lines.push("");

  const unverified = input.criteria.filter((c) => c.outcome === "unverified");
  lines.push("## 未验证");
  lines.push("");
  if (unverified.length === 0) {
    lines.push("每条标准都拿到了证据。");
  } else {
    for (const criterion of unverified) {
      lines.push(`- ${criterion.stableId}（${CRITERION_REASON_TEXT[criterion.reason]}）：${cell(criterion.description)}`);
    }
  }
  lines.push("");

  lines.push("## 未关闭缺陷");
  lines.push("");
  if (input.openIssues.length === 0) {
    lines.push("结单记录里没有未关闭的问题。");
  } else {
    for (const issue of input.openIssues) lines.push(`- ${cell(issue)}`);
  }
  lines.push("");

  lines.push("## 人工附件");
  lines.push("");
  if (input.manualEvidence.length === 0) {
    lines.push("没有人工附件。");
  } else {
    lines.push("人工附件由人上传，**不是独立验证**，不能代替测试结论；是否采纳由验收人判断。");
    lines.push("");
    for (const item of input.manualEvidence) {
      lines.push(
        `- ${cell(item.filename)}（${item.kind}，${item.byteSize} 字节，上传者 ${cell(item.uploadedBy)}，sha256 \`${item.sha256}\`，\`${item.artifactId}\`）`,
      );
    }
  }
  lines.push("");

  lines.push("## 说明");
  lines.push("");
  lines.push(
    "本文件由系统按「批准的需求标准 + 绑定该候选的验证记录」生成，是草稿而不是结论。签署时以本文档的修订号与 sha256 为准。",
  );
  lines.push("");
  return lines.join("\n");
}

/**
 * 输入指纹。
 *
 * 刻意**不含**生成时刻与生成人：同一批证据重算一次还是同一份草稿，
 * 否则每点一次「重新生成」都会多出一版一模一样的报告，历史里全是噪声。
 */
export function evidenceFingerprint(input: {
  featureId: string;
  candidateSha: string;
  requirement: { documentId: string; rev: number; sha256: string };
  plan: { documentId: string; rev: number; sha256: string };
  verification: AcceptanceVerificationRef | null;
  criteria: readonly CriterionResult[];
  failedAssertions: readonly string[];
  uncovered: readonly string[];
  openIssues: readonly string[];
  manualEvidence: readonly ManualEvidenceRef[];
}): string {
  const material = {
    schema: ACCEPTANCE_DRAFT_SCHEMA,
    featureId: input.featureId,
    candidateSha: input.candidateSha,
    requirement: input.requirement,
    plan: input.plan,
    verification: input.verification,
    criteria: input.criteria.map((criterion) => ({
      stableId: criterion.stableId,
      required: criterion.required,
      outcome: criterion.outcome,
      reason: criterion.reason,
      evidence: criterion.evidence,
    })),
    failedAssertions: [...input.failedAssertions],
    uncovered: [...input.uncovered],
    openIssues: [...input.openIssues],
    // 附件按 id 排序：列表顺序取决于 `ready_at`，同一秒上传的两份文件
    // 谁在前是数据库的心情，不该让指纹跟着抖。
    manual: [...input.manualEvidence]
      .map((item) => ({ artifactId: item.artifactId, sha256: item.sha256, kind: item.kind }))
      .sort((left, right) => (left.artifactId < right.artifactId ? -1 : left.artifactId > right.artifactId ? 1 : 0)),
  };
  return createHash("sha256").update(canonicalJson(material), "utf8").digest("hex");
}

/* ------------------------------------------------------------------ */
/* reads                                                               */
/* ------------------------------------------------------------------ */

interface FeatureRow {
  id: string;
  feature_key: string;
  title: string;
}

interface CriterionRow {
  stable_id: string;
  ordinal: number;
  description: string;
  required: boolean;
}

interface DeliveryRow {
  candidate_sha: string | null;
}

interface BoundCandidateRow {
  candidate_sha: string;
}

interface ValidationRow {
  id: string;
  status: string;
  test_run_id: string;
  recorded_at: Date;
  profile_rev: number;
  log_artifact_id: string | null;
  log_sha256: string | null;
  uncovered: unknown;
}

interface AssertionRow {
  assertion_id: string;
  outcome: string;
  detail: string | null;
}

interface ManualRow {
  id: string;
  work_order_id: string;
  kind: string;
  filename: string;
  sha256: string;
  byte_size: string | number;
  uploaded_by: string;
  ready_at: Date | null;
}

interface IssueRow {
  open_issues: unknown;
}

/** 快照事务：功能、文档、标准、证据必须来自同一时刻。 */
async function withSnapshot<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

function toTextArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim() !== "") out.push(item.trim());
  }
  return out;
}

function formatCount(raw: string | number): number {
  return typeof raw === "number" ? raw : Number.parseInt(raw, 10) || 0;
}

/**
 * 候选必须能在这个功能上找到出处。
 *
 * 判据：（a）等于功能已审核的交付 SHA，或（b）是本功能某张单已提交审核的结单
 * 候选。两条都不是就拒——一份「给某个 sha 生成的验收草稿」如果那个 sha 从来
 * 没在这个功能里出现过，它引用的证据必然来自别处。
 */
async function assertCandidateBound(
  client: PoolClient,
  projectId: string,
  featureId: string,
  candidate: string,
  deliverySha: string | null,
): Promise<void> {
  if (deliverySha !== null && deliverySha.toLowerCase() === candidate) return;

  const bound = await client.query<BoundCandidateRow>(
    `SELECT c.candidate_sha
       FROM closure_reports c
       JOIN work_orders w ON w.project_id = c.project_id AND w.id = c.work_order_id
      WHERE c.project_id = $1 AND w.feature_id = $2::uuid
        AND c.state = 'review' AND c.candidate_sha IS NOT NULL
        AND c.candidate_sha = $3
      LIMIT 1`,
    [projectId, featureId, candidate],
  );
  if (bound.rowCount === 0) {
    throw apiError.validation(
      `候选 ${candidate} 不属于这个功能：既不是已审核的交付提交，也没有任何工单以它为结单候选`,
      { field: "candidate", candidateSha: candidate, featureId },
    );
  }
}

/* ------------------------------------------------------------------ */
/* the command                                                         */
/* ------------------------------------------------------------------ */

/**
 * 生成（或复用）功能的验收草稿。
 *
 * 读在一个只读快照里，写在文档模块自己的事务里；两者之间没有锁，因为
 * `saveRevision` 的 compare-and-set 已经保证「读到的上一版」与「追加的下一版」
 * 之间不会有人插队（插了队会得到 STALE_VERSION，重跑一次即可）。
 */
export async function draftAcceptance(
  deps: AcceptanceDraftDeps,
  principal: Principal,
  projectId: string,
  featureId: string,
  input: AcceptanceDraftInput = {},
): Promise<AcceptanceDraft> {
  await requireProjectRole(deps, principal, projectId, ACCEPTANCE_DRAFT_PERMISSION);

  const project = assertUuid(projectId, "projectId");
  const feature = assertUuid(featureId, "featureId");

  const requested =
    input.candidate === undefined || input.candidate === null || input.candidate === ""
      ? null
      : input.candidate.trim().toLowerCase();
  if (requested !== null && !SHA_PATTERN.test(requested)) {
    throw apiError.validation("candidate 必须是 40 位十六进制提交号", { field: "candidate" });
  }

  const collected = await withSnapshot(deps.pool, async (client) => {
    const anchor = await client.query<FeatureRow>(
      `SELECT id, feature_key, title FROM features WHERE project_id = $1 AND id = $2::uuid`,
      [project, feature],
    );
    const featureRow = anchor.rows[0];
    if (featureRow === undefined) throw apiError.notFound("功能不存在或无权访问");

    const delivery = await client.query<DeliveryRow>(
      `SELECT d.candidate_sha
         FROM delivery_reviews d
         JOIN work_orders w ON w.project_id = d.project_id AND w.id = d.work_order_id
        WHERE d.project_id = $1 AND w.feature_id = $2::uuid
          AND d.decision = 'pass' AND d.candidate_sha IS NOT NULL
        ORDER BY d.decided_at DESC, d.order_version DESC, d.id DESC
        LIMIT 1`,
      [project, feature],
    );
    const deliverySha = delivery.rows[0]?.candidate_sha ?? null;

    // 没有显式候选时，退回到「最近一次提交审核的结单候选」：那是这个功能
    // 实际走到的最远处，比拿一个空 SHA 生成空报告有用。
    let candidate = requested;
    if (candidate === null) {
      if (deliverySha !== null) {
        candidate = deliverySha;
      } else {
        const pending = await client.query<BoundCandidateRow>(
          `SELECT c.candidate_sha
             FROM closure_reports c
             JOIN work_orders w ON w.project_id = c.project_id AND w.id = c.work_order_id
            WHERE c.project_id = $1 AND w.feature_id = $2::uuid
              AND c.state = 'review' AND c.candidate_sha IS NOT NULL
            ORDER BY c.recorded_at DESC, c.id DESC
            LIMIT 1`,
          [project, feature],
        );
        const found = pending.rows[0];
        if (found === undefined) {
          throw new Error("no-delivery-candidate");
        }
        candidate = found.candidate_sha;
      }
    }

    return { featureRow, deliverySha, candidate };
  }).catch((error: unknown) => {
    // `no-delivery-candidate` 是**这个功能还没有任何交付候选**，不是缺陷；
    // 用 422 告诉调用方「先有交付再来要验收草稿」。
    if (error instanceof Error && error.message === "no-delivery-candidate") {
      throw apiError.validation(
        "这个功能还没有可验收的交付候选：既没有已审核的结单，也没有通过审核的集成",
        { field: "candidate", featureId: feature },
      );
    }
    throw error;
  });

  const { featureRow, deliverySha, candidate } = collected;

  // 批准的需求与方案：草稿必须能指认自己依据的是哪两版。
  const requirementRef = await approveRef(deps, principal, project, feature, "requirement");
  const planRef = await approveRef(deps, principal, project, feature, "plan");

  const evidence = await withSnapshot(deps.pool, async (client) => {
    await assertCandidateBound(client, project, feature, candidate, deliverySha);

    const criteriaRows = await client.query<CriterionRow>(
      `SELECT stable_id, ordinal, description, required
         FROM acceptance_criteria
        WHERE document_id = $1::uuid AND rev = $2
        ORDER BY ordinal ASC`,
      [requirementRef.documentId, requirementRef.rev],
    );

    const validation = await client.query<ValidationRow>(
      `SELECT id, status, test_run_id, recorded_at, profile_rev,
              log_artifact_id, log_sha256, uncovered
         FROM run_validation_runs
        WHERE project_id = $1 AND candidate_sha = $2
        ORDER BY recorded_at DESC
        LIMIT 1`,
      [project, candidate],
    );
    const validationRow = validation.rows[0] ?? null;

    const assertions = new Map<string, CriterionEvidence>();
    if (validationRow !== null) {
      const assertionRows = await client.query<AssertionRow>(
        `SELECT assertion_id, outcome, detail
           FROM run_validation_assertions
          WHERE validation_id = $1
          ORDER BY position ASC, assertion_id ASC`,
        [validationRow.id],
      );
      for (const row of assertionRows.rows) {
        const key = normaliseCriterionKey(row.assertion_id);
        // 同 id 取第一条：RP-V02 的判定也是「第一次出现算数」，这里跟着它，
        // 免得同一批数据在两个页面上出现两种结论。
        if (assertions.has(key)) continue;
        const outcome =
          row.outcome === "passed" || row.outcome === "failed" || row.outcome === "missing"
            ? row.outcome
            : "missing";
        assertions.set(key, { assertionId: key, outcome, detail: row.detail });
      }
    }

    const failedAssertions =
      validationRow === null
        ? []
        : (
            await client.query<{ assertion_id: string }>(
              `SELECT assertion_id
                 FROM run_validation_assertions
                WHERE validation_id = $1 AND outcome <> 'passed'
                ORDER BY assertion_id ASC`,
              [validationRow.id],
            )
          ).rows.map((row) => row.assertion_id);

    const manual = await client.query<ManualRow>(
      `SELECT a.id, a.work_order_id, a.kind, a.filename, a.sha256,
              a.byte_size, a.uploaded_by, a.ready_at
         FROM artifacts a
         JOIN work_orders w ON w.project_id = a.project_id AND w.id = a.work_order_id
        WHERE a.project_id = $1 AND w.feature_id = $2::uuid
          AND a.run_id IS NULL AND a.state = 'ready'
        ORDER BY a.ready_at DESC NULLS LAST, a.id
        LIMIT $3`,
      [project, feature, MAX_MANUAL_EVIDENCE],
    );

    const issues = await client.query<IssueRow>(
      `SELECT c.open_issues
         FROM closure_reports c
         JOIN work_orders w ON w.project_id = c.project_id AND w.id = c.work_order_id
        WHERE c.project_id = $1 AND w.feature_id = $2::uuid AND c.state = 'review'
        ORDER BY c.recorded_at DESC`,
      [project, feature],
    );

    const uncovered = new Set<string>();
    if (validationRow !== null) {
      for (const id of toTextArray(validationRow.uncovered)) {
        uncovered.add(normaliseCriterionKey(id));
      }
    }

    const criteria: CriterionResult[] = criteriaRows.rows.map((row) => {
      const judged = judgeCriterion({
        stableId: row.stable_id,
        required: row.required,
        assertions,
        uncovered,
        hasVerification: validationRow !== null,
      });
      return {
        stableId: row.stable_id,
        description: row.description,
        required: row.required,
        ordinal: row.ordinal,
        outcome: judged.outcome,
        reason: judged.reason,
        evidence: judged.evidence,
      };
    });

    const openIssues: string[] = [];
    for (const row of issues.rows) {
      for (const issue of toTextArray(row.open_issues)) {
        if (!openIssues.includes(issue)) openIssues.push(issue);
      }
    }

    const verification: AcceptanceVerificationRef | null =
      validationRow === null
        ? null
        : {
            validationId: validationRow.id,
            status: validationRow.status,
            testRunId: validationRow.test_run_id,
            recordedAt: validationRow.recorded_at.toISOString(),
            profileRev: validationRow.profile_rev,
            logArtifactId: validationRow.log_artifact_id,
            logSha256: validationRow.log_sha256,
          };

    const manualEvidence: ManualEvidenceRef[] = manual.rows.map((row) => ({
      artifactId: row.id,
      workOrderId: row.work_order_id,
      kind: row.kind,
      filename: row.filename,
      sha256: row.sha256,
      byteSize: formatCount(row.byte_size),
      uploadedBy: row.uploaded_by,
      readyAt: row.ready_at === null ? null : row.ready_at.toISOString(),
    }));

    return {
      criteria,
      verification,
      failedAssertions,
      uncovered: [...uncovered],
      openIssues,
      manualEvidence,
    };
  });

  const summary = summarise(evidence.criteria);
  const evidenceHash = evidenceFingerprint({
    featureId: feature,
    candidateSha: candidate,
    requirement: { documentId: requirementRef.documentId, rev: requirementRef.rev, sha256: requirementRef.sha256 },
    plan: { documentId: planRef.documentId, rev: planRef.rev, sha256: planRef.sha256 },
    verification: evidence.verification,
    criteria: evidence.criteria,
    failedAssertions: evidence.failedAssertions,
    uncovered: evidence.uncovered,
    openIssues: evidence.openIssues,
    manualEvidence: evidence.manualEvidence,
  });

  const body = renderDraftBody({
    featureKey: featureRow.feature_key,
    featureTitle: featureRow.title,
    candidateSha: candidate,
    requirement: { documentId: requirementRef.documentId, rev: requirementRef.rev, sha256: requirementRef.sha256 },
    plan: { documentId: planRef.documentId, rev: planRef.rev, sha256: planRef.sha256 },
    criteria: evidence.criteria,
    summary,
    verification: evidence.verification,
    failedAssertions: evidence.failedAssertions,
    uncovered: evidence.uncovered,
    openIssues: evidence.openIssues,
    manualEvidence: evidence.manualEvidence,
  });

  if (Buffer.byteLength(body, "utf8") > MAX_DRAFT_BODY_BYTES) {
    throw apiError.validation(
      `验收正文超过 ${MAX_DRAFT_BODY_BYTES} 字节；标准或证据太多，应先拆分功能`,
      { field: "body", maxBytes: MAX_DRAFT_BODY_BYTES },
    );
  }

  const structured: Record<string, unknown> = {
    // `criteria` 这个键会被 024 的触发器索引成「本修订适用的标准」，
    // 保留它意味着验收报告这一版自己也说得出「我当时按哪几条标准写的」。
    criteria: evidence.criteria.map((criterion) => ({
      stableId: criterion.stableId,
      description: criterion.description,
      required: criterion.required,
    })),
    acceptanceDraft: {
      schema: ACCEPTANCE_DRAFT_SCHEMA,
      candidateSha: candidate,
      deliverySha,
      requirement: { documentId: requirementRef.documentId, rev: requirementRef.rev, sha256: requirementRef.sha256 },
      plan: { documentId: planRef.documentId, rev: planRef.rev, sha256: planRef.sha256 },
      evidenceHash,
      summary,
      verification: evidence.verification,
      // 签署时会拿这一份和数据库里实时的 ready 人工附件比对，判断「证据在签
      // 之前有没有变」。这里曾经漏掉这个字段，于是草稿侧永远是空数组，只要有
      // 一件人工附件，签署就必然报 `409 evidence-changed` —— 验收主链路直接
      // 不可用。
      manualEvidence: evidence.manualEvidence.map((item) => ({
        artifactId: item.artifactId,
        workOrderId: item.workOrderId,
        kind: item.kind,
        filename: item.filename,
        sha256: item.sha256,
        byteSize: item.byteSize,
        uploadedBy: item.uploadedBy,
        readyAt: item.readyAt,
      })),
      results: evidence.criteria.map((criterion) => ({
        stableId: criterion.stableId,
        outcome: criterion.outcome,
        reason: criterion.reason,
      })),
    },
  };

  const commandKey =
    input.commandKey === undefined || input.commandKey === null || input.commandKey.trim() === ""
      ? `acceptance-draft:${feature}:${candidate}:${evidenceHash}`
      : input.commandKey;

  const now = (deps.now ?? (() => new Date()))();
  const written = await writeDraft(deps, principal, project, feature, body, structured, commandKey);

  return {
    schema: ACCEPTANCE_DRAFT_SCHEMA,
    featureId: feature,
    featureKey: featureRow.feature_key,
    featureTitle: featureRow.title,
    candidateSha: candidate,
    deliverySha,
    requirement: { documentId: requirementRef.documentId, rev: requirementRef.rev, sha256: requirementRef.sha256 },
    plan: { documentId: planRef.documentId, rev: planRef.rev, sha256: planRef.sha256 },
    document: written.document,
    criteria: evidence.criteria,
    verification: evidence.verification,
    failedAssertions: evidence.failedAssertions,
    uncovered: evidence.uncovered,
    openIssues: evidence.openIssues,
    manualEvidence: evidence.manualEvidence,
    summary,
    evidenceHash,
    draftHash: written.document.sha256,
    commandKey,
    reused: written.reused,
    generatedAt: now.toISOString(),
  };
}

/**
 * 写进「这个功能唯一那份验收报告文档」。
 *
 * 先读后写，中间没有锁：`saveRevision` 的 compare-and-set 会把并发的另一方挡在
 * STALE_VERSION 上，重跑一次就落到新版之上——比在这里自己编排一把重试锁简单，
 * 也不会出现「锁住了功能却挡住了别的文档写入」这种副作用。
 */
async function writeDraft(
  deps: AcceptanceDraftDeps,
  principal: Principal,
  projectId: string,
  featureId: string,
  body: string,
  structured: Record<string, unknown>,
  commandKey: string,
): Promise<{ document: DraftDocumentRef; reused: boolean }> {
  const documentDeps = {
    pool: deps.pool,
    services: deps.services,
    integrations: deps.integrations,
    now: deps.now,
    newId: deps.newId,
  };

  const existing = await findReportDocument(deps.pool, projectId, featureId);
  if (existing === null) {
    try {
      const fresh = await createDocument(documentDeps, principal, projectId, {
        scope: "feature",
        kind: ACCEPTANCE_REPORT_KIND,
        featureId,
        title: ACCEPTANCE_DRAFT_TITLE,
        body,
        structured,
        commandKey,
      });
      return {
        document: {
          documentId: fresh.id,
          rev: fresh.currentRev,
          sha256: hashDocument(body, structured),
          previousRev: null,
          created: true,
        },
        reused: false,
      };
    } catch (error) {
      // 并发插入时另一路先占到了逻辑键：退回去读它，按追加处理。
      const raced = await findReportDocument(deps.pool, projectId, featureId);
      if (raced === null) throw error;
      const appended = await appendRevision(deps, principal, projectId, raced, body, structured, commandKey);
      return { document: appended, reused: appended.rev === raced.currentRev };
    }
  }

  const appended = await appendRevision(deps, principal, projectId, existing, body, structured, commandKey);
  return { document: appended, reused: appended.rev === existing.currentRev };
}

/**
 * 追加一版草稿；内容与当前版相同时不再写。
 *
 * 判断「相同」用 `sha256`：`saveRevision` 已经把 `(body, structured)` 规范化后
 * 取过哈希，同输入同行。这样「再点一次生成」不会让文档历史里多出一条无差别
 * 的修订——报告历史里每一版都该对应一次证据变化。
 */
async function appendRevision(
  deps: AcceptanceDraftDeps,
  principal: Principal,
  projectId: string,
  document: { id: string; currentRev: number; approvedRev: number | null },
  body: string,
  structured: Record<string, unknown>,
  commandKey: string,
): Promise<DraftDocumentRef> {
  const sha = hashDocument(body, structured);
  // 内容与当前版相同时不写：历史里每一版都该对应一次证据变化，
  // 否则连点两次「生成」就会多出一版一模一样的报告。
  const current = await readRevision(deps.pool, document.id, document.currentRev);
  if (current !== null && current.sha256 === sha) {
    return {
      documentId: current.documentId,
      rev: current.rev,
      sha256: current.sha256,
      previousRev: document.currentRev,
      created: false,
    };
  }

  const written = await saveRevision(
    { pool: deps.pool, services: deps.services, integrations: deps.integrations, now: deps.now, newId: deps.newId },
    principal,
    projectId,
    document.id,
    { expectedVersion: document.currentRev, body, structured, commandKey },
  );
  return {
    documentId: written.documentId,
    rev: written.rev,
    sha256: written.sha256,
    previousRev: document.currentRev,
    created: false,
  };
}

interface ReportDocumentRow {
  id: string;
  current_rev: number;
  approved_rev: number | null;
}

async function findReportDocument(
  reader: Pick<Pool, "query">,
  projectId: string,
  featureId: string,
): Promise<{ id: string; currentRev: number; approvedRev: number | null } | null> {
  const result = await reader.query<ReportDocumentRow>(
    `SELECT id, current_rev, approved_rev
       FROM documents
      WHERE project_id = $1 AND feature_id = $2::uuid AND kind = $3
      LIMIT 1`,
    [projectId, featureId, ACCEPTANCE_REPORT_KIND],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  return { id: row.id, currentRev: row.current_rev, approvedRev: row.approved_rev };
}

async function readRevision(
  reader: Pick<Pool, "query">,
  documentId: string,
  rev: number,
): Promise<RevisionDetail | null> {
  const result = await reader.query<{
    document_id: string;
    rev: number;
    sha256: string;
    byte_size: number;
    review_status: string;
    author: string;
    created_at: Date;
    body: string;
    structured: Record<string, unknown>;
  }>(
    `SELECT document_id, rev, sha256, byte_size, review_status, author, created_at, body, structured
       FROM document_revisions
      WHERE document_id = $1::uuid AND rev = $2`,
    [documentId, rev],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    documentId: row.document_id,
    rev: row.rev,
    sha256: row.sha256,
    byteSize: row.byte_size,
    reviewStatus: row.review_status as RevisionDetail["reviewStatus"],
    author: row.author,
    createdAt: row.created_at.toISOString(),
    body: row.body,
    structured: row.structured,
  };
}

/**
 * 功能的批准需求 / 方案修订。
 *
 * `requireApprovedRevision` 负责「必须真的批过」这一条；这里的错误信息只是
 * 把「哪份文档缺了」说清楚，让调用方知道先去补哪一步。
 */
async function approveRef(
  deps: AcceptanceDraftDeps,
  principal: Principal,
  projectId: string,
  featureId: string,
  kind: "requirement" | "plan",
): Promise<{ documentId: string; rev: number; sha256: string }> {
  const label = kind === "requirement" ? "需求" : "实施方案";
  const found = await deps.pool.query<{ id: string }>(
    `SELECT id FROM documents WHERE project_id = $1 AND feature_id = $2::uuid AND kind = $3 LIMIT 1`,
    [projectId, featureId, kind],
  );
  const row = found.rows[0];
  if (row === undefined) {
    throw apiError.dependencyNotReady(`这个功能还没有${label}文档，无法生成验收草稿`);
  }
  const client = await deps.pool.connect();
  try {
    void principal;
    const revision = await requireApprovedRevision(client, projectId, row.id, { kind });
    return { documentId: revision.documentId, rev: revision.rev, sha256: revision.sha256 };
  } finally {
    client.release();
  }
}

/** 给页面的一句话：这份草稿能不能拿去签。 */
export function describeDraft(draft: AcceptanceDraft): string {
  const { summary } = draft;
  if (draft.verification === null) {
    return "该候选还没有绑定任何独立验证，整份草稿都是未验证状态。";
  }
  if (summary.failed > 0) {
    return `有 ${summary.failed} 条标准未通过，按现状不能签署通过。`;
  }
  if (summary.requiredUnverified > 0) {
    return `有 ${summary.requiredUnverified} 条必选标准缺证据，需要补跑验证或由验收人记录偏差。`;
  }
  return "必选标准都拿到了证据，可以提交验收人签署。";
}
