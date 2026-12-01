/**
 * 工单交付审核——「批准 / 退回 / 挂起」这三下，每一上都带着证据一起走。
 *
 * 这一页要防的错只有一类：**审的不是这个东西**。审核人看的候选、看的结单摘要、
 * 看的工单版本，只要有任何一样在按下按钮之后变了，那个「批准」就变成了对另一
 * 份交付的背书——而它已经写进只追加的审核表里，改不回来。
 *
 * 所以这一页把三样东西一起提交，缺一不可：
 *
 * 1. **候选 SHA**（`candidate`）：这一段代码，不是「这个工单的代码」。
 * 2. **结单摘要哈希**（`evidence`）：审核人亲眼看过的那份结单内容。服务端会拿它
 *    与库里的 `contentHash` 比，不一致就是 `closure-hash-mismatch`。
 * 3. **工单版本**（`version`）：审核时的前提。别人在这期间改了工单，服务端回
 *    `stale-order-version`。
 *
 * 四条规则：
 *
 * - **阻塞项按条列，绝不压成一句「不能通过」。** 「候选没有被独立验证」和
 *   「结单里还有未关闭问题」要读者做的事完全不同。
 * - **退回和挂起必须写理由。** 不写理由的退回在这张工单的历史里是一个洞，
 *   服务端会拒，表单先用同样的话拒一遍。
 * - **动作只出现一次。** 点击由 ref 守卫（同一个 tick 里两次点击在 state 上都会
 *   看到 `busy === false`），命令键每次尝试铸一次、跨重试复用，所以网络重试是
 *   回放而不是写第二条审核。
 * - **读者不出现动作。** 没有 `workOrder.review` 就只读到结论，连按钮都不渲染，
 *   而不是渲染成禁用——禁用的按钮会被当成「我暂时不能点」。
 *
 * 另外：**这里不做验收签署**。验收签署按候选 SHA 和报告版本确认，是 RP-U20 与
 * RP-U32 的事，挂在这一页上会让「批准开发交付」和「验收通过」变成同一个动作。
 */
import { useCallback, useMemo, useRef, useState, type ReactElement } from "react";

import { ApiRequestError, DEFAULT_BASE_PREFIX, toDisplayMessage } from "../lib/http.ts";
import type { ShellRoute } from "../shell.tsx";

/* ================================================================== */
/* 词表（与服务端 RP-V03 对齐）                                         */
/* ================================================================== */

/** 审核需要 `workOrder.review`：与写工单分开，作者不能批准自己的稿子。 */
export const REVIEW_PERMISSION = "workOrder.review" as const;

/** 只读角色读审核结论用。 */
export const REVIEW_READ_PERMISSION = "workOrder.read" as const;

/** 三种决定。服务端的 `REVIEW_DECISIONS` 是同一组。 */
export const REVIEW_DECISIONS = ["pass", "return", "block"] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];

export const DECISION_LABELS: Readonly<Record<ReviewDecision, string>> = {
  pass: "批准",
  return: "退回返工",
  block: "挂起",
};

/** 决定把工单推到哪个状态。与服务端 `DECISION_TARGETS` 一致。 */
export const DECISION_TARGETS: Readonly<Record<ReviewDecision, string>> = {
  pass: "done",
  return: "ready",
  block: "blocked",
};

export const DECISION_OUTCOMES: Readonly<Record<ReviewDecision, string>> = {
  pass: "这张工单完成，后续依赖按完成处理。",
  return: "工单回到可派工，重新跑一轮会产生新的尝试。",
  block: "工单停在阻塞，需要有人处理完阻塞项再恢复。",
};

/** 退回与挂起必填理由；批准可以省略。 */
export const REASON_REQUIRED: Readonly<Record<ReviewDecision, boolean>> = {
  pass: false,
  return: true,
  block: true,
};

export const MAX_REVIEW_REASON_LENGTH = 2000;

