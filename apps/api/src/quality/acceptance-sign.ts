import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";

import { apiError, ApiError } from "../http/errors.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { hashRequest, withReceipt } from "../db/command-receipt.ts";
import { withTransaction } from "../db/pool.ts";
import { requireProjectRole } from "../auth/project-guard.ts";
import type { ProjectGuardDeps, ProjectPermission } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import {
  ACCEPTANCE_REPORT_KIND,
  ACCEPTANCE_DRAFT_SCHEMA,
  CRITERION_OUTCOMES,
  CRITERION_REASONS,
  normaliseCriterionKey,
} from "./acceptance-draft.ts";
import type { CriterionResult, DraftSummary } from "./acceptance-draft.ts";
import type { SignatureFact, SignatureLookup } from "./review-order.ts";

/**
 * RP-V07 · 验收报告的签署与锁定。
 *
 * ## 这个模块负责什么
 *
 * RP-V06 交出一份草稿：这个候选、这些标准、这些证据、逐条结果。它**不能**替任何人
 * 说「可以交付」。本模块收下那句话，并把它钉死在那份草稿上：谁、在什么时候、看着
 * 哪一版报告、为哪个候选、基于哪个证据指纹签的字。
 *
 * ## 五条规矩
 *
 * 1. **签名的人必须是人。** `acceptance.sign` 在 `HUMAN_ONLY_PERMISSIONS` 里，
 *    服务身份连门都进不来。验收是责任的转移，服务没有责任可转移。
 *
 * 2. **签的是「我看到的这一页」，不是「这个功能」。** 输入里的 `revision` 与
 *    `evidenceHash` 是签署对象本身：报告重生成过、证据换了，都会让它们对不上，
 *    对不上就是 409，而不是「反正结论差不多」地签下去。
 *
 * 3. **服务端重查，不信客户端。** 浏览器说「全部通过」不算数：这里从库里重读
 *    该候选的验证记录、批准的需求与方案修订、以及人工证据清单，任何一项与报告
 *    当时的输入不同，都拒绝签署。**签名不能为一个已经过期的证据链背书。**
 *
 * 4. **有条件通过的条件来自标准本身，不来自签名人。** 只有被标为非必选
 *    （`required = false`）的标准才允许记偏差；让调用方传一个「本次允许偏差」的
 *    开关等于让签名人给自己发许可。
 *
 * 5. **撤销是另一条证据。** `acceptance_signature_revocations` 只追加，撤销不
 *    改写原签署。于是「当时确实签过」与「现在不再有效」两句话都能被查到。
 *
 * ## 与相邻工单的边界
 *
 * - RP-V06 生成报告草稿。这里只读它，不改。
 * - RP-V03 的验收门通过 `SignatureLookup` 只看这里写下的行；本模块导出
 *   `createSignatureLookup` 供装配注入。**签名不直接推工单状态**：验收工单仍然
 *   走 RP-V03 的审核动作，那样「谁批的工单」与「谁签的验收」才不会混成一个按钮。
 * - RP-R06/RP-D09 读报告与实现证据；它们看的是文档修订，与本表互不影响。
 */

/* ------------------------------------------------------------------ */
/* 词表                                                               */
/* ------------------------------------------------------------------ */

/** 谁能签：项目验收权，且只能是人。 */
export const ACCEPTANCE_SIGN_PERMISSION: ProjectPermission = "acceptance.sign";

/** 谁能读签署：功能只读即可（验收结论本来就要给全项目看）。 */
export const ACCEPTANCE_READ_PERMISSION: ProjectPermission = "feature.read";

export const ACCEPTANCE_SIGN_SCHEMA = 1;

export const SIGN_DECISIONS = ["pass", "conditional", "reject"] as const;
export type SignDecision = (typeof SIGN_DECISIONS)[number];

export const SIGN_DECISION_LABELS: Record<SignDecision, string> = {
  pass: "通过",
  conditional: "有条件通过",
  reject: "退回",
};

/**
 * 拒绝签署的理由码。
 *
 * 与别的模块一样：码给人看的是同一条，写进 `details.refusal` 的是它。中文句子放
 * 在 `message` 里，因为那是人真正读的那一句。
 */
export const SIGN_REFUSALS = [
  "report-missing",
  "report-superseded",
  "report-unreadable",
  "candidate-mismatch",
  "candidate-not-current",
  "evidence-changed",
  "evidence-hash-mismatch",
  "criteria-changed",
  "validation-changed",
  "criteria-not-clean",
  "deviation-required",
  "deviation-unknown",
  "deviation-not-allowed",
  "deviation-reason-missing",
  "reject-needs-reason",
  "already-signed",
] as const;
export type SignRefusal = (typeof SIGN_REFUSALS)[number];

export const MAX_DEVIATIONS = 50;
export const MAX_DEVIATION_REASON = 500;
export const MAX_SIGN_NOTE = 2000;

/** 签名指纹的版本；改判定逻辑时要动它。 */
const SIGN_FINGERPRINT_VERSION = 1;

/* ------------------------------------------------------------------ */
/* 类型                                                               */
/* ------------------------------------------------------------------ */

/** 一条偏差：哪条标准、为什么可以接受。 */
export interface DeviationClaim {
  readonly stableId: string;
  readonly reason: string;
}

export interface AcceptanceSignInput {
  /** 签名人看到的那一版报告（`documents.kind = acceptance_report` 的 rev）。 */
  readonly revision: number;
  readonly candidateSha: string;
  /** 该版报告的 `evidenceHash`，服务器会重算比对。 */
  readonly evidenceHash: string;
  readonly decision: SignDecision;
  /** `conditional` 时必填：每条都要点名一条标准并说明理由。 */
  readonly deviations?: readonly DeviationClaim[];
  /** `reject` 时必填；其它决定下是备注。 */
  readonly note?: string | null;
  readonly commandKey?: string | null;
}

export interface AcceptanceSignature {
  readonly signatureId: string;
  readonly schema: number;
  readonly projectId: string;
  readonly featureId: string;
  readonly workOrderId: string | null;
  readonly documentId: string;
  readonly reportRevision: number;
  readonly reportSha256: string;
  readonly candidateSha: string;
  readonly evidenceHash: string;
  readonly decision: SignDecision;
  readonly allowsDeviation: boolean;
  readonly criteriaTotal: number;
  readonly criteriaVerified: number;
  readonly criteriaFailed: number;
  readonly criteriaUnverified: number;
  readonly requiredTotal: number;
  readonly requiredUnverified: number;
  readonly deviations: readonly DeviationClaim[];
  readonly blockers: readonly string[];
  readonly note: string | null;
  readonly signedBy: string;
  readonly signedAt: string;
  readonly revoked: boolean;
  readonly revokedBy: string | null;
  readonly revokedAt: string | null;
  readonly revokeReason: string | null;
  readonly contentHash: string;
}

