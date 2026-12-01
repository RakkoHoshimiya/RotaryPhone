/**
 * 验收报告页：逐标准结果、交付 SHA、制品、历史修订，以及签署区的插槽。
 *
 * 这一页要回答的问题只有一个：**「我们可以交付了吗」**——但它必须能回答
 * 得更细。所以页面的形状是「一条标准一行，每行给结论、给依据、给证据」，
 * 而不是「一共 8 条，6 条通过」。
 *
 * 三条规则：
 *
 * 1. **报告绑在候选 SHA 上，不绑在功能上。** 同一份验收报告是「针对某个提交
 *   说的」。集成把交付推到下一个提交之后，上一份报告的结论依然成立——它是
 *    关于那个提交成立——但它**不再回答「现在能交付吗」**。所以历史修订单独
 *    列，并且明说它属于哪个 SHA；把它们混成一列，读者会把三个月前那句
 *    「全部通过」读成今天的结论。
 *
 * 2. **没有证据就不许显示「已验证」。** 三种「不是通过」互不相同：跑了但
 *    断言失败、跑都没跑到、压根没有验证记录。把它们压成一句「未验证」会
 *    让「配置漏了」和「代码有 bug」看起来一模一样，而它们的处置方式完全
 *    不同。
 *
 * 3. **不能下载的制品不渲染成链接。** 一个 `failed` 的制品点了会 404；
 *    留一个能点的链接，等于把服务端的拒绝伪装成前端的网络错误。
 */
import { useMemo, type ReactElement, type ReactNode } from "react";
import { useQuery, type QueryClient } from "@tanstack/react-query";

import { ApiRequestError, DEFAULT_BASE_PREFIX, isApiRequestError, toDisplayMessage, type FailureKind } from "../lib/http.ts";
import type { ShellRoute } from "../shell.tsx";

/* ================================================================== */
/* 词表                                                                */
/* ================================================================== */

/** 一条标准的三种结论。刻意只有三种，见文件头第二条。 */
export const CRITERION_OUTCOMES = ["verified", "failed", "unverified"] as const;
export type CriterionOutcome = (typeof CRITERION_OUTCOMES)[number];

export const CRITERION_OUTCOME_LABELS: Readonly<Record<CriterionOutcome, string>> = {
  verified: "已验证",
  failed: "未通过",
  unverified: "未验证",
};

/** 一条标准落到这个结论的原因。页面上是「依据」那一列。 */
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

export const CRITERION_REASON_TEXT: Readonly<Record<CriterionReason, string>> = {
  "assertion-passed": "该候选的验证断言通过",
  "assertion-failed": "该候选的验证断言未通过",
  "assertion-missing": "必选断言没有出现在这次验证里",
  "assertion-uncovered": "验证配置覆盖了这条标准，但这次没有执行到",
  "no-assertion": "这次验证没有为这条标准产出断言",
  "no-verification": "该候选还没有任何独立验证记录",
  "not-required": "非必选标准，这次没有证据",
};

/** 验证记录的状态。它解释的是「为什么没有断言」，不是标准本身。 */
export const VERIFICATION_STATUS_LABELS: Readonly<Record<string, string>> = {
  passed: "通过",
  failed: "失败",
  errored: "执行出错",
  "timed-out": "超时",
  uncovered: "有标准没覆盖到",
  refused: "拒绝执行",
};

/** 制品状态。只有 `ready` 能下载，见文件头第三条。 */
export const ARTIFACT_STATE_LABELS: Readonly<Record<string, string>> = {
  pending: "尚未落盘",
  ready: "可下载",
  failed: "落盘失败",
};

/** 签署结论。插槽由 RP-U32 填，词表放这里是为了页面不各说各话。 */
export const SIGN_DECISION_LABELS: Readonly<Record<string, string>> = {
  pass: "通过",
  conditional: "有条件通过",
  reject: "不通过",
};

/* ================================================================== */
/* 固定的句子                                                          */
/* ================================================================== */

export const NO_REPORT_TEXT = "这个功能还没有验收报告草稿。需要先生成草稿，再由验收人签署。";
export const NO_CRITERIA_TEXT = "这份报告没有列出任何验收标准。";
export const NO_HISTORY_TEXT = "还没有历史修订：这是第一版。";
export const NO_ARTIFACTS_TEXT = "这份报告没有附带制品。";
export const NO_SIGNATURE_TEXT = "还没有人签署。" ;
export const HISTORICAL_REPORT_NOTICE =
  "这是历史修订，说的是另一个候选提交。它仍然成立，但不回答「现在能不能交付」。";