/** 机器替人否决的项。空才允许批准。 */
export const REVIEW_BLOCKERS = [
  "closure-hash-mismatch",
  "closure-not-reviewable",
  "closure-failed",
  "no-work-order-revision",
  "stale-order-version",
  "criteria-missing",
  "candidate-missing",
  "evidence-unverified",
  "paths-missing",
  "implementation-summary-missing",
  "open-issues",
  "result-missing",
  "validation-missing",
  "validation-failed",
  "validation-uncovered",
  "validation-stale",
  "signature-missing",
  "signature-candidate-mismatch",
  "signature-revoked",
] as const;
export type ReviewBlockerCode = (typeof REVIEW_BLOCKERS)[number];

/**
 * 阻塞项的说明 + 该做什么。
 *
 * 两句话分开写：`label` 说事实，`action` 说下一步。合并成一句的结果是
 * 「候选没有被独立验证」这种没有动词的句子，读者看完仍不知道该找谁。
 */
export const REVIEW_BLOCKER_LABELS: Readonly<Record<ReviewBlockerCode, string>> = {
  "closure-hash-mismatch": "你手上的结单内容与服务端记录的不一致。",
  "closure-not-reviewable": "这份结单不是待审状态（诊断或失败结单不能作为交付）。",
  "closure-failed": "运行自报失败。",
  "no-work-order-revision": "这张工单没有已发布的方案版本，没有可对照的标准。",
  "stale-order-version": "审的是旧版本的工单，判断的前提已经被改过了。",
  "criteria-missing": "交付标准是空的：没有标准就没有「通过」可言。",
  "candidate-missing": "这一轮有代码改动，但没有候选提交。",
  "evidence-unverified": "候选没有被独立校验通过。",
  "paths-missing": "没有可核对的路径证据。",
  "implementation-summary-missing": "结单里没有实现说明。",
  "open-issues": "结单里还有未关闭的遗留项。",
  "result-missing": "结单缺 result.json 的必填项。",
  "validation-missing": "这个候选没有任何验证记录。",
  "validation-failed": "这个候选最近一次验证是失败、出错、超时或被拒绝。",
  "validation-uncovered": "验证配置要求的必选标准没有被覆盖。",
  "validation-stale": "验证记录针对的是另一个候选。",
  "signature-missing": "这个候选没有仍然有效的验收签署。",
  "signature-candidate-mismatch": "签署针对的是另一个候选。",
  "signature-revoked": "这个候选的签署已被撤销。",
};

export const REVIEW_BLOCKER_ACTIONS: Readonly<Record<ReviewBlockerCode, string>> = {
  "closure-hash-mismatch": "刷新页面重新读取结单；不要在旧内容上做决定。",
  "closure-not-reviewable": "让执行者重新结单，或检查这次运行是不是本来就失败了。",
  "closure-failed": "看这次运行的报告找出失败原因，修好后重新派工。",
  "no-work-order-revision": "先发布包含这张工单的任务包。",
  "stale-order-version": "刷新页面：工单在你审阅期间被改过，请在新版本上重新审。",
  "criteria-missing": "补齐交付标准后重新发布方案版本。",
  "candidate-missing": "检查这次运行是否产出了提交；没有提交就不能按开发单交付。",
  "evidence-unverified": "先跑 RP-V01 的候选证据校验，通过后再审。",
  "paths-missing": "让执行者重新结单并附上实际改动路径。",
  "implementation-summary-missing": "让执行者补一份实现说明再结单。",
  "open-issues": "先关闭遗留项，或明确接受它们之后再批准。",
  "result-missing": "让执行者补齐 out/result.json 的必填字段。",
  "validation-missing": "派一张测试单，对这个候选做独立验证。",
  "validation-failed": "看验证日志找出失败的断言；修好后重新派工。",
  "validation-uncovered": "在验证配置里覆盖缺的必选标准，然后重跑。",
  "validation-stale": "对这个候选重新跑一次验证：测试结果不随 SHA 迁移。",
  "signature-missing": "走验收流程（RP-U20 / RP-U32）签署这个候选。",
  "signature-candidate-mismatch": "确认签署的是不是当前候选；签署不能顺延到别的提交。",
  "signature-revoked": "签署已撤销，需要重新验收并重新签署。",
};