export interface SignAcceptanceResult {
  readonly signature: AcceptanceSignature;
  /** true 表示这次是幂等重放，没有新增一行。 */
  readonly replayed: boolean;
  /** 签署后该功能是否已经「可以交付」：pass / conditional 且未被撤销。 */
  readonly delivered: boolean;
}

export interface RevokeAcceptanceInput {
  readonly reason: string;
  readonly commandKey?: string | null;
}

export interface SignaturePage {
  readonly signatures: readonly AcceptanceSignature[];
  readonly live: AcceptanceSignature | null;
}

export interface AcceptanceSignDeps extends ProjectGuardDeps {
  now?: () => Date;
  newId?: () => string;
}

/* ------------------------------------------------------------------ */
/* 纯函数：判定                                                       */
/* ------------------------------------------------------------------ */

function clamp(raw: string, limit: number): string {
  return raw.length <= limit ? raw : `${raw.slice(0, limit - 1)}…`;
}

function toCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * 偏差是否被允许。
 *
 * 策略是**标准自己的必选标记**：可选标准可以有条件通过，必选标准不行。这不是从
 * 调用方传进来的开关——那种开关等于让签名人给自己发许可。
 */
export function judgeDeviation(
  claim: DeviationClaim,
  criteria: readonly CriterionResult[],
): { ok: true } | { ok: false; refusal: SignRefusal; detail: string } {
  const key = normaliseCriterionKey(claim.stableId);
  const criterion = criteria.find((item) => normaliseCriterionKey(item.stableId) === key);
  if (criterion === undefined) {
    return {
      ok: false,
      refusal: "deviation-unknown",
      detail: `这条报告里没有标准 ${claim.stableId}`,
    };
  }
  if (criterion.required) {
    return {
      ok: false,
      refusal: "deviation-not-allowed",
      detail: `标准 ${criterion.stableId} 是必选标准，缺证据不能记偏差`,
    };
  }
  if (claim.reason.trim() === "") {
    return {
      ok: false,
      refusal: "deviation-reason-missing",
      detail: `标准 ${criterion.stableId} 的偏差必须写理由`,
    };
  }
  return { ok: true };
}

/**
 * 把报告里的逐条结果压成这次签署要落下的数字。
 *
 * 与 `AcceptanceDraft.summary` 同形，但**从库里刚读到的标准与结果重算**：报告里的
 * 汇总只能用来解释「当时为什么这么判定」，不能作为签署依据。
 */
export function tally(criteria: readonly CriterionResult[]): DraftSummary {
  let verified = 0;
  let failed = 0;
  let unverified = 0;
  let required = 0;
  let requiredUnverified = 0;
  let requiredVerified = 0;
  for (const criterion of criteria) {
    if (criterion.required) required += 1;
    if (criterion.outcome === "verified") {
      verified += 1;
      if (criterion.required) requiredVerified += 1;
    } else if (criterion.outcome === "failed") {
      failed += 1;
      if (criterion.required) requiredUnverified += 1;
    } else {
      unverified += 1;
      if (criterion.required) requiredUnverified += 1;
    }
  }
  return {
    total: criteria.length,
    verified,
    failed,
    unverified,
    required,
    requiredVerified,
    requiredUnverified,
    allRequiredVerified: requiredVerified === required,
  };
}

/** 一句话说明这次签署的结论。给人看，不参与判定。 */
export function describeSignature(signature: AcceptanceSignature): string {
  const head = `${SIGN_DECISION_LABELS[signature.decision]} · 候选 ${signature.candidateSha.slice(0, 12)} · 报告第 ${signature.reportRevision} 版`;
  if (signature.revoked) {
    return `${head}（已于 ${signature.revokedAt ?? "?"} 被 ${signature.revokedBy ?? "?"} 撤销：${signature.revokeReason ?? "无理由"}）`;
  }
  return head;
}

/* ------------------------------------------------------------------ */
/* 读报告草稿                                                         */
/* ------------------------------------------------------------------ */

interface ReportDocumentRow {
  id: string;
  current_rev: number;
  approved_rev: number | null;
}

interface RevisionRow {
  document_id: string;
  rev: number;
  sha256: string;
  structured: Record<string, unknown>;
}

interface StoredDraft {
  schema: number;
  candidateSha: string;
  evidenceHash: string;
  criteria: CriterionResult[];
  requirement: { documentId: string; rev: number; sha256: string };
  plan: { documentId: string; rev: number; sha256: string };
  verification: { validationId: string; testRunId: string; status: string } | null;
  manualEvidence: { artifactId: string }[];
  summary: DraftSummary;
}

/**
 * 报告里记的判定理由。
 *
 * 认不出来就退到 `no-verification`：宁可把一条标准当成「没证据」，也不要凭一个拼错
 * 的理由字符串把它算成通过。
 */