export const STALE_CANDIDATE_NOTICE =
  "这份报告针对的候选已经不是当前交付：集成把目标推进到了新的提交。当前结论需要重新生成。";
export const NOT_STORED_NOTE = "这份制品没有落盘成功，不能下载。";
export const DEVICE_ONLY_NOTE = "请以服务端返回的结论为准；本页只是它的投影。";
export const READER_NOTE = "你是只读角色：可以逐条读结论与证据，签署由验收人完成。";

export const MAX_CRITERIA_ROWS = 200;
export const MAX_ARTIFACT_ROWS = 200;
export const MAX_HISTORY_ROWS = 50;
export const MAX_REASON_CHARS = 500;

/* ================================================================== */
/* 查询键                                                              */
/* ================================================================== */

export const ACCEPTANCE_QUERY_KEY = ["acceptance", "report"] as const;
export const ACCEPTANCE_HISTORY_QUERY_KEY = ["acceptance", "history"] as const;

/* ================================================================== */
/* 数据形状（与 apps/api/src/quality/acceptance-draft.ts 对齐）          */
/* ================================================================== */

export interface CriterionEvidence {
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

export interface VerificationRef {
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

/** 报告附带的一份制品。`state` 决定它能不能下载。 */
export interface AcceptanceArtifact {
  readonly artifactId: string;
  readonly kind: string;
  readonly filename: string;
  readonly byteSize: number;
  readonly sha256: string;
  readonly state: "pending" | "ready" | "failed";
  readonly failureReason?: string | null;
}

export interface DocumentRef {
  readonly documentId: string;
  readonly rev: number;
  readonly sha256: string;
}

/** 一份验收报告（草稿或已签的那一版）。 */
export interface AcceptanceReport {
  readonly schema: number;
  readonly featureId: string;
  readonly featureKey: string;
  readonly featureTitle: string;
  readonly candidateSha: string;
  readonly deliverySha: string | null;
  readonly requirement: DocumentRef;
  readonly plan: DocumentRef;
  readonly revision: number;
  readonly revisionSha256: string;
  readonly criteria: readonly CriterionResult[];
  readonly verification: VerificationRef | null;
  readonly failedAssertions: readonly string[];
  readonly uncovered: readonly string[];
  readonly openIssues: readonly string[];
  readonly manualEvidence: readonly ManualEvidenceRef[];
  readonly artifacts: readonly AcceptanceArtifact[];
  readonly summary: DraftSummary;
  readonly evidenceHash: string;
  readonly generatedAt: string;
}

/** 历史修订的一条。`current` 为真的那条是页面主体。 */
export interface ReportRevision {
  readonly revision: number;
  readonly sha256: string;
  readonly candidateSha: string;
  readonly evidenceHash: string;
  readonly generatedAt: string;
  readonly generatedBy: string;
  readonly summary: DraftSummary;
  readonly current: boolean;
}

/* ================================================================== */
/* 纯投影                                                              */
/* ================================================================== */

/**
 * 这一份报告是不是在说**当前**的交付候选。
 *
 * 两个条件都要满足：报告说的 SHA 就是功能当前的交付 SHA；而且功能确实
 * 有一个交付 SHA。功能还没集成过时 `deliverySha` 为 null——那种情况下
 * 报告说的是「待审候选」，既不算过时也不要假装它是当前交付。
 */
export function reportIsCurrent(report: AcceptanceReport): boolean {
  if (report.deliverySha === null) return true;
  return report.candidateSha === report.deliverySha;
}

/** 报告相对当前交付落后了。**只有**这种情况才挂「需要重新生成」。 */
export function reportIsStale(report: AcceptanceReport): boolean {
  return report.deliverySha !== null && report.candidateSha !== report.deliverySha;
}

/**
 * 一条标准的显示行。
 *
 * `tone` 决定颜色，`basis` 决定读者知道该去查什么。两者都从**服务端的
 * 结论**推出来，页面不做第二次判断——否则界面上会出现一个「通过」而库里
 * 记的是「未验证」。
 */
export interface CriterionRow {
  readonly stableId: string;
  readonly description: string;
  readonly required: boolean;
  readonly outcome: CriterionOutcome;
  readonly outcomeLabel: string;
  readonly basis: string;
  readonly tone: "pass" | "fail" | "unknown";
  readonly evidence: readonly CriterionEvidence[];
  readonly evidenceCount: number;
}

export function criterionRow(criterion: CriterionResult): CriterionRow {
  const reason = criterion.reason;
  const outcome = (CRITERION_OUTCOMES as readonly string[]).includes(criterion.outcome)
    ? criterion.outcome
    : "unverified";
  const basis =
    (CRITERION_REASON_TEXT as Readonly<Record<string, string>>)[reason] ??
    `未知依据（${String(reason)}）`;

  // 非必选且没有证据的标准不该被当成「缺了什么」——它本来就不要求证据。
  // 但它也不能显示成通过：没有证据就是没有证据。
  const tone: CriterionRow["tone"] =
    outcome === "verified" ? "pass" : outcome === "failed" ? "fail" : "unknown";

  return {
    stableId: criterion.stableId,
    description: criterion.description,
    required: criterion.required,
    outcome,
    outcomeLabel: CRITERION_OUTCOME_LABELS[outcome],
    basis,
    tone,
    evidence: criterion.evidence,
    evidenceCount: criterion.evidence.length,
  };
}

/** 整份报告的抬头一行：「必选 3/3 已通过」这样的短句。 */
export function summaryHeadline(summary: DraftSummary): string {
  if (summary.total === 0) return "报告里没有验收标准";
  if (summary.allRequiredVerified) {
    return `必选 ${summary.requiredVerified}/${summary.required} 已通过，共 ${summary.total} 条标准全部有证据`;
  }
  return `必选 ${summary.requiredVerified}/${summary.required} 已通过，${summary.unverified} 条未验证，${summary.failed} 条未通过`;
}

/** 制品能不能点。**只有** `ready` 能。 */
export function artifactIsDownloadable(artifact: AcceptanceArtifact): boolean {
  return artifact.state === "ready";
}

/** 制品的状态说明。不能下载时说清楚为什么。 */
export function artifactStateNote(artifact: AcceptanceArtifact): string {
  if (artifact.state === "ready") return "";
  if (artifact.state === "failed") {
    const reason = typeof artifact.failureReason === "string" ? artifact.failureReason.trim() : "";
    return reason === "" ? NOT_STORED_NOTE : `${NOT_STORED_NOTE}（${reason}）`;
  }
  return NOT_STORED_NOTE;
}

/** 历史修订按时间倒序，当前那条排最前并标记。 */
export function sortRevisions(revisions: readonly ReportRevision[]): readonly ReportRevision[] {
  return [...revisions].sort((a, b) => {
    if (a.current !== b.current) return a.current ? -1 : 1;
    return b.revision - a.revision;
  });
}

/** 一份报告里真正需要人动手的地方：失败与未验证的必选项。 */
export function outstandingCriteria(criteria: readonly CriterionResult[]): readonly CriterionRow[] {
  return criteria
    .map(criterionRow)
    .filter((row) => row.outcome !== "verified" && (row.required || row.outcome === "failed"));
}

/* ================================================================== */
/* 归一化                                                              */
/* ================================================================== */

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asOutcome(value: unknown): CriterionOutcome {
  return typeof value === "string" && (CRITERION_OUTCOMES as readonly string[]).includes(value)
    ? (value as CriterionOutcome)
    : "unverified";
}

function asReason(value: unknown): CriterionReason {
  return typeof value === "string" && (CRITERION_REASONS as readonly string[]).includes(value)
    ? (value as CriterionReason)
    : "not-required";
}

function asSummary(raw: unknown): DraftSummary {
  const row = asRecord(raw) ?? {};
  return {
    total: asNumber(row.total),
    verified: asNumber(row.verified),
    failed: asNumber(row.failed),
    unverified: asNumber(row.unverified),
    required: asNumber(row.required),
    requiredVerified: asNumber(row.requiredVerified),
    requiredUnverified: asNumber(row.requiredUnverified),
    allRequiredVerified: row.allRequiredVerified === true,
  };
}

function asDocRef(raw: unknown): DocumentRef {
  const row = asRecord(raw) ?? {};
  return { documentId: asString(row.documentId), rev: asNumber(row.rev), sha256: asString(row.sha256) };
}

/**
 * 服务端的报告 → 页面形状。
 *
 * `schema` 不认识就拒绝，不当成「少几个字段」。一份用新 schema 写的报告
 * 被旧页面按老字段读，最容易的结果是**把「未验证」读成「已验证」**——
 * 那正是这一页最不能出的错。
 */
export function normaliseReport(raw: unknown): AcceptanceReport {
  const row = asRecord(raw);
  if (row === null) throw new TypeError("验收报告不是一个对象");
  const candidateSha = asString(row.candidateSha);
  if (candidateSha === "") throw new TypeError("验收报告缺少候选 SHA");

  const schema = asNumber(row.schema);
  if (schema !== 1) throw new TypeError(`不认识的验收报告版本：${String(row.schema)}`);

  const criteria = asArray(row.criteria).flatMap((item) => {
    const entry = asRecord(item);
    const stableId = entry === null ? null : asNullableString(entry.stableId);
    if (entry === null || stableId === null) return [];
    return [
      {
        stableId,
        description: asString(entry.description),
        required: entry.required === true,
        ordinal: asNumber(entry.ordinal),
        outcome: asOutcome(entry.outcome),
        reason: asReason(entry.reason),
        evidence: asArray(entry.evidence).flatMap((rawEvidence) => {
          const evidence = asRecord(rawEvidence);
          const assertionId = evidence === null ? null : asNullableString(evidence.assertionId);
          if (evidence === null || assertionId === null) return [];
          const outcome = asString(evidence.outcome, "missing");
          return [
            {
              assertionId,
              outcome: (outcome === "passed" || outcome === "failed" ? outcome : "missing") as
                | "passed"
                | "failed"
                | "missing",
              detail: asNullableString(evidence.detail),
            },
          ];
        }),
      },
    ];
  });

  const verificationRaw = asRecord(row.verification);
  const verification: VerificationRef | null =
    verificationRaw === null
      ? null
      : {
          validationId: asString(verificationRaw.validationId),
          status: asString(verificationRaw.status, "unknown"),
          testRunId: asString(verificationRaw.testRunId),
          recordedAt: asString(verificationRaw.recordedAt),
          profileRev: asNumber(verificationRaw.profileRev),
          logArtifactId: asNullableString(verificationRaw.logArtifactId),
          logSha256: asNullableString(verificationRaw.logSha256),
        };

  const document = asRecord(row.document) ?? {};

  return {
    schema,
    featureId: asString(row.featureId),
    featureKey: asString(row.featureKey),
    featureTitle: asString(row.featureTitle),
    candidateSha,
    deliverySha: asNullableString(row.deliverySha),
    requirement: asDocRef(row.requirement),
    plan: asDocRef(row.plan),
    revision: asNumber(document.rev, asNumber(row.revision)),
    revisionSha256: asString(document.sha256, asString(row.revisionSha256)),
    criteria,
    verification,
    failedAssertions: asStrings(row.failedAssertions),
    uncovered: asStrings(row.uncovered),
    openIssues: asStrings(row.openIssues),
    manualEvidence: asArray(row.manualEvidence).flatMap((item) => {
      const entry = asRecord(item);
      const artifactId = entry === null ? null : asNullableString(entry.artifactId);
      if (entry === null || artifactId === null) return [];
      return [
        {
          artifactId,
          workOrderId: asString(entry.workOrderId),
          kind: asString(entry.kind),
          filename: asString(entry.filename),
          sha256: asString(entry.sha256),
          byteSize: asNumber(entry.byteSize),
          uploadedBy: asString(entry.uploadedBy),
          readyAt: asNullableString(entry.readyAt),
        },
      ];
    }),
    artifacts: asArray(row.artifacts).flatMap((item) => {
      const entry = asRecord(item);
      const artifactId = entry === null ? null : asNullableString(entry.artifactId);
      if (entry === null || artifactId === null) return [];
      const state = asString(entry.state, "pending");
      return [
        {
          artifactId,
          kind: asString(entry.kind),
          filename: asString(entry.filename),
          byteSize: asNumber(entry.byteSize),
          sha256: asString(entry.sha256),
          // 认不出的状态按「不能下载」处理：放宽一格就等于允许点一个会 404 的链接。
          state: (state === "ready" || state === "failed" ? state : "pending") as
            | "pending"
            | "ready"
            | "failed",
          failureReason: asNullableString(entry.failureReason),
        },
      ];
    }),
    summary: asSummary(row.summary),
    evidenceHash: asString(row.evidenceHash),
    generatedAt: asString(row.generatedAt),
  };
}

export function normaliseRevisions(raw: unknown): readonly ReportRevision[] {
  const rows = Array.isArray(raw) ? raw : asArray(asRecord(raw)?.revisions);
  return rows.flatMap((item) => {
    const entry = asRecord(item);
    const sha256 = entry === null ? null : asNullableString(entry.sha256);
    if (entry === null || sha256 === null) return [];
    return [
      {
        revision: asNumber(entry.revision),
        sha256,
        candidateSha: asString(entry.candidateSha),
        evidenceHash: asString(entry.evidenceHash),
        generatedAt: asString(entry.generatedAt),
        generatedBy: asString(entry.generatedBy),
        summary: asSummary(entry.summary),
        current: entry.current === true,
      },
    ];
  });
}

/* ================================================================== */
/* 加载器                                                              */
/* ================================================================== */

export interface AcceptanceLoaderOptions {
  projectId: string;
  featureId: string;
  basePrefix?: string;
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  getAccessToken?: () => string | null | undefined;
}

export type ReportLoader = () => Promise<AcceptanceReport | null>;
export type HistoryLoader = () => Promise<readonly ReportRevision[]>;

function reader(options: AcceptanceLoaderOptions): (path: string) => Promise<unknown> {
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  return async (path: string) => {
    const headers: Record<string, string> = { accept: "application/json" };
    const token = options.getAccessToken?.();
    if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;

    const response = await fetchImpl(`${basePrefix}${path}`, {
      method: "GET",
      headers,
      credentials: "same-origin",
    });
    const headerRequestId = response.headers.get("x-request-id");
    const text = await response.text();
    let body: unknown;
    try {
      body = text.trim() === "" ? undefined : JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (!response.ok) {
      const record = asRecord(body) ?? {};
      const kind: FailureKind =
        response.status === 401
          ? "unauthenticated"
          : response.status === 403
            ? "forbidden"
            : response.status === 404
              ? "not-found"
              : response.status === 409
                ? "conflict"
                : response.status === 422
                  ? "invalid"
                  : response.status === 503
                    ? "unavailable"
                    : response.status >= 500
                      ? "server"
                      : "unknown";
      throw new ApiRequestError({
        code: typeof record.code === "string" ? (record.code as never) : "INTERNAL",
        status: response.status,
        kind,
        message:
          typeof record.message === "string" && record.message !== ""
            ? record.message
            : `验收报告没取到（HTTP ${response.status}）。`,
        requestId: typeof record.requestId === "string" ? record.requestId : headerRequestId,
        retryable: response.status >= 500 || response.status === 503,
      });
    }
    return body;
  };
}

/**
 * 当前报告。**没有报告不是错误**——一个功能可以还没生成过验收草稿，
 * 那时返回 null，页面给一句「先生成草稿」，而不是一个红色的错误框。
 */
export function createReportLoader(options: AcceptanceLoaderOptions): ReportLoader {
  const projectId = options.projectId.trim();
  const featureId = options.featureId.trim();
  if (projectId === "") throw new TypeError("验收报告加载器需要 projectId");
  if (featureId === "") throw new TypeError("验收报告加载器需要 featureId");
  const read = reader(options);
  const get = (): Promise<unknown> =>
    read(`/projects/${encodeURIComponent(projectId)}/features/${encodeURIComponent(featureId)}/acceptance/draft`);
  return async () => {
    const body = await get();
    const row = asRecord(body);
    if (row === null) return null;
    // 接口可能把草稿包在 `draft` 里，也可能直接给。两种都认。
    const inner = asRecord(row.draft);
    if (inner === null && asNullableString(row.candidateSha) === null) return null;
    return normaliseReport(inner ?? row);
  };
}

export function createHistoryLoader(options: AcceptanceLoaderOptions): HistoryLoader {
  const projectId = options.projectId.trim();
  const featureId = options.featureId.trim();
  if (projectId === "") throw new TypeError("历史修订加载器需要 projectId");
  if (featureId === "") throw new TypeError("历史修订加载器需要 featureId");
  const read = reader(options);
  const get = (): Promise<unknown> =>
    read(`/projects/${encodeURIComponent(projectId)}/features/${encodeURIComponent(featureId)}/acceptance/revisions`);
  return async () => normaliseRevisions(await get());
}

/* ================================================================== */
/* 失败分类                                                            */
/* ================================================================== */

export interface AcceptanceFailure {
  readonly message: string;
  readonly kind: "signed-out" | "not-visible" | "offline" | "server" | "unknown";
  readonly retryable: boolean;
}

export function classifyAcceptanceFailure(error: unknown): AcceptanceFailure {
  if (!isApiRequestError(error)) {
    return { message: toDisplayMessage(error), kind: "unknown", retryable: false };
  }
  if (error.kind === "unauthenticated") {
    return { message: "登录状态已失效，请重新登录。", kind: "signed-out", retryable: false };
  }
  if (error.kind === "forbidden" || error.kind === "not-found") {
    return { message: "这个功能不存在，或你的项目角色看不到它的验收报告。", kind: "not-visible", retryable: false };
  }
  if (error.kind === "network" || error.kind === "timeout") {
    return { message: "网络不可达，验收报告没取到。请检查网络后重试。", kind: "offline", retryable: true };
  }
  if (error.kind === "server" || error.status >= 500) {
    return { message: "服务暂时不可用，验收报告没取到。稍后重试。", kind: "server", retryable: true };
  }
  return { message: toDisplayMessage(error), kind: "unknown", retryable: error.retryable };
}

/* ================================================================== */
/* 组件                                                                */
/* ================================================================== */

export function defaultArtifactHref(projectId: string, artifactId: string): string {
  return `${DEFAULT_BASE_PREFIX}/projects/${encodeURIComponent(projectId)}/artifacts/${encodeURIComponent(artifactId)}`;
}

/** 相对时刻不必精确到秒；这一页的读者看的是「多久以前」。 */
export function formatStamp(iso: string | null | undefined): string {
  if (typeof iso !== "string" || iso.trim() === "") return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  const date = new Date(ms);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function shortSha(sha: string | null | undefined): string {
  if (typeof sha !== "string" || sha === "") return "—";
  return sha.length <= 12 ? sha : sha.slice(0, 12);
}

export interface AcceptancePageProps {
  projectId: string;
  featureId: string;
  reportLoader: ReportLoader;
  historyLoader: HistoryLoader;
  /** 签署区。RP-U32 的组件挂在这里；不给就什么都不渲染。 */
  signingSlot?: ReactNode;
  /** 只读角色：页面对读者完全可读，只是签署区不出现。 */
  canSign?: boolean;
  artifactHref?: (projectId: string, artifactId: string) => string;
  /** 修订阅读器（跳到文档详情页）。不给就不渲染链接。 */
  revisionHref?: (documentId: string, revision: number) => string;
  queryClient?: QueryClient;
  enabled?: boolean;
}

function CriterionRowView({
  row,
  documentHref,
}: {
  row: CriterionRow;
  documentHref?: ReactNode;
}): ReactElement {
  return (
    <tr data-testid="acc-criterion" data-stable-id={row.stableId} data-outcome={row.outcome} data-tone={row.tone}>
      <td>
        <code>{row.stableId}</code>
        {row.required ? <span data-testid="acc-criterion-required">必选</span> : null}
      </td>
      <td>{row.description}</td>
      <td data-testid="acc-criterion-outcome">{row.outcomeLabel}</td>
      <td data-testid="acc-criterion-basis">{row.basis}</td>
      <td data-testid="acc-criterion-evidence">
        {row.evidenceCount === 0
          ? "没有证据"
          : row.evidence
              .map(
                (item) =>
                  `${item.assertionId}:${
                    item.outcome === "passed" ? "通过" : item.outcome === "failed" ? "失败" : "缺失"
                  }`,
              )
              .join("、")}
      </td>
      <td>{documentHref}</td>
    </tr>
  );
}

export function AcceptancePage(props: AcceptancePageProps): ReactElement {
  const {
    projectId,
    featureId,
    reportLoader,
    historyLoader,
    signingSlot,
    canSign = false,
    artifactHref = defaultArtifactHref,
    revisionHref,
    enabled = true,
  } = props;

  const reportQuery = useQuery({
    queryKey: [...ACCEPTANCE_QUERY_KEY, projectId, featureId],
    queryFn: reportLoader,
    enabled,
  });
  const historyQuery = useQuery({
    queryKey: [...ACCEPTANCE_HISTORY_QUERY_KEY, projectId, featureId],
    queryFn: historyLoader,
    enabled,
  });

  const rows = useMemo(
    () => (reportQuery.data?.criteria ?? []).map(criterionRow),
    [reportQuery.data],
  );

  if (reportQuery.isPending) {
    return (
      <main data-testid="acc-page" data-state="loading">
        <p>正在读取验收报告…</p>
      </main>
    );
  }
  if (reportQuery.isError) {
    const failure = classifyAcceptanceFailure(reportQuery.error);
    return (
      <main data-testid="acc-page" data-state="error" data-kind={failure.kind}>
        <p data-testid="acc-error">{failure.message}</p>
        {failure.retryable ? (
          <button type="button" onClick={() => void reportQuery.refetch()}>
            重试
          </button>
        ) : null}
      </main>
    );
  }

  const report = reportQuery.data;

  if (report === null) {
    return (
      <main data-testid="acc-page" data-state="empty">
        <p data-testid="acc-empty">{NO_REPORT_TEXT}</p>
        {canSign ? null : <p data-testid="acc-reader-note">{READER_NOTE}</p>}
      </main>
    );
  }

  const outdated = reportIsStale(report);
  const outstanding = outstandingCriteria(report.criteria);
  const revisions = sortRevisions(historyQuery.data ?? []);

  return (
    <main
      data-testid="acc-page"
      data-state="ready"
      data-candidate={report.candidateSha}
      data-current={outdated ? "false" : "true"}
    >
      <header>
        <h1 data-testid="acc-title">
          {report.featureKey} {report.featureTitle} · 验收报告
        </h1>
        <p data-testid="acc-summary">{summaryHeadline(report.summary)}</p>
        <p data-testid="acc-sha">
          候选 <code data-testid="acc-candidate">{shortSha(report.candidateSha)}</code>
          {" · "}
          交付 <code data-testid="acc-delivery">{shortSha(report.deliverySha)}</code>
          {" · "}
          报告修订 <span data-testid="acc-revision">{report.revision}</span>
        </p>
        {outdated ? (
          <p data-testid="acc-stale" role="status">
            {STALE_CANDIDATE_NOTICE}
          </p>
        ) : null}
        {canSign ? null : <p data-testid="acc-reader-note">{READER_NOTE}</p>}
      </header>

      <section data-testid="acc-criteria">
        <h2>逐条标准</h2>
        {rows.length === 0 ? (
          <p data-testid="acc-criteria-empty">{NO_CRITERIA_TEXT}</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>编号</th>
                <th>标准</th>
                <th>结论</th>
                <th>依据</th>
                <th>证据</th>
                <th>方案修订</th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, MAX_CRITERIA_ROWS).map((row) => {
                const href =
                  revisionHref === undefined
                    ? undefined
                    : revisionHref(report.requirement.documentId, report.requirement.rev);
                return (
                  <CriterionRowView
                    key={row.stableId}
                    row={row}
                    documentHref={
                      href === undefined ? undefined : (
                        <a href={href} data-testid="acc-criterion-revision">
                          r{report.requirement.rev}
                        </a>
                      )
                    }
                  />
                );
              })}
            </tbody>
          </table>
        )}
        {rows.length > MAX_CRITERIA_ROWS ? (
          <p data-testid="acc-criteria-truncated">只显示前 {MAX_CRITERIA_ROWS} 条标准。</p>
        ) : null}
      </section>

      <section data-testid="acc-outstanding">
        <h2>需要人确认的地方</h2>
        {outstanding.length === 0 ? (
          <p data-testid="acc-outstanding-empty">没有未通过或未验证的必选标准。</p>
        ) : (
          <ul>
            {outstanding.map((row) => (
              <li key={row.stableId} data-testid="acc-outstanding-item" data-outcome={row.outcome}>
                <code>{row.stableId}</code> {row.description} —— {row.outcomeLabel}（{row.basis}）
              </li>
            ))}
          </ul>
        )}
      </section>

      <section data-testid="acc-verification">
        <h2>独立验证</h2>
        {report.verification === null ? (
          <p data-testid="acc-verification-none">这个候选还没有独立验证记录：任何结论都只能算未验证。</p>
        ) : (
          <p data-testid="acc-verification-line">
            {`测试运行 ${report.verification.testRunId} · ${
              VERIFICATION_STATUS_LABELS[report.verification.status] ?? report.verification.status
            } · 验证配置 r${report.verification.profileRev} · ${formatStamp(report.verification.recordedAt)}`}
          </p>
        )}
        {report.failedAssertions.length === 0 ? null : (
          <p data-testid="acc-failed-assertions">失败的断言：{report.failedAssertions.join("、")}</p>
        )}
        {report.uncovered.length === 0 ? null : (
          <p data-testid="acc-uncovered">没有执行到的标准：{report.uncovered.join("、")}</p>
        )}
      </section>

      <section data-testid="acc-artifacts">
        <h2>制品</h2>
        {report.artifacts.length === 0 ? (
          <p data-testid="acc-artifacts-empty">{NO_ARTIFACTS_TEXT}</p>
        ) : (
          <ul data-testid="acc-artifact-list">
            {report.artifacts.slice(0, MAX_ARTIFACT_ROWS).map((artifact) => {
              const downloadable = artifactIsDownloadable(artifact);
              return (
                <li key={artifact.artifactId} data-testid="acc-artifact" data-state={artifact.state}>
                  {downloadable ? (
                    <a href={artifactHref(projectId, artifact.artifactId)} data-testid="acc-artifact-link">
                      {artifact.filename === "" ? artifact.kind : artifact.filename}
                    </a>
                  ) : (
                    <span data-testid="acc-artifact-blocked">
                      {artifact.filename === "" ? artifact.kind : artifact.filename}
                    </span>
                  )}
                  <span data-testid="acc-artifact-meta">
                    {" · "}
                    {ARTIFACT_STATE_LABELS[artifact.state] ?? artifact.state}
                    {downloadable ? "" : ` · ${artifactStateNote(artifact)}`}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        {report.manualEvidence.length === 0 ? null : (
          <div data-testid="acc-manual-evidence">
            <h3>人工附件</h3>
            <p className="acc-note">人工附件是佐证，不是独立验证。</p>
            <ul>
              {report.manualEvidence.map((item) => (
                <li key={item.artifactId} data-testid="acc-manual-item">
                  <a href={artifactHref(projectId, item.artifactId)}>{item.filename}</a>
                  <span> · {item.kind} · {item.uploadedBy} · {formatStamp(item.readyAt)}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      <section data-testid="acc-history">
        <h2>历史修订</h2>
        {historyQuery.isPending ? <p>正在读取历史修订…</p> : null}
        {historyQuery.isError ? <p data-testid="acc-history-error">历史修订没取到。</p> : null}
        {historyQuery.isSuccess && revisions.length === 0 ? (
          <p data-testid="acc-history-empty">{NO_HISTORY_TEXT}</p>
        ) : null}
        {revisions.length === 0 ? null : (
          <ol data-testid="acc-history-list">
            {revisions.slice(0, MAX_HISTORY_ROWS).map((revision) => (
              <li
                key={`${revision.revision}-${revision.sha256}`}
                data-testid="acc-history-item"
                data-revision={revision.revision}
                data-current={revision.current ? "true" : "false"}
              >
                <span>r{revision.revision}</span>
                <span> · 候选 {shortSha(revision.candidateSha)}</span>
                <span> · {summaryHeadline(revision.summary)}</span>
                <span> · {formatStamp(revision.generatedAt)}</span>
                {revision.current ? null : (
                  <span data-testid="acc-history-notice"> · {HISTORICAL_REPORT_NOTICE}</span>
                )}
              </li>
            ))}
          </ol>
        )}
      </section>

      <section data-testid="acc-signing">
        <h2>签署</h2>
        {signingSlot === undefined ? (
          <p data-testid="acc-signing-none">{NO_SIGNATURE_TEXT} 签署由验收人在这里完成。</p>
        ) : (
          signingSlot
        )}
      </section>

      <footer data-testid="acc-footer">
        <p>{DEVICE_ONLY_NOTE}</p>
        {report.openIssues.length === 0 ? null : (
          <div data-testid="acc-open-issues">
            <h3>未关闭问题</h3>
            <ul>
              {report.openIssues.map((issue, index) => (
                <li key={`issue-${index}`}>{issue.slice(0, MAX_REASON_CHARS)}</li>
              ))}
            </ul>
          </div>
        )}
      </footer>
    </main>
  );
}

/* ================================================================== */
/* 路由                                                                */
/* ================================================================== */

export interface AcceptanceRouteDeps {
  path?: string;
  projectId: string;
  featureId: string;
  reportLoader: ReportLoader;
  historyLoader: HistoryLoader;
  signingSlot?: ReactNode;
  canSign?: boolean;
  artifactHref?: (projectId: string, artifactId: string) => string;
  revisionHref?: (documentId: string, revision: number) => string;
  queryClient?: QueryClient;
}

export function createAcceptanceRoute(deps: AcceptanceRouteDeps): ShellRoute {
  return {
    path: deps.path ?? "/features/:featureId/acceptance",
    element: (
      <AcceptancePage
        projectId={deps.projectId}
        featureId={deps.featureId}
        reportLoader={deps.reportLoader}
        historyLoader={deps.historyLoader}
        {...(deps.signingSlot === undefined ? {} : { signingSlot: deps.signingSlot })}
        {...(deps.canSign === undefined ? {} : { canSign: deps.canSign })}
        {...(deps.artifactHref === undefined ? {} : { artifactHref: deps.artifactHref })}
        {...(deps.revisionHref === undefined ? {} : { revisionHref: deps.revisionHref })}
        {...(deps.queryClient === undefined ? {} : { queryClient: deps.queryClient })}
      />
    ),
  };
}