/**
 * 只提醒、不否决的事。
 *
 * 与阻塞项的区别是「谁做决定」：观察项把事实摆出来让人自己判断。混进阻塞项
 * 会让「改了没声明的文件」自动变成拒绝，而那常常是一个合理的实现选择。
 */
export const REVIEW_FINDINGS = [
  "observed-only-paths",
  "claimed-only-paths",
  "no-code-change",
  "validation-auxiliary-only",
] as const;
export type ReviewFindingCode = (typeof REVIEW_FINDINGS)[number];

export const REVIEW_FINDING_LABELS: Readonly<Record<ReviewFindingCode, string>> = {
  "observed-only-paths": "有文件实际被改了，但结单里没有声明。",
  "claimed-only-paths": "结单声明了某些文件，但实际没有改动。",
  "no-code-change": "这一轮没有产生提交（设计或文档类工单常见）。",
  "validation-auxiliary-only": "只有仓库自测通过，没有独立验证。",
};

/* ================================================================== */
/* 显示的句子                                                          */
/* ================================================================== */

export const NO_BLOCKERS_TEXT = "没有阻塞项。";
export const NO_FINDINGS_TEXT = "没有需要留意的偏差。";
export const NO_REVIEWS_TEXT = "这张工单还没有被审核过。";
export const READER_ONLY_TEXT = "你是只读角色：可以读审核结论与阻塞项，决定由审核人做出。";
export const SIGN_ELSEWHERE_TEXT = "验收签署在验收报告页完成，不在这一页。";
export const STALE_EVIDENCE_TEXT = "证据已经变了：刷新后重新读一遍再决定。";
export const PASS_NEEDS_CLEAN_TEXT = "有阻塞项时不能批准。先处理它们，或退回。";

export const MAX_RENDERED_BLOCKERS = 40;
export const MAX_RENDERED_FINDINGS = 40;

/** 查询键：审核历史。 */
export const REVIEW_QUERY_KEY = ["work-orders", "reviews"] as const;

/* ================================================================== */
/* 输入与投影                                                          */
/* ================================================================== */

/** 审核人眼前的这一份。三样东西一起进请求体。 */
export interface ReviewCandidate {
  /** 被审的结单。必填：不指定就是「审最新那份」，而最新那份会变。 */
  readonly closureId: string;
  /** 被验证的候选提交。测试单与验收单必填。 */
  readonly candidateSha: string | null;
  /** 审核人看到的结单内容摘要。必须与库里一致。 */
  readonly evidenceHash: string;
  /** 审核人看到的工单版本。 */
  readonly version: number;
  /** 工单类型：决定验收门要不要签署。 */
  readonly workOrderType: "design" | "development" | "test" | "acceptance";
  /** 结单里已经算出来的阻塞项（页面先展示，服务端还会重算）。 */
  readonly blockers?: readonly ReviewBlockerView[];
  /** 观察项。 */
  readonly findings?: readonly ReviewFindingView[];
}

export interface ReviewBlockerView {
  readonly code: string;
  readonly detail: string;
}

export interface ReviewFindingView {
  readonly code: string;
  readonly detail: string;
}

/** 一条已记录的审核。 */
export interface DeliveryReviewRecord {
  readonly id: string;
  readonly decision: ReviewDecision;
  readonly orderVersion: number;
  readonly resultingVersion: number;
  readonly candidateSha: string | null;
  readonly evidenceHash: string;
  readonly reason: string | null;
  readonly reviewer: string;
  readonly decidedAt: string;
  readonly blockers: readonly ReviewBlockerView[];
  readonly findings: readonly ReviewFindingView[];
}