function asReason(value: unknown): CriterionResult["reason"] {
  if (typeof value === "string" && (CRITERION_REASONS as readonly string[]).includes(value)) {
    return value as CriterionResult["reason"];
  }
  return "no-verification";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * 从报告自己的那一版标准里还原逐条判定。
 *
 * 草稿把逐条结果存在 `results`（只有 id、结论、理由），把副本存在写进正文那一版的
 * `criteria`（会被 024 的触发器索引）。签署时需要的是「报告当时按哪几条标准、判成
 * 什么」，所以以 `results` 为准，缺了再退到 `criteria` 的记录（那种记录没有结论，
 * 按「未验证」算，不会凭空变成通过）。
 */
function asResults(structured: Record<string, unknown>, draft: Record<string, unknown>): CriterionResult[] {
  const raw = structured.criteria;
  const descriptions = new Map<string, { description: string; required: boolean; ordinal: number }>();
  if (Array.isArray(raw)) {
    let ordinal = 0;
    for (const item of raw) {
      const record = asRecord(item);
      if (record === null) continue;
      const stableId = typeof record.stableId === "string" ? record.stableId : null;
      if (stableId === null) continue;
      descriptions.set(normaliseCriterionKey(stableId), {
        description: typeof record.description === "string" ? record.description : "",
        required: record.required === true,
        ordinal: toCount(record.ordinal) || ordinal,
      });
      ordinal += 1;
    }
  }

  const out: CriterionResult[] = [];
  let ordinal = 0;
  const results = Array.isArray(draft.results) ? draft.results : [];
  for (const item of results) {
    const record = asRecord(item);
    if (record === null) continue;
    const stableId = typeof record.stableId === "string" ? record.stableId : null;
    const outcome = typeof record.outcome === "string" ? record.outcome : null;
    if (stableId === null || outcome === null) continue;
    if (!(CRITERION_OUTCOMES as readonly string[]).includes(outcome)) continue;
    const known = descriptions.get(normaliseCriterionKey(stableId));
    out.push({
      stableId,
      description: known?.description ?? "",
      required: known?.required ?? true,
      ordinal: known?.ordinal ?? ordinal,
      outcome: outcome as CriterionResult["outcome"],
      reason: asReason(record.reason),
      evidence: [],
    });
    ordinal += 1;
  }
  return out;
}

function readStoredDraft(structured: Record<string, unknown>): StoredDraft {
  const draft = asRecord(structured.acceptanceDraft);
  if (draft === null) {
    throw new ApiError("CONFLICT", "这一版报告里没有可签署的草稿内容，请重新生成验收草稿", {
      refusal: "report-unreadable" satisfies SignRefusal,
    });
  }
  const candidateSha = typeof draft.candidateSha === "string" ? draft.candidateSha : null;
  const evidenceHash = typeof draft.evidenceHash === "string" ? draft.evidenceHash : null;
  const requirement = asRecord(draft.requirement);
  const plan = asRecord(draft.plan);
  if (
    candidateSha === null ||
    evidenceHash === null ||
    requirement === null ||
    plan === null ||
    typeof requirement.documentId !== "string" ||
    typeof requirement.sha256 !== "string" ||
    typeof plan.documentId !== "string" ||
    typeof plan.sha256 !== "string"
  ) {
    throw new ApiError("CONFLICT", "这一版报告缺少候选或依据版本，无法签署", {
      refusal: "report-unreadable" satisfies SignRefusal,
    });
  }
  const verificationRaw = asRecord(draft.verification);
  const manual = Array.isArray(draft.manualEvidence) ? draft.manualEvidence : [];
  return {
    schema: toCount(draft.schema),
    candidateSha,
    evidenceHash,
    criteria: asResults(structured, draft),
    requirement: {
      documentId: requirement.documentId,
      rev: toCount(requirement.rev),
      sha256: requirement.sha256,
    },
    plan: { documentId: plan.documentId, rev: toCount(plan.rev), sha256: plan.sha256 },
    verification:
      verificationRaw === null
        ? null
        : {
            validationId: typeof verificationRaw.validationId === "string" ? verificationRaw.validationId : "",
            testRunId: typeof verificationRaw.testRunId === "string" ? verificationRaw.testRunId : "",
            status: typeof verificationRaw.status === "string" ? verificationRaw.status : "",
          },
    manualEvidence: manual
      .map((item) => asRecord(item))
      .filter((item): item is Record<string, unknown> => item !== null)
      .map((item) => ({ artifactId: typeof item.artifactId === "string" ? item.artifactId : "" }))
      .filter((item) => item.artifactId !== ""),
    summary: {
      total: toCount(asRecord(draft.summary)?.total),
      verified: toCount(asRecord(draft.summary)?.verified),
      failed: toCount(asRecord(draft.summary)?.failed),
      unverified: toCount(asRecord(draft.summary)?.unverified),
      required: toCount(asRecord(draft.summary)?.required),
      requiredVerified: toCount(asRecord(draft.summary)?.requiredVerified),
      requiredUnverified: toCount(asRecord(draft.summary)?.requiredUnverified),
      allRequiredVerified: asRecord(draft.summary)?.allRequiredVerified === true,
    },
  };
}

/* ------------------------------------------------------------------ */
/* 重查证据（不信客户端）                                             */
/* ------------------------------------------------------------------ */

interface LiveEvidence {
  validationId: string | null;
  validationStatus: string | null;
  requirementRev: number | null;
  requirementSha: string | null;
  planRev: number | null;
  planSha: string | null;
  criteria: { stableId: string; required: boolean; description: string }[];
  manualIds: string[];
  /** 这个功能下所有工单的类型，用来判断「能不能唯一地挂到一张验收单上」。 */
  workOrderTypes: string[];
}

/**
 * 重读这份报告此刻应该依据的东西。
 *
 * 只读、只读该报告的候选：报告说「候选是 X」，这里就问 X 的验证记录与批准修订。
 * 任何一处变了，签名人看到的证据链就已经不是现在这一条了。
 */
async function readLiveEvidence(
  client: PoolClient,
  projectId: string,
  featureId: string,
  candidateSha: string,
  draft: StoredDraft,
): Promise<LiveEvidence> {
  const validation = await client.query<{ id: string; status: string }>(
    `SELECT id, status
       FROM run_validation_runs
      WHERE project_id = $1 AND candidate_sha = $2
      ORDER BY recorded_at DESC, id DESC
      LIMIT 1`,
    [projectId, candidateSha],
  );

  const approved = await client.query<{ document_id: string; kind: string; rev: number; sha256: string }>(
    `SELECT d.id AS document_id, d.kind, r.rev, r.sha256
       FROM documents d
       JOIN document_revisions r ON r.document_id = d.id AND r.rev = d.approved_rev
      WHERE d.project_id = $1 AND d.feature_id = $2::uuid AND d.kind IN ('requirement', 'plan')`,
    [projectId, featureId],
  );
  const requirementRow = approved.rows.find((row) => row.kind === "requirement");
  const planRow = approved.rows.find((row) => row.kind === "plan");

  const criteria = await client.query<{ stable_id: string; required: boolean; description: string }>(
    `SELECT stable_id, required, description
       FROM acceptance_criteria
      WHERE document_id = $1::uuid AND rev = $2
      ORDER BY ordinal ASC`,
    [draft.requirement.documentId, draft.requirement.rev],
  );

  const manual = await client.query<{ id: string }>(
    `SELECT a.id
       FROM artifacts a
       JOIN work_orders w ON w.project_id = a.project_id AND w.id = a.work_order_id
      WHERE a.project_id = $1 AND w.feature_id = $2::uuid
        AND a.run_id IS NULL AND a.state = 'ready'
      ORDER BY a.id ASC`,
    [projectId, featureId],
  );

  const orders = await client.query<{ type: string }>(
    `SELECT type FROM work_orders WHERE project_id = $1 AND feature_id = $2::uuid`,
    [projectId, featureId],
  );

  return {
    workOrderTypes: orders.rows.map((row) => row.type),
    validationId: validation.rows[0]?.id ?? null,
    validationStatus: validation.rows[0]?.status ?? null,
    requirementRev: requirementRow?.rev ?? null,
    requirementSha: requirementRow?.sha256 ?? null,
    planRev: planRow?.rev ?? null,
    planSha: planRow?.sha256 ?? null,
    criteria: criteria.rows.map((row) => ({
      stableId: row.stable_id,
      required: row.required,
      description: row.description,
    })),
    manualIds: manual.rows.map((row) => row.id).sort(),
  };
}

/**
 * 把「报告当时看到的」与「现在库里的」逐项比。
 *
 * 比不出来就签不了：这说明从生成草稿到按下按钮之间，证据动了。**这不是保守**——
 * 一份被事后改过的证据链签出来的验收，等于没有验收。
 */
function diffEvidence(draft: StoredDraft, live: LiveEvidence): string[] {
  const changes: string[] = [];

  const draftValidation = draft.verification?.validationId ?? null;
  if (draftValidation !== live.validationId) {
    changes.push(
      draftValidation === null
        ? "报告生成之后这个候选才有了独立验证记录"
        : live.validationId === null
          ? "报告引用的验证记录已经不在了"
          : "这个候选的验证记录换成了另一条",
    );
  }

  if (draft.requirement.rev !== live.requirementRev || draft.requirement.sha256 !== live.requirementSha) {
    changes.push("需求文档的批准修订变了");
  }
  if (draft.plan.rev !== live.planRev || draft.plan.sha256 !== live.planSha) {
    changes.push("实施方案的批准修订变了");
  }

  if (draft.criteria.length !== live.criteria.length) {
    changes.push("验收标准的条数变了");
  } else {
    const byId = new Map(draft.criteria.map((item) => [normaliseCriterionKey(item.stableId), item]));
    for (const criterion of live.criteria) {
      const mine = byId.get(normaliseCriterionKey(criterion.stableId));
      if (mine === undefined) {
        changes.push(`新增了标准 ${criterion.stableId}`);
        continue;
      }
      if (mine.required !== criterion.required) {
        changes.push(`标准 ${criterion.stableId} 的必选标记变了`);
      }
      if (mine.description !== criterion.description) {
        changes.push(`标准 ${criterion.stableId} 的措辞变了`);
      }
    }
  }

  const draftManual = draft.manualEvidence.map((item) => item.artifactId).sort();
  if (draftManual.length !== live.manualIds.length || draftManual.some((id, i) => id !== live.manualIds[i])) {
    changes.push("人工证据清单变了");
  }

  return changes;
}

/* ------------------------------------------------------------------ */
/* 写路径                                                             */
/* ------------------------------------------------------------------ */

interface SignatureRow {
  id: string;
  project_id: string;
  feature_id: string;
  work_order_id: string | null;
  document_id: string;
  report_revision: number;
  report_sha256: string;
  candidate_sha: string;
  evidence_hash: string;
  decision: string;
  allows_deviation: boolean;
  criteria_total: number;
  criteria_verified: number;
  criteria_failed: number;
  criteria_unverified: number;
  required_total: number;
  required_unverified: number;
  deviations: unknown;
  blockers: unknown;
  note: string | null;
  signed_by: string;
  signed_at: Date;
  content_hash: string;
  revoked_at: Date | null;
  revoked_by: string | null;
  revoke_reason: string | null;
}

const SIGNATURE_COLUMNS = `s.id, s.project_id, s.feature_id, s.work_order_id, s.document_id,
  s.report_revision, s.report_sha256, s.candidate_sha, s.evidence_hash, s.decision,
  s.allows_deviation, s.criteria_total, s.criteria_verified, s.criteria_failed,
  s.criteria_unverified, s.required_total, s.required_unverified, s.deviations, s.blockers,
  s.note, s.signed_by, s.signed_at, s.content_hash,
  r.revoked_at, r.revoked_by, r.reason AS revoke_reason`;

const SIGNATURE_FROM = `acceptance_signatures s
  LEFT JOIN acceptance_signature_revocations r ON r.signature_id = s.id`;

function toSignature(row: SignatureRow): AcceptanceSignature {
  return {
    signatureId: row.id,
    schema: ACCEPTANCE_SIGN_SCHEMA,
    projectId: row.project_id,
    featureId: row.feature_id,
    workOrderId: row.work_order_id,
    documentId: row.document_id,
    reportRevision: row.report_revision,
    reportSha256: row.report_sha256,
    candidateSha: row.candidate_sha,
    evidenceHash: row.evidence_hash,
    decision: row.decision as SignDecision,
    allowsDeviation: row.allows_deviation,
    criteriaTotal: row.criteria_total,
    criteriaVerified: row.criteria_verified,
    criteriaFailed: row.criteria_failed,
    criteriaUnverified: row.criteria_unverified,
    requiredTotal: row.required_total,
    requiredUnverified: row.required_unverified,
    deviations: Array.isArray(row.deviations) ? (row.deviations as DeviationClaim[]) : [],
    blockers: Array.isArray(row.blockers) ? (row.blockers as string[]) : [],
    note: row.note,
    signedBy: row.signed_by,
    signedAt: row.signed_at.toISOString(),
    revoked: row.revoked_at !== null,
    revokedBy: row.revoked_by,
    revokedAt: row.revoked_at === null ? null : row.revoked_at.toISOString(),
    revokeReason: row.revoke_reason,
    contentHash: row.content_hash,
  };
}

/**
 * 签署一份验收报告。
 *
 * 顺序不是随意的：**先确认签名人的身份与权限**（不满足就没有「谁能签这一版」的
 * 问题可谈），再在事务里锁项目、重查证据、判决定、写行。判定失败都在事务里抛出，
 * 于是「拒绝签署」不会留下半条记录——而拒绝本身也不需要留痕，因为它是**没有发生
 * 的事**。
 */
export async function signAcceptance(
  deps: AcceptanceSignDeps,
  principal: Principal,
  projectId: string,
  featureId: string,
  input: AcceptanceSignInput,
): Promise<SignAcceptanceResult> {
  const project = assertUuid(projectId, "projectId");
  const feature = assertUuid(featureId, "featureId");

  // `acceptance.sign` 在 `HUMAN_ONLY_PERMISSIONS` 里，服务身份在守卫那层就被挡下：
  // 验收是责任的转移，服务没有责任可转移，所以这里不再重复判一次身份。
  await requireProjectRole(deps, principal, project, ACCEPTANCE_SIGN_PERMISSION);

  const revision = normaliseRevision(input.revision);
  const candidateSha = normaliseSha(input.candidateSha, "candidateSha");
  const evidenceHash = normaliseHash(input.evidenceHash, "evidenceHash");
  const decision = normaliseDecision(input.decision);
  const deviations = normaliseDeviations(input.deviations ?? []);
  const note = normaliseNote(input.note ?? null);

  const newId = deps.newId ?? (() => randomUUID());
  const commandKey = input.commandKey ?? null;

  return withTransaction(deps.pool, async (client) => {
    await client.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [project]);

    const anchor = await readAnchor(client, project, feature);
    if (anchor === null) throw apiError.notFound("功能不存在或无权访问");

    const document = await readReportDocument(client, project, feature);
    if (document === null) {
      throw new ApiError("CONFLICT", "这个功能还没有验收报告，先生成草稿再签署", {
        refusal: "report-missing" satisfies SignRefusal,
      });
    }
    if (document.current_rev !== revision) {
      throw new ApiError(
        "STALE_VERSION",
        `报告已经更新到第 ${document.current_rev} 版，你打开的是第 ${revision} 版；请重新查看后再签。`,
        {
          refusal: "report-superseded" satisfies SignRefusal,
          submittedRevision: revision,
          currentRevision: document.current_rev,
        },
      );
    }

    // 报告之后就有人又写了一版的话，即使内容一样也说明有人动过这份文件；
    // 而签名人看到的是「当前这一版」，所以签名时刻取最新那一版的写入时刻。
    const latest = await client.query<{ rev: number; created_at: Date; rev_author: string }>(
      `SELECT rev, created_at, author AS rev_author
         FROM document_revisions
        WHERE document_id = $1::uuid
        ORDER BY rev DESC
        LIMIT 1`,
      [document.id],
    );
    const latestRow = latest.rows[0];
    if (latestRow === undefined) {
      throw new ApiError("CONFLICT", "这份报告没有任何正文，请重新生成", {
        refusal: "report-missing" satisfies SignRefusal,
      });
    }

    const revisionRow = await readRevision(client, document.id, revision);
    if (revisionRow === null) {
      throw new ApiError("CONFLICT", "找不到这一版报告正文，请重新生成", {
        refusal: "report-missing" satisfies SignRefusal,
      });
    }
    const draft = readStoredDraft(revisionRow.structured);

    if (draft.candidateSha !== candidateSha) {
      throw new ApiError("CONFLICT", "这一版报告讲的是另一个候选，不能用它签这个候选", {
        refusal: "candidate-mismatch" satisfies SignRefusal,
        reportCandidate: draft.candidateSha,
        submittedCandidate: candidateSha,
      });
    }

    const bound = await candidateBound(client, project, feature, candidateSha, anchor.deliverySha);
    if (!bound) {
      throw new ApiError(
        "CONFLICT",
        "这个候选已经不是该功能当前的交付候选；请先让它通过审核或重新集成，然后重新生成报告。",
        { refusal: "candidate-not-current" satisfies SignRefusal, candidateSha },
      );
    }

    // 客户端给的证据指纹必须和这一版报告里记的一致：不一致说明它拿的不是这一页。
    if (draft.evidenceHash !== evidenceHash) {
      throw new ApiError("CONFLICT", "证据指纹与这一版报告不一致，请重新打开报告再签", {
        refusal: "evidence-hash-mismatch" satisfies SignRefusal,
        reportEvidenceHash: draft.evidenceHash,
        submittedEvidenceHash: evidenceHash,
      });
    }

    // 标准被换过（同一版报告却对不上现在的标准）与「证据变了」要分开说：
    // 前者是需求被改写，签名人该先看一眼新版需求，而不是去重跑测试。
    const live = await readLiveEvidence(client, project, feature, candidateSha, draft);
    const changes = diffEvidence(draft, live);
    if (changes.length > 0) {
      throw new ApiError("CONFLICT", `证据在报告生成之后变了：${changes.join("；")}。请重新生成报告后再签。`, {
        refusal: "evidence-changed" satisfies SignRefusal,
        changes,
      });
    }

    // 以报告当时的结论为准记账（签名人签的是那一页），但前提是那一页的标准与
    // 现在的标准逐条相同——`diffEvidence` 已经把不同拦下了，所以这里的统计与
    // 「用现在的标准重算」是同一个答案，只是不必再猜一遍。
    const summary = tally(draft.criteria);
    const blockers = judgeDecision(decision, summary, deviations, draft.criteria, note);

    // 内容指纹要在拿到 `document.id` 之后算：指纹里带上它，才区分得开
    // 「同一功能的同一份报告」与「另一份恰好同号的报告」。
    const contentHash = signContentHash({
      projectId: project,
      featureId: feature,
      documentId: document.id,
      revision,
      candidateSha,
      evidenceHash,
      decision,
      deviations,
      note,
    });

    const existing = await readLiveSignature(client, project, feature, candidateSha);
    if (existing !== null) {
      // 同一次签署的重放：内容指纹相同才算重放，否则就是「已经签过了」。
      if (existing.contentHash === contentHash) {
        return { signature: existing, replayed: true, delivered: isDelivered(existing) };
      }
      throw new ApiError("CONFLICT", "这个候选已经有一份有效的验收签署，不能重复签署", {
        refusal: "already-signed" satisfies SignRefusal,
        signatureId: existing.signatureId,
        decision: existing.decision,
        signedBy: existing.signedBy,
      });
    }

    // 签名时刻就是「报告这一版被写下的时刻」：它比服务器收到请求的时刻更能说明
    // 「签名人看到的是哪一版」，而且重放时会得到同一个值，不会因为早晚两次调用而变化。
    const signedAt = latestRow.created_at.toISOString();
    const signatureId = newId();
    const workOrderId = await readAcceptanceWorkOrder(client, project, feature, live.workOrderTypes);

    const write = async (): Promise<SignAcceptanceResult> => {
      const inserted = await client.query<SignatureRow>(
        `INSERT INTO acceptance_signatures (
           id, project_id, feature_id, work_order_id, document_id, report_revision, report_sha256,
           candidate_sha, evidence_hash, decision, allows_deviation, criteria_total, criteria_verified,
           criteria_failed, criteria_unverified, required_total, required_unverified, deviations,
           blockers, note, signed_by, signed_at, content_hash
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17,
           $18::jsonb, $19::jsonb, $20, $21, $22, $23
         )
         RETURNING id, project_id, feature_id, work_order_id, document_id, report_revision,
                   report_sha256, candidate_sha, evidence_hash, decision, allows_deviation,
                   criteria_total, criteria_verified, criteria_failed, criteria_unverified,
                   required_total, required_unverified, deviations, blockers, note, signed_by,
                   signed_at, content_hash,
                   NULL::timestamptz AS revoked_at, NULL::text AS revoked_by, NULL::text AS revoke_reason`,
        [
          signatureId,
          project,
          feature,
          workOrderId,
          document.id,
          revision,
          revisionRow.sha256,
          candidateSha,
          evidenceHash,
          decision,
          decision === "conditional",
          summary.total,
          summary.verified,
          summary.failed,
          summary.unverified,
          summary.required,
          summary.requiredUnverified,
          JSON.stringify(deviations),
          JSON.stringify(blockers),
          note,
          principal.id,
          signedAt,
          contentHash,
        ],
      );
      const row = inserted.rows[0];
      if (row === undefined) throw new Error("acceptance_signatures insert returned no row");
      const signature = toSignature(row);

      await appendProjectEvent(client, {
        projectId: project,
        type: "feature.acceptance_signed",
        resourceId: signatureId,
        version: revision,
        summary: {
          signatureId,
          featureId: feature,
          workOrderId,
          candidateSha,
          reportRevision: revision,
          decision,
          criteriaTotal: summary.total,
          requiredUnverified: summary.requiredUnverified,
          deviations: deviations.length,
          signedBy: principal.id,
        },
      });

      return { signature, replayed: false, delivered: isDelivered(signature) };
    };

    if (commandKey === null) return write();
    const outcome = await withReceipt(
      client,
      { projectId: project, principalId: principal.id, operation: "feature.acceptanceSign", resourceId: feature },
      commandKey,
      hashRequest({ schema: `acceptance-sign/${ACCEPTANCE_SIGN_SCHEMA}`, contentHash }),
      write,
    );
    return outcome.value;
  });
}

/* ------------------------------------------------------------------ */
/* 撤销与读取                                                         */
/* ------------------------------------------------------------------ */

/**
 * 撤销一份签署。
 *
 * 撤销不是修改：原来的行不动，另记一条撤销。理由是「当时确实签过」这句话在审计里
 * 与「现在不再有效」同等重要，而 UPDATE 会让前一句消失。
 */
export async function revokeAcceptanceSignature(
  deps: AcceptanceSignDeps,
  principal: Principal,
  projectId: string,
  signatureId: string,
  input: RevokeAcceptanceInput,
): Promise<AcceptanceSignature> {
  const project = assertUuid(projectId, "projectId");
  const target = assertUuid(signatureId, "signatureId");

  await requireProjectRole(deps, principal, project, ACCEPTANCE_SIGN_PERMISSION);

  const reason = input.reason.trim();
  if (reason === "") throw apiError.validation("撤销必须写理由", { field: "reason" });
  if (reason.length > MAX_SIGN_NOTE) {
    throw apiError.validation(`撤销理由不能超过 ${MAX_SIGN_NOTE} 字`, { field: "reason" });
  }

  const now = (deps.now ?? (() => new Date()))();
  const newId = deps.newId ?? (() => randomUUID());

  return withTransaction(deps.pool, async (client) => {
    await client.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [project]);
    const found = await client.query<SignatureRow>(
      `SELECT ${SIGNATURE_COLUMNS} FROM ${SIGNATURE_FROM}
        WHERE s.project_id = $1 AND s.id = $2::uuid
        FOR UPDATE OF s`,
      [project, target],
    );
    const row = found.rows[0];
    if (row === undefined) throw apiError.notFound("签署记录不存在或无权访问");
    const current = toSignature(row);
    if (current.revoked) return current;

    await client.query(
      `INSERT INTO acceptance_signature_revocations (id, project_id, signature_id, reason, revoked_by, revoked_at)
       VALUES ($1, $2, $3::uuid, $4, $5, $6)`,
      [newId(), project, target, reason, principal.id, now.toISOString()],
    );

    await appendProjectEvent(client, {
      projectId: project,
      type: "feature.acceptance_revoked",
      resourceId: target,
      version: current.reportRevision,
      summary: {
        signatureId: target,
        featureId: current.featureId,
        candidateSha: current.candidateSha,
        revokedBy: principal.id,
        reason: clamp(reason, 500),
      },
    });

    return { ...current, revoked: true, revokedBy: principal.id, revokedAt: now.toISOString(), revokeReason: reason };
  });
}