export interface DeliveryReviewProps {
  readonly candidate: ReviewCandidate;
  /** 已记录的审核，按时间倒序。 */
  readonly reviews?: readonly DeliveryReviewRecord[];
  /** 当前用户是否有 `workOrder.review`。没有就只读。 */
  readonly canReview: boolean;
  /** 提交端口。由调用方注入，测试里是假的。 */
  readonly onSubmit: (input: ReviewSubmitInput) => Promise<ReviewSubmitResult>;
  /** 成功后通知外层刷新结单状态。 */
  readonly onChanged?: (result: ReviewSubmitResult) => void;
  readonly basePrefix?: string;
}

export interface ReviewSubmitInput {
  readonly closureId: string;
  readonly evidenceHash: string;
  readonly expectedVersion: number;
  readonly decision: ReviewDecision;
  readonly candidateSha: string | null;
  readonly reason: string | null;
  readonly commandKey: string;
}

export interface ReviewSubmitResult {
  readonly reviewId: string;
  readonly decision: ReviewDecision;
  readonly workOrderState: string;
  readonly workOrderVersion: number;
  readonly replayed: boolean;
  readonly blockers?: readonly ReviewBlockerView[];
}

/** 一条阻塞项的显示行。 */
export interface BlockerRow {
  readonly code: string;
  readonly label: string;
  readonly action: string;
  readonly detail: string;
}

export function blockerRow(blocker: ReviewBlockerView): BlockerRow {
  const known = (REVIEW_BLOCKERS as readonly string[]).includes(blocker.code);
  const code = blocker.code as ReviewBlockerCode;
  return {
    code: blocker.code,
    // 认不出的 code 也要显示，而且要说「不认识」——静默丢弃等于让服务端新加的
    // 阻塞项在界面上消失，读者会以为门是干净的。
    label: known ? REVIEW_BLOCKER_LABELS[code] : `未识别的阻塞项（${blocker.code}）。`,
    action: known ? REVIEW_BLOCKER_ACTIONS[code] : "请把这一条反馈给维护者：页面还不认识它。",
    detail: blocker.detail,
  };
}

export function findingRow(finding: ReviewFindingView): { code: string; label: string; detail: string } {
  const known = (REVIEW_FINDINGS as readonly string[]).includes(finding.code);
  const code = finding.code as ReviewFindingCode;
  return {
    code: finding.code,
    label: known ? REVIEW_FINDING_LABELS[code] : `未识别的观察项（${finding.code}）。`,
    detail: finding.detail,
  };
}

/**
 * 能不能按某个决定提交。
 *
 * 批准被阻塞项挡住；退回与挂起被理由挡住。两者都不因为「读者没有权限」而
 * 变灰——没有权限时整个动作区根本不渲染。
 */
export interface DecisionGate {
  readonly allowed: boolean;
  readonly reasons: readonly string[];
}

export function decisionGate(
  decision: ReviewDecision,
  candidate: ReviewCandidate,
  reason: string,
): DecisionGate {
  const reasons: string[] = [];
  if (decision === "pass" && (candidate.blockers?.length ?? 0) > 0) {
    reasons.push(PASS_NEEDS_CLEAN_TEXT);
  }
  if (REASON_REQUIRED[decision] && reason.trim() === "") {
    reasons.push(decision === "return" ? "退回必须写理由：下一轮要知道改什么。" : "挂起必须写理由：恢复时要先看它。");
  }
  if (reason.length > MAX_REVIEW_REASON_LENGTH) {
    reasons.push(`理由最多 ${MAX_REVIEW_REASON_LENGTH} 字。`);
  }
  return { allowed: reasons.length === 0, reasons };
}

/** 短 SHA：这一页上 SHA 出现三次以上，全长读起来什么也认不出。 */
export function shortSha(sha: string | null | undefined): string {
  if (typeof sha !== "string" || sha === "") return "—";
  return sha.length <= 12 ? sha : sha.slice(0, 12);
}

/** 证据哈希同理，留前 8 位。 */
export function shortHash(hash: string | null | undefined): string {
  if (typeof hash !== "string" || hash === "") return "—";
  return hash.length <= 8 ? hash : hash.slice(0, 8);
}