/** 一份签署（含撤销状态）。 */
export async function readAcceptanceSignature(
  deps: AcceptanceSignDeps,
  principal: Principal,
  projectId: string,
  signatureId: string,
): Promise<AcceptanceSignature> {
  const project = assertUuid(projectId, "projectId");
  const target = assertUuid(signatureId, "signatureId");
  await requireProjectRole(deps, principal, project, ACCEPTANCE_READ_PERMISSION);
  const found = await deps.pool.query<SignatureRow>(
    `SELECT ${SIGNATURE_COLUMNS} FROM ${SIGNATURE_FROM}
      WHERE s.project_id = $1 AND s.id = $2::uuid`,
    [project, target],
  );
  const row = found.rows[0];
  if (row === undefined) throw apiError.notFound("签署记录不存在或无权访问");
  return toSignature(row);
}

/**
 * 一个功能的全部签署（新到旧）+ 当前有效的那一份。
 *
 * `live` 与列表分开给，是因为页面要回答两个不同的问题：「现在算不算通过」和
 * 「历史上谁签过什么」。混成一个数组，前端就得自己挑，而挑错了没人看得出来。
 */
export async function listAcceptanceSignatures(
  deps: AcceptanceSignDeps,
  principal: Principal,
  projectId: string,
  featureId: string,
  options: { candidateSha?: string | null } = {},
): Promise<SignaturePage> {
  const project = assertUuid(projectId, "projectId");
  const feature = assertUuid(featureId, "featureId");
  await requireProjectRole(deps, principal, project, ACCEPTANCE_READ_PERMISSION);

  const candidate = options.candidateSha === undefined || options.candidateSha === null
    ? null
    : normaliseSha(options.candidateSha, "candidateSha");

  const found = await deps.pool.query<SignatureRow>(
    `SELECT ${SIGNATURE_COLUMNS} FROM ${SIGNATURE_FROM}
      WHERE s.project_id = $1 AND s.feature_id = $2::uuid
        ${candidate === null ? "" : "AND s.candidate_sha = $3"}
      ORDER BY s.signed_at DESC, s.id DESC`,
    candidate === null ? [project, feature] : [project, feature, candidate],
  );
  const signatures = found.rows.map(toSignature);
  const live = signatures.find((item) => !item.revoked && (candidate === null || item.candidateSha === candidate)) ?? null;
  return { signatures, live };
}

/**
 * RP-V03 验收门要的端口实现。
 *
 * `findSignature` 只认「未被撤销」的那一条，并且按候选精确匹配：一条为 SHA-A 签的
 * 验收，不能给 SHA-B 的工单当签字。找不到就返回 null，由调用方的门决定怎么阻塞。
 */
export function createSignatureLookup(deps: { pool: Pool }): SignatureLookup {
  return {
    async findSignature(input: {
      projectId: string;
      workOrderId: string;
      candidateSha: string | null;
    }): Promise<SignatureFact | null> {
      if (input.candidateSha === null) {
        // 没有候选就没有「为哪一个提交签字」可言。返回 null 而不是随便挑一条：
        // 挑错了等于给一份没有候选的验收背书。
        return null;
      }
      // 先把最近的一签读出来，再决定它对验收门意味着什么。不能直接在 SQL 里
      // 过滤掉退回：那样「签过、但签的是退回」会退化成一个查不到的 null，
      // 审核人只会看到「没有签署」，看不出其实是有人明确说了不许交付。
      const found = await deps.pool.query<SignatureRow>(
        `SELECT ${SIGNATURE_COLUMNS} FROM ${SIGNATURE_FROM}
          WHERE s.project_id = $1 AND s.candidate_sha = $2
            AND (s.work_order_id IS NULL OR s.work_order_id = $3::uuid)
          ORDER BY s.signed_at DESC, s.id DESC
          LIMIT 1`,
        [input.projectId, input.candidateSha, input.workOrderId],
      );
      const row = found.rows[0];
      if (row === undefined) return null;
      const signature = toSignature(row);
      return {
        signatureId: signature.signatureId,
        candidateSha: signature.candidateSha,
        revoked: signature.revoked,
        signedBy: signature.signedBy,
        signedAt: signature.signedAt,
        decision: signature.decision,
      };
    },
  };
}