/** 时间只到分钟：审核记录读的是「什么时候、谁、怎么决定」。 */
export function formatDecidedAt(iso: string | null | undefined): string {
  if (typeof iso !== "string" || iso.trim() === "") return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  const date = new Date(ms);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes(),
  )}`;
}

/** 命令键：每次「开始一次提交」铸一次，重试复用。 */
export function mintCommandKey(prefix = "review"): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof cryptoApi?.randomUUID === "function") return `${prefix}-${cryptoApi.randomUUID()}`;
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/* ================================================================== */
/* 失败分类                                                            */
/* ================================================================== */

export interface ReviewFailure {
  readonly message: string;
  readonly kind: "stale" | "conflict" | "forbidden" | "signed-out" | "offline" | "server" | "unknown";
  /** 需要重新读一遍服务端状态再决定。 */
  readonly reloadRequired: boolean;
  readonly retryable: boolean;
  /** 服务端重算出来的阻塞项（批准被挡时会有）。 */
  readonly blockers: readonly BlockerRow[];
}

/**
 * 把提交失败翻译成「读者接下来该做什么」。
 *
 * `STALE_VERSION` 与 `CONFLICT` 都要求重新读一遍：前者是工单版本变了，后者
 * 通常意味着结单在你审阅期间被换过。两者都不是「再点一次就好」。
 */
export function classifyReviewFailure(error: unknown): ReviewFailure {
  if (!(error instanceof ApiRequestError)) {
    return {
      message: toDisplayMessage(error),
      kind: "unknown",
      reloadRequired: false,
      retryable: false,
      blockers: [],
    };
  }
  const details = error.details as { blockers?: unknown } | undefined;
  const blockers = Array.isArray(details?.blockers)
    ? details.blockers.flatMap((item): BlockerRow[] => {
        if (typeof item !== "object" || item === null) return [];
        const row = item as { code?: unknown; detail?: unknown };
        if (typeof row.code !== "string") return [];
        return [blockerRow({ code: row.code, detail: typeof row.detail === "string" ? row.detail : "" })];
      })
    : [];

  if (error.kind === "unauthenticated") {
    return { message: "登录已失效，请重新登录。", kind: "signed-out", reloadRequired: false, retryable: false, blockers };
  }
  if (error.kind === "forbidden") {
    return {
      message: "你没有审核这张工单的权限（审核与写作分开，作者不能批准自己的稿子）。",
      kind: "forbidden",
      reloadRequired: false,
      retryable: false,
      blockers,
    };
  }
  if (error.code === "STALE_VERSION") {
    return {
      message: STALE_EVIDENCE_TEXT,
      kind: "stale",
      reloadRequired: true,
      retryable: false,
      blockers,
    };
  }
  if (error.kind === "conflict") {
    return {
      message: "这份交付的状态在你审阅期间变了。刷新后重新读一遍再决定。",
      kind: "conflict",
      reloadRequired: true,
      retryable: false,
      blockers,
    };
  }
  if (error.kind === "network" || error.kind === "timeout") {
    return {
      message: "网络不可达，决定没有送达。可以直接重试：命令键没变，重试只会回放同一次提交。",
      kind: "offline",
      reloadRequired: false,
      retryable: true,
      blockers,
    };
  }
  if (error.kind === "server" || error.status >= 500) {
    return {
      message: "服务暂时不可用，决定没有送达。稍后重试。",
      kind: "server",
      reloadRequired: false,
      retryable: true,
      blockers,
    };
  }
  return {
    message: toDisplayMessage(error),
    kind: "unknown",
    reloadRequired: false,
    retryable: error.retryable,
    blockers,
  };
}

/* ================================================================== */
/* 提交端口                                                            */
/* ================================================================== */

/**
 * 真的往服务端提交。
 *
 * 路径与 RP-V03 的 `POST /work-orders/{id}/review` 一致；`commandKey` 走
 * `Idempotency-Key` 头，所以网络重试是回放而不是写第二条审核。
 */
export function createReviewSubmitter(options: {
  projectId: string;
  workOrderId: string;
  basePrefix?: string;
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  getAccessToken?: () => string | null | undefined;
}): (input: ReviewSubmitInput) => Promise<ReviewSubmitResult> {
  const projectId = options.projectId.trim();
  const workOrderId = options.workOrderId.trim();
  if (projectId === "") throw new TypeError("审核提交需要 projectId");
  if (workOrderId === "") throw new TypeError("审核提交需要 workOrderId");
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  return async (input) => {
    const headers: Record<string, string> = {
      accept: "application/json",
      "content-type": "application/json",
      "idempotency-key": input.commandKey,
    };
    const token = options.getAccessToken?.();
    if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;

    const response = await fetchImpl(
      `${basePrefix}/projects/${encodeURIComponent(projectId)}/work-orders/${encodeURIComponent(
        workOrderId,
      )}/review`,
      {
        method: "POST",
        headers,
        credentials: "same-origin",
        body: JSON.stringify({
          closureId: input.closureId,
          evidenceHash: input.evidenceHash,
          expectedVersion: input.expectedVersion,
          decision: input.decision,
          candidateSha: input.candidateSha,
          reason: input.reason,
        }),
      },
    );

    const text = await response.text();
    let body: unknown;
    try {
      body = text.trim() === "" ? undefined : JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (!response.ok) {
      const record = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
      const status = response.status;
      const kind =
        status === 401
          ? "unauthenticated"
          : status === 403
            ? "forbidden"
            : status === 404
              ? "not-found"
              : status === 409
                ? "conflict"
                : status === 422
                  ? "invalid"
                  : status === 503
                    ? "unavailable"
                    : status >= 500
                      ? "server"
                      : "unknown";
      throw new ApiRequestError({
        code: typeof record.code === "string" ? (record.code as never) : "INTERNAL",
        status,
        kind: kind as never,
        message:
          typeof record.message === "string" && record.message !== ""
            ? record.message
            : `审核没有生效（HTTP ${status}）。`,
        details: record.details,
        requestId: typeof record.requestId === "string" ? record.requestId : response.headers.get("x-request-id"),
        retryable: status >= 500 || status === 503,
      });
    }

    const record = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
    const review = (typeof record.review === "object" && record.review !== null ? record.review : record) as Record<
      string,
      unknown
    >;
    const decision = typeof review.decision === "string" ? (review.decision as ReviewDecision) : input.decision;
    return {
      reviewId: typeof review.id === "string" ? review.id : input.commandKey,
      decision,
      workOrderState: typeof record.workOrderState === "string" ? record.workOrderState : DECISION_TARGETS[decision],
      workOrderVersion:
        typeof record.workOrderVersion === "number"
          ? record.workOrderVersion
          : input.expectedVersion + 1,
      replayed: record.replayed === true,
      blockers: Array.isArray(record.blockers)
        ? record.blockers.flatMap((item): ReviewBlockerView[] => {
            if (typeof item !== "object" || item === null) return [];
            const row = item as { code?: unknown; detail?: unknown };
            return typeof row.code === "string"
              ? [{ code: row.code, detail: typeof row.detail === "string" ? row.detail : "" }]
              : [];
          })
        : [],
    };
  };
}

/* ================================================================== */
/* 组件                                                                */
/* ================================================================== */

interface SubmissionState {
  readonly decision: ReviewDecision;
  readonly busy: boolean;
  readonly failure: ReviewFailure | null;
  readonly success: ReviewSubmitResult | null;
}

export function DeliveryReview(props: DeliveryReviewProps): ReactElement {
  const { candidate, reviews = [], canReview, onSubmit, onChanged } = props;

  const [decision, setDecision] = useState<ReviewDecision>("pass");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ReviewFailure | null>(null);
  const [success, setSuccess] = useState<ReviewSubmitResult | null>(null);

  // 点一次只提交一次：state 在同一个 tick 里两次点击都读到 false。
  const inFlight = useRef(false);
  // 命令键跨重试复用——重试必须是回放，不是第二条审核。
  const commandKey = useRef<string | null>(null);
  const submittedFor = useRef<string | null>(null);

  const blockerRows = useMemo(() => (candidate.blockers ?? []).map(blockerRow), [candidate.blockers]);
  const findingRows = useMemo(() => (candidate.findings ?? []).map(findingRow), [candidate.findings]);
  const gate = useMemo(() => decisionGate(decision, candidate, reason), [decision, candidate, reason]);

  const identity = `${candidate.closureId}:${candidate.evidenceHash}:${candidate.version}:${decision}`;

  const submit = useCallback(async (): Promise<void> => {
    if (!canReview || inFlight.current) return;
    if (!gate.allowed) {
      setFailure({
        message: gate.reasons[0] ?? "现在不能提交这个决定。",
        kind: "conflict",
        reloadRequired: false,
        retryable: false,
        blockers: [],
      });
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setFailure(null);
    // 内容变了就换键；同样的内容重试沿用同一个键。
    if (submittedFor.current !== identity || commandKey.current === null) {
      commandKey.current = mintCommandKey();
      submittedFor.current = identity;
    }
    try {
      const result = await onSubmit({
        closureId: candidate.closureId,
        evidenceHash: candidate.evidenceHash,
        expectedVersion: candidate.version,
        decision,
        candidateSha: candidate.candidateSha,
        reason: reason.trim() === "" ? null : reason.trim(),
        commandKey: commandKey.current,
      });
      setSuccess(result);
      setFailure(null);
      onChanged?.(result);
    } catch (error) {
      const classified = classifyReviewFailure(error);
      setFailure(classified);
      // 要求重读的服务端拒绝，下一次就是一个新决定，不该复用旧键。
      if (classified.reloadRequired) {
        commandKey.current = null;
        submittedFor.current = null;
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, [canReview, candidate, decision, gate.allowed, gate.reasons, identity, onSubmit, onChanged, reason]);

  return (
    <section data-testid="review-panel" data-can-review={canReview ? "true" : "false"}>
      <header>
        <h2>交付审核</h2>
        <p data-testid="review-candidate">
          候选 <code data-testid="review-candidate-sha">{shortSha(candidate.candidateSha)}</code>
          {" · "}结单摘要 <code data-testid="review-evidence">{shortHash(candidate.evidenceHash)}</code>
          {" · "}工单版本 <span data-testid="review-version">{candidate.version}</span>
          {" · "}类型 <span data-testid="review-type">{candidate.workOrderType}</span>
        </p>
      </header>

      <section data-testid="review-blockers">
        <h3>阻塞项</h3>
        {blockerRows.length === 0 ? (
          <p data-testid="review-blockers-empty">{NO_BLOCKERS_TEXT}</p>
        ) : (
          <ul data-testid="review-blocker-list">
            {blockerRows.slice(0, MAX_RENDERED_BLOCKERS).map((row) => (
              <li key={`${row.code}-${row.detail}`} data-testid="review-blocker" data-code={row.code}>
                <strong>{row.label}</strong>
                {row.detail === "" ? null : <span data-testid="review-blocker-detail">（{row.detail}）</span>}
                <span data-testid="review-blocker-action"> → {row.action}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section data-testid="review-findings">
        <h3>观察项</h3>
        {findingRows.length === 0 ? (
          <p data-testid="review-findings-empty">{NO_FINDINGS_TEXT}</p>
        ) : (
          <ul data-testid="review-finding-list">
            {findingRows.slice(0, MAX_RENDERED_FINDINGS).map((row) => (
              <li key={`${row.code}-${row.detail}`} data-testid="review-finding" data-code={row.code}>
                {row.label}
                {row.detail === "" ? null : <span>（{row.detail}）</span>}
              </li>
            ))}
          </ul>
        )}
      </section>

      {canReview ? (
        <section data-testid="review-actions">
          <h3>决定</h3>
          <div role="radiogroup" aria-label="审核决定" data-testid="review-decision-group">
            {REVIEW_DECISIONS.map((value) => (
              <label key={value} data-testid="review-decision-option" data-decision={value}>
                <input
                  type="radio"
                  name="review-decision"
                  value={value}
                  checked={decision === value}
                  onChange={() => {
                    setDecision(value);
                    setFailure(null);
                  }}
                />
                {DECISION_LABELS[value]}
              </label>
            ))}
          </div>
          <p data-testid="review-outcome">{DECISION_OUTCOMES[decision]}</p>

          <label htmlFor="review-reason">理由{REASON_REQUIRED[decision] ? "（必填）" : "（可选）"}</label>
          <textarea
            id="review-reason"
            data-testid="review-reason"
            value={reason}
            maxLength={MAX_REVIEW_REASON_LENGTH}
            rows={3}
            onChange={(event) => {
              setReason(event.target.value);
              setFailure(null);
            }}
          />

          {gate.allowed ? null : (
            <ul data-testid="review-gate" data-decision={decision}>
              {gate.reasons.map((line) => (
                <li key={line} data-testid="review-gate-reason">
                  {line}
                </li>
              ))}
            </ul>
          )}

          <button type="button" data-testid="review-submit" disabled={busy} onClick={() => void submit()}>
            {busy ? "提交中…" : DECISION_LABELS[decision]}
          </button>

          {failure === null ? null : (
            <div data-testid="review-failure" data-kind={failure.kind} role="alert">
              <p data-testid="review-failure-message">{failure.message}</p>
              {failure.reloadRequired ? (
                <p data-testid="review-failure-reload">请刷新页面重新读取结单与工单版本后再决定。</p>
              ) : null}
              {failure.blockers.length === 0 ? null : (
                <ul data-testid="review-failure-blockers">
                  {failure.blockers.map((row) => (
                    <li key={`${row.code}-${row.detail}`} data-code={row.code}>
                      {row.label}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {success === null ? null : (
            <p data-testid="review-success" data-decision={success.decision}>
              {`已${DECISION_LABELS[success.decision]}：工单现在是 ${success.workOrderState}（版本 ${success.workOrderVersion}）${
                success.replayed ? "。这次是回放，没有写第二条审核记录。" : "。"
              }`}
            </p>
          )}
        </section>
      ) : (
        <section data-testid="review-reader">
          <p data-testid="review-reader-note">{READER_ONLY_TEXT}</p>
          <p data-testid="review-sign-note">{SIGN_ELSEWHERE_TEXT}</p>
        </section>
      )}

      <section data-testid="review-history">
        <h3>审核记录</h3>
        {reviews.length === 0 ? (
          <p data-testid="review-history-empty">{NO_REVIEWS_TEXT}</p>
        ) : (
          <ol data-testid="review-history-list">
            {reviews.map((record) => (
              <li key={record.id} data-testid="review-record" data-decision={record.decision}>
                <span data-testid="review-record-decision">{DECISION_LABELS[record.decision]}</span>
                <span> · {record.reviewer}</span>
                <span> · {formatDecidedAt(record.decidedAt)}</span>
                <span> · 候选 {shortSha(record.candidateSha)}</span>
                <span> · 版本 {record.orderVersion}→{record.resultingVersion}</span>
                {record.reason === null ? null : (
                  <span data-testid="review-record-reason"> · 理由：{record.reason}</span>
                )}
                {record.blockers.length === 0 ? null : (
                  <ul data-testid="review-record-blockers">
                    {record.blockers.map((blocker) => (
                      <li key={`${record.id}-${blocker.code}`} data-code={blocker.code}>
                        {blockerRow(blocker).label}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ol>
        )}
      </section>
    </section>
  );
}

/* ================================================================== */
/* 路由                                                                */
/* ================================================================== */

export interface DeliveryReviewRouteDeps extends DeliveryReviewProps {
  path?: string;
}

export function createDeliveryReviewRoute(deps: DeliveryReviewRouteDeps): ShellRoute {
  const { path, ...rest } = deps;
  return {
    path: path ?? "/work-orders/:workOrderId/review",
    element: <DeliveryReview {...rest} />,
  };
}