/* ------------------------------------------------------------------ */
/* 内部：SQL                                                          */
/* ------------------------------------------------------------------ */

interface AnchorRow {
  feature_key: string;
  deliverySha: string | null;
}

async function readAnchor(
  client: PoolClient,
  projectId: string,
  featureId: string,
): Promise<AnchorRow | null> {
  const feature = await client.query<{ feature_key: string }>(
    `SELECT feature_key FROM features WHERE project_id = $1 AND id = $2::uuid`,
    [projectId, featureId],
  );
  const row = feature.rows[0];
  if (row === undefined) return null;

  const delivery = await client.query<{ candidate_sha: string | null }>(
    `SELECT d.candidate_sha
       FROM delivery_reviews d
       JOIN work_orders w ON w.project_id = d.project_id AND w.id = d.work_order_id
      WHERE d.project_id = $1 AND w.feature_id = $2::uuid
        AND d.decision = 'pass' AND d.candidate_sha IS NOT NULL
      ORDER BY d.decided_at DESC, d.order_version DESC, d.id DESC
      LIMIT 1`,
    [projectId, featureId],
  );
  return { feature_key: row.feature_key, deliverySha: delivery.rows[0]?.candidate_sha ?? null };
}

async function readReportDocument(
  client: PoolClient,
  projectId: string,
  featureId: string,
): Promise<ReportDocumentRow | null> {
  const found = await client.query<ReportDocumentRow>(
    `SELECT id, current_rev, approved_rev
       FROM documents
      WHERE project_id = $1 AND feature_id = $2::uuid AND kind = $3
      LIMIT 1`,
    [projectId, featureId, ACCEPTANCE_REPORT_KIND],
  );
  return found.rows[0] ?? null;
}

async function readRevision(
  client: PoolClient,
  documentId: string,
  rev: number,
): Promise<RevisionRow | null> {
  const found = await client.query<RevisionRow>(
    `SELECT document_id, rev, sha256, structured
       FROM document_revisions
      WHERE document_id = $1::uuid AND rev = $2`,
    [documentId, rev],
  );
  return found.rows[0] ?? null;
}

/**
 * 候选是否仍然是这个功能「说得出口」的交付。
 *
 * 两个来源：功能当前的交付 SHA，或本功能某张单**提交审核中**的结单候选。前者是
 * 已经通过的，后者是正在被验收的——后者正是 V07 存在的理由。
 */
async function candidateBound(
  client: PoolClient,
  projectId: string,
  featureId: string,
  candidateSha: string,
  deliverySha: string | null,
): Promise<boolean> {
  // 已经有交付候选时，只有它本人能签：别的 SHA 都是「旧的」。
  // 「待审核的结单」只在还没有交付候选时才算数——否则一次集成把交付推走以后，
  // 之前那份结单会把旧候选永远留在可签状态里。
  if (deliverySha !== null) return deliverySha === candidateSha;
  const pending = await client.query<{ id: string }>(
    `SELECT c.id
       FROM closure_reports c
       JOIN work_orders w ON w.project_id = c.project_id AND w.id = c.work_order_id
      WHERE c.project_id = $1 AND w.feature_id = $2::uuid
        AND c.state = 'review' AND c.candidate_sha = $3
      LIMIT 1`,
    [projectId, featureId, candidateSha],
  );
  return pending.rows.length > 0;
}

/**
 * 这份签署能挂到哪张工单上。
 *
 * 只在「这个功能只有一张验收单」时才填：有多张时分不清是哪一张，而随手取最新那张
 * 会让验收门拿着 A 单的签字去给 B 单结论。此时留空——验收门会退回按候选匹配，
 * 比默认到一张可能是错的单上安全。
 */
async function readAcceptanceWorkOrder(
  client: PoolClient,
  projectId: string,
  featureId: string,
  types: readonly string[],
): Promise<string | null> {
  if (!types.includes("acceptance")) return null;
  const found = await client.query<{ id: string }>(
    `SELECT id
       FROM work_orders
      WHERE project_id = $1 AND feature_id = $2::uuid AND type = 'acceptance'
      ORDER BY number DESC
      LIMIT 2`,
    [projectId, featureId],
  );
  return found.rows.length === 1 ? found.rows[0]!.id : null;
}

async function readLiveSignature(
  client: PoolClient,
  projectId: string,
  featureId: string,
  candidateSha: string,
): Promise<AcceptanceSignature | null> {
  const found = await client.query<SignatureRow>(
    // 只有「通过」或「有条件通过」才算这个候选已经被签过。把退回也算进来，
    // 会让一次退回把这个候选锁死：既不能直接通过，也不能再补签。
    `SELECT ${SIGNATURE_COLUMNS} FROM ${SIGNATURE_FROM}
      WHERE s.project_id = $1 AND s.feature_id = $2::uuid AND s.candidate_sha = $3
        AND r.id IS NULL AND s.decision IN ('pass', 'conditional')
      ORDER BY s.signed_at DESC, s.id DESC
      LIMIT 1`,
    [projectId, featureId, candidateSha],
  );
  const row = found.rows[0];
  return row === undefined ? null : toSignature(row);
}

/* ------------------------------------------------------------------ */
/* 内部：判定                                                         */
/* ------------------------------------------------------------------ */

/**
 * 决定能不能签，并给出阻塞项。
 *
 * 三条决定各自的硬条件：
 *
 * - `pass`：一条未通过、一条未验证都不许有。**「差不多」不是通过。**
 * - `conditional`：只能对**非必选**标准记偏差，且至少要有一条；必选标准缺证据只能
 *   退回。这条限制来自标准本身的 `required` 标记，不来自任何调用方开关。
 * - `reject`：必须写理由。退回而不说为什么，等于把问题丢回给下一个人重新猜。
 */
function judgeDecision(
  decision: SignDecision,
  summary: DraftSummary,
  deviations: readonly DeviationClaim[],
  criteria: readonly CriterionResult[],
  note: string | null,
): string[] {
  const blockers: string[] = [];

  if (decision === "reject") {
    if (note === null || note.trim() === "") {
      throw new ApiError("VALIDATION_FAILED", "退回必须写明理由：下一班人要知道该改什么", {
        refusal: "reject-needs-reason" satisfies SignRefusal,
        field: "note",
      });
    }
    return blockers;
  }

  if (decision === "pass") {
    if (summary.failed > 0 || summary.unverified > 0) {
      throw new ApiError(
        "VALIDATION_FAILED",
        `还有 ${summary.failed} 条标准未通过、${summary.unverified} 条缺证据，不能签署通过；有可选偏差请用「有条件通过」并逐条说明。`,
        {
          refusal: "criteria-not-clean" satisfies SignRefusal,
          failed: summary.failed,
          unverified: summary.unverified,
        },
      );
    }
    return blockers;
  }

  // conditional
  if (deviations.length === 0) {
    throw new ApiError("VALIDATION_FAILED", "有条件通过必须逐条列出偏差", {
      refusal: "deviation-required" satisfies SignRefusal,
      field: "deviations",
    });
  }
  if (summary.failed > 0) {
    throw new ApiError(
      "VALIDATION_FAILED",
      `有 ${summary.failed} 条标准未通过；偏差只能用于缺证据的可选标准，不能把不通过改成有条件通过。`,
      { refusal: "criteria-not-clean" satisfies SignRefusal, failed: summary.failed },
    );
  }
  // 逐条判定先跑：对「给必选标准记偏差」这种具体输入，`deviation-not-allowed`
  // 比统计口径的报错更能说明问题在哪一条上。
  for (const claim of deviations) {
    const judged = judgeDeviation(claim, criteria);
    if (!judged.ok) {
      throw new ApiError("VALIDATION_FAILED", judged.detail, {
        refusal: judged.refusal,
        field: "deviations",
        stableId: claim.stableId,
      });
    }
    blockers.push(`偏差：${claim.stableId} — ${clamp(claim.reason.trim(), 200)}`);
  }
  // 上面那段注释写的是「必选标准缺证据只能退回」，但此前只检查了 `failed`：
  // 一条必选标准都没验证过，只要对任意一条**可选**标准写个偏差就能签出
  // conditional，而 conditional 在 `isDelivered` 里等同于通过。这正是质量门
  // 最不该漏的那种漏法 —— 它看起来像「有条件地放行」，实际是「根本没测」。
  if (summary.requiredUnverified > 0) {
    throw new ApiError(
      "VALIDATION_FAILED",
      `有 ${summary.requiredUnverified} 条必选标准缺证据；必选标准不能用偏差放行，只能退回并补齐证据。`,
      {
        refusal: "criteria-not-clean" satisfies SignRefusal,
        requiredUnverified: summary.requiredUnverified,
      },
    );
  }
  // 每条缺证据的标准都要有自己的偏差。只覆盖了一部分，说明其余部分是被
  // 「至少有一条偏差」这条最低要求顺带放过去的。
  const scoped = new Set(deviations.map((claim) => normaliseCriterionKey(claim.stableId)));
  const uncovered = criteria
    .filter(
      (criterion) =>
        criterion.outcome !== "verified" && !scoped.has(normaliseCriterionKey(criterion.stableId)),
    )
    .map((criterion) => criterion.stableId);
  if (uncovered.length > 0) {
    throw new ApiError(
      "VALIDATION_FAILED",
      `还有 ${uncovered.length} 条缺证据的标准没有写偏差：${uncovered.join("、")}`,
      { refusal: "deviation-required" satisfies SignRefusal, uncovered },
    );
  }
  return blockers;
}

function isDelivered(signature: AcceptanceSignature): boolean {
  if (signature.revoked) return false;
  return signature.decision === "pass" || signature.decision === "conditional";
}

/* ------------------------------------------------------------------ */
/* 内部：输入规范化                                                   */
/* ------------------------------------------------------------------ */

const SHA_PATTERN = /^[0-9a-f]{40}$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;

function normaliseRevision(raw: number): number {
  if (!Number.isInteger(raw) || raw < 1) {
    throw apiError.validation("revision 必须是报告修订号（正整数）", { field: "revision" });
  }
  return raw;
}

function normaliseSha(raw: string, field: string): string {
  const value = raw.trim().toLowerCase();
  if (!SHA_PATTERN.test(value)) {
    throw apiError.validation(`${field} 必须是 40 位十六进制提交号`, { field });
  }
  return value;
}

function normaliseHash(raw: string, field: string): string {
  const value = raw.trim().toLowerCase();
  if (!HASH_PATTERN.test(value)) {
    throw apiError.validation(`${field} 必须是 64 位十六进制摘要`, { field });
  }
  return value;
}

function normaliseDecision(raw: string): SignDecision {
  if (!(SIGN_DECISIONS as readonly string[]).includes(raw)) {
    throw apiError.validation(
      `decision 只能是 ${SIGN_DECISIONS.join(" / ")}`,
      { field: "decision" },
    );
  }
  return raw as SignDecision;
}

function normaliseDeviations(raw: readonly DeviationClaim[]): DeviationClaim[] {
  if (raw.length > MAX_DEVIATIONS) {
    throw apiError.validation(`偏差最多 ${MAX_DEVIATIONS} 条`, { field: "deviations" });
  }
  const seen = new Set<string>();
  return raw.map((claim) => {
    const stableId = claim.stableId.trim();
    if (stableId === "") throw apiError.validation("偏差必须点名一条标准", { field: "deviations" });
    const key = normaliseCriterionKey(stableId);
    if (seen.has(key)) {
      throw apiError.validation(`标准 ${stableId} 的偏差写了两次`, { field: "deviations" });
    }
    seen.add(key);
    const reason = claim.reason.trim();
    if (reason.length > MAX_DEVIATION_REASON) {
      throw apiError.validation(`偏差理由不能超过 ${MAX_DEVIATION_REASON} 字`, { field: "deviations" });
    }
    return { stableId, reason };
  });
}

function normaliseNote(raw: string | null): string | null {
  if (raw === null) return null;
  const value = raw.trim();
  if (value === "") return null;
  if (value.length > MAX_SIGN_NOTE) {
    throw apiError.validation(`备注不能超过 ${MAX_SIGN_NOTE} 字`, { field: "note" });
  }
  return value;
}

function signContentHash(input: {
  projectId: string;
  featureId: string;
  documentId: string | null;
  revision: number;
  candidateSha: string;
  evidenceHash: string;
  decision: SignDecision;
  deviations: readonly DeviationClaim[];
  note: string | null;
}): string {
  // 不含时间与签名人：同一个人对同一份内容点两次，是同一次签署。
  return hashRequest({
    schema: `acceptance-sign-content/${SIGN_FINGERPRINT_VERSION}`,
    projectId: input.projectId,
    featureId: input.featureId,
    documentId: input.documentId,
    revision: input.revision,
    candidateSha: input.candidateSha,
    evidenceHash: input.evidenceHash,
    decision: input.decision,
    deviations: [...input.deviations]
      .map((claim) => [normaliseCriterionKey(claim.stableId), claim.reason])
      .sort((left, right) => (left[0]! < right[0]! ? -1 : left[0]! > right[0]! ? 1 : 0)),
    note: input.note,
  });
}

function assertUuid(raw: string, field: string): string {
  const value = raw.trim();
  if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(value)) {
    throw apiError.validation(`${field} 必须是 UUID`, { field });
  }
  return value.toLowerCase();
}
