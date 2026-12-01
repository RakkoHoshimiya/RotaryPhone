/**
 * 验收签署——这一下按下去，责任就从执行者转到了人名下。
 *
 * 页面在这里只做一件事：把**即将被签署的那一版东西**原样显示出来，然后把
 * `{revision, candidateSha, evidenceHash}` 这三个值一起交上去。这三个值就是签署
 * 对象本身，缺一个都会让「我签的是什么」变得无法回答：
 *
 * 1. **`revision`** —— 报告的第几版。候选换了会另起一版，所以版本号就是「这一页」。
 * 2. **`candidateSha`** —— 这一页在说哪一段代码。集成把交付推进之后，旧报告仍然
 *    成立（它当时确实验过那个 SHA），但它不再回答「现在能交付吗」。
 * 3. **`evidenceHash`** —— 这一页背后的证据清单摘要。服务端会拿它重算比对，
 *    不一致就是 `evidence-changed`。
 *
 * 五条规矩：
 *
 * - **变了就停。** 打开这一页时看到的三个值记在 ref 里；只要页面拿到的新值与之
 *   不同，签署区立刻变成只读并说明原因。这不是「先拦一下再去服务端试」——签署
 *   是不可撤销的动作，不能靠重试来发现前提已经变了。
 * - **必选失败时不给「通过」。** 报告里若有必选标准未通过或未验证，「通过」这个
 *   选项根本不出现，而不是出现后由服务端拒。用户在点之前就该知道点不了。
 * - **一次点击只发一次。** 用 ref 守卫（同一个 tick 里两次点击在 state 上都会看到
 *   `busy === false`），命令键每次尝试铸一次、跨网络重试复用，所以重试是回放。
 * - **有条件通过要逐条写理由。** 「哪一条不满足、为什么可以接受」必须落在一行行
 *   上，落不下的就不是「有条件」，是「通过」。
 * - **签完只报事实。** 显示签署人与时刻，然后停。签署不可撤销；撤销是另一条记录
 *   （`revokeAcceptanceSignature`），这里不做。
 */
import { useCallback, useMemo, useRef, useState, type ReactElement } from "react";

/** 与服务端 RP-V07 的 `ACCEPTANCE_SIGN_PERMISSION` 对齐。 */
export const SIGN_PERMISSION = "acceptance.sign" as const;

/** 读者能看报告，但看不见签署区。 */
export const SIGN_READ_PERMISSION = "feature.read" as const;

/** 三种决定。服务端 `SIGN_DECISIONS` 是同一组。 */
export const SIGN_DECISIONS = ["pass", "conditional", "reject"] as const;
export type SignDecision = (typeof SIGN_DECISIONS)[number];

export const SIGN_DECISION_LABELS: Readonly<Record<SignDecision, string>> = {
  pass: "通过",
  conditional: "有条件通过",
  reject: "不通过",
};

export const SIGN_DECISION_HINTS: Readonly<Record<SignDecision, string>> = {
  pass: "所有必选标准都已验证，可以直接交付。",
  conditional: "有可选标准未满足，逐条写明为什么可以接受。",
  reject: "这次交付不能验收；理由会写进验收历史。",
};

/** 与服务端同一组拒绝码，逐条给一句人能看懂的话。 */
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

export const SIGN_REFUSAL_TEXT: Readonly<Record<SignRefusal, string>> = {
  "report-missing": "这个功能还没有可签署的验收报告。",
  "report-superseded": "报告已经出了新的一版；请刷新后再签。",
  "report-unreadable": "这一版报告的载重读不出来，不能签。",
  "candidate-mismatch": "报告说的候选与你正在看的不是同一个。",
  "candidate-not-current": "交付已经推进到别的候选；这一版只能作为历史阅读。",
  "evidence-changed": "证据清单在报告生成之后变过，签署前提已不成立。",
  "evidence-hash-mismatch": "证据摘要对不上：你看到的不是服务端现在拿着的那份。",
  "criteria-changed": "验收标准的条数或必选标记变了。",
  "validation-changed": "验证结果换了一份，这一页的结论已过期。",
  "criteria-not-clean": "还有必选标准未通过或未验证，不能签「通过」。",
  "deviation-required": "有条件通过必须逐条写明偏差。",
  "deviation-unknown": "偏差里有报告中没有的标准编号。",
  "deviation-not-allowed": "必选标准不能作为偏差接受。",
  "deviation-reason-missing": "每条偏差都要写理由。",
  "reject-needs-reason": "不通过必须写理由。",
  "already-signed": "这个候选已经有一份有效签署了。",
};

/** 与服务端一致的上限。 */
export const MAX_DEVIATIONS = 50;
export const MAX_DEVIATION_REASON = 500;
export const MAX_SIGN_NOTE = 2000;

export const NO_SIGNATURE_TEXT = "这个候选还没有签署。";
export const STALE_TARGET_TEXT = "报告在打开之后变过了，签署已停用；请刷新页面重新打开。";
export const READER_ONLY_TEXT = "签署需要验收权限；你可以读到报告，但不能签。";
export const REQUIRED_BLOCKED_TEXT = "必选标准还有未满足的，不能签「通过」。";
export const DEVIATION_NEEDED_TEXT = "有条件通过必须至少写明一条偏差。";
export const REJECT_NEEDS_REASON_TEXT = "不通过必须写理由。";
export const SIGNED_OK_TEXT = "已登记签署。";
export const NOT_A_PROOF_NOTE = "签署人在此同意这一版报告的结论；它不是对代码质量的陈述。";

/* ================================================================== */
/* 形状                                                                */
/* ================================================================== */

/**
 * 一条标准在这一页上需要知道的全部。
 *
 * 刻意比服务端的 `CriterionResult` 窄：签署区只需要判「能不能签通过」和
 * 「能不能作为偏差」，多余字段只会诱使这里复述服务端的判断。
 */
export interface SignCriterion {
  readonly stableId: string;
  readonly description: string;
  readonly required: boolean;
  readonly outcome: "verified" | "failed" | "unverified";
}

/** 打开这一页时看到的那一版报告。三个值一起定义「签的是什么」。 */
export interface SignTarget {
  readonly revision: number;
  readonly candidateSha: string;
  readonly evidenceHash: string;
}

export interface SignReportSummary {
  readonly criteriaTotal: number;
  readonly criteriaVerified: number;
  readonly criteriaFailed: number;
  readonly criteriaUnverified: number;
  readonly requiredTotal: number;
  readonly requiredUnverified: number;
}

/** 签署区被停用的原因。每种都对应一件用户能做的事。 */
export type SignBlockerCode =
  | "not-allowed"
  | "no-target"
  | "target-changed"
  | "required-failed"
  | "deviation-needed"
  | "deviation-unfilled"
  | "reason-needed";

export interface SignBlocker {
  readonly code: SignBlockerCode;
  readonly detail: string;
}

export interface SubmittedSignature {
  readonly signatureId: string;
  readonly reportRevision: number;
  readonly candidateSha: string;
  readonly decision: SignDecision;
  readonly signedBy: string;
  readonly signedAt: string;
  readonly criteriaTotal: number;
  readonly criteriaVerified: number;
  readonly criteriaFailed: number;
  readonly criteriaUnverified: number;
  readonly requiredUnverified: number;
  readonly revoked: boolean;
}

export interface SignSubmitInput {
  readonly revision: number;
  readonly candidateSha: string;
  readonly evidenceHash: string;
  readonly decision: SignDecision;
  readonly deviations: readonly { readonly stableId: string; readonly reason: string }[];
  readonly note: string | null;
  readonly commandKey: string;
}

export type SignTransport = (input: SignSubmitInput) => Promise<SubmittedSignature>;

/* ================================================================== */
/* 判定                                                                */
/* ================================================================== */

/**
 * 报告在这一页上是否干净。
 *
 * 只有「没有失败、也没有未验证」才算干净——`unverified` 与 `failed` 一样挡住
 * 「通过」，因为「没人验过」和「验了没过」对交付来说是同一件事：不合格。
 */
export function reportIsClean(criteria: readonly SignCriterion[]): boolean {
  return criteria.every((criterion) => criterion.outcome === "verified");
}

/** 必选中还没满足的那些。按编号排序，让提示稳定。 */
export function unmetRequired(criteria: readonly SignCriterion[]): SignCriterion[] {
  return criteria
    .filter((criterion) => criterion.required && criterion.outcome !== "verified")
    .sort((a, b) => a.stableId.localeCompare(b.stableId));
}

/**
 * 这一版能不能被「通过」。
 *
 * 与服务端 `judgeDecision` 的 `criteria-not-clean` 同一判据：任一标准未通过或
 * 未验证就不行。客户端先拦是为了让用户在点之前看到理由，服务端那道仍然在。
 */
export function passBlocked(criteria: readonly SignCriterion[]): boolean {
  return !reportIsClean(criteria);
}

/** 打开的两版是不是同一件东西。三个值都要相等。 */
export function sameTarget(a: SignTarget | null, b: SignTarget | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.revision === b.revision &&
    a.candidateSha === b.candidateSha &&
    a.evidenceHash === b.evidenceHash
  );
}

/**
 * 签署区该不该停，停在什么上。
 *
 * 顺序按「用户先该知道什么」排：没有权限、没有可签的东西、东西变了、最后才是
 * 内容上的问题。内容问题可以边填边改，而前三种只能靠刷新或换角色解决。
 */
export function signBlockers(input: {
  allowed: boolean;
  opened: SignTarget | null;
  current: SignTarget | null;
  criteria: readonly SignCriterion[];
  decision: SignDecision;
  deviations: readonly { stableId: string; reason: string }[];
  note: string;
}): SignBlocker[] {
  const blockers: SignBlocker[] = [];
  if (!input.allowed) {
    blockers.push({ code: "not-allowed", detail: READER_ONLY_TEXT });
    return blockers;
  }
  if (input.opened === null || input.current === null) {
    blockers.push({ code: "no-target", detail: NO_SIGNATURE_TEXT });
    return blockers;
  }
  if (!sameTarget(input.opened, input.current)) {
    blockers.push({ code: "target-changed", detail: STALE_TARGET_TEXT });
    return blockers;
  }

  if (input.decision === "pass" && passBlocked(input.criteria)) {
    const unmet = unmetRequired(input.criteria);
    blockers.push({
      code: "required-failed",
      detail:
        unmet.length === 0
          ? REQUIRED_BLOCKED_TEXT
          : `${REQUIRED_BLOCKED_TEXT}（${unmet.map((c) => c.stableId).join("、")}）`,
    });
  }

  if (input.decision === "conditional") {
    if (input.deviations.length === 0) {
      blockers.push({ code: "deviation-needed", detail: DEVIATION_NEEDED_TEXT });
    }
    const byId = new Map(input.criteria.map((criterion) => [criterion.stableId, criterion]));
    for (const deviation of input.deviations) {
      const criterion = byId.get(deviation.stableId);
      if (criterion === undefined) {
        blockers.push({
          code: "deviation-unfilled",
          detail: SIGN_REFUSAL_TEXT["deviation-unknown"],
        });
        break;
      }
      if (criterion.required) {
        blockers.push({
          code: "deviation-unfilled",
          detail: `${SIGN_REFUSAL_TEXT["deviation-not-allowed"]}（${deviation.stableId}）`,
        });
        break;
      }
      if (deviation.reason.trim() === "") {
        blockers.push({
          code: "deviation-unfilled",
          detail: `${SIGN_REFUSAL_TEXT["deviation-reason-missing"]}（${deviation.stableId}）`,
        });
        break;
      }
    }
  }

  if (input.decision === "reject" && input.note.trim() === "") {
    blockers.push({ code: "reason-needed", detail: REJECT_NEEDS_REASON_TEXT });
  }

  return blockers;
}

/** 可以作为偏差接受的标准：只有非必选、且确实没满足的那些。 */
export function deviable(criteria: readonly SignCriterion[]): SignCriterion[] {
  return criteria
    .filter((criterion) => !criterion.required && criterion.outcome !== "verified")
    .sort((a, b) => a.stableId.localeCompare(b.stableId));
}

/** 提交体。`note` 在只做备注时为空串，这里统一成 null。 */
export function signInput(input: {
  target: SignTarget;
  decision: SignDecision;
  deviations: readonly { stableId: string; reason: string }[];
  note: string;
  commandKey: string;
}): SignSubmitInput {
  return {
    revision: input.target.revision,
    candidateSha: input.target.candidateSha,
    evidenceHash: input.target.evidenceHash,
    decision: input.decision,
    deviations:
      input.decision === "conditional"
        ? input.deviations.map((entry) => ({
            stableId: entry.stableId,
            reason: entry.reason.trim().slice(0, MAX_DEVIATION_REASON),
          }))
        : [],
    note: input.note.trim() === "" ? null : input.note.trim().slice(0, MAX_SIGN_NOTE),
    commandKey: input.commandKey,
  };
}

/* ================================================================== */
/* 失败分类                                                            */
/* ================================================================== */

export interface SignFailure {
  readonly message: string;
  readonly kind: "blocked" | "stale" | "forbidden" | "conflict" | "server" | "network" | "unknown";
  /** 需要整页重新加载才能继续（前提已经变了）。 */
  readonly reloadRequired: boolean;
  readonly retryable: boolean;
  readonly refusal: SignRefusal | null;
}

function isRefusal(value: unknown): value is SignRefusal {
  return typeof value === "string" && (SIGN_REFUSALS as readonly string[]).includes(value);
}

/**
 * 把一次签署失败翻成「用户现在该做什么」。
 *
 * 与 RP-U26 同一套判断：401/403 是身份问题，404 是页面过期，409/422 是前提
 * 问题——前提问题里只有明确说了「报告换了」的才要求刷新，其余（比如必选没通过）
 * 可以在本页改完再交。
 */
export function classifySignFailure(error: unknown): SignFailure {
  const raw = error as {
    status?: unknown;
    code?: unknown;
    details?: unknown;
    message?: unknown;
  } | null;
  const status = typeof raw?.status === "number" ? raw.status : null;
  const refused = isRefusal((raw?.details as { refusal?: unknown } | undefined)?.refusal)
    ? ((raw?.details as { refusal: SignRefusal }).refusal as SignRefusal)
    : null;
  const message = typeof raw?.message === "string" ? raw.message : "";

  if (refused !== null) {
    const reloadRequired =
      refused === "report-superseded" ||
      refused === "evidence-changed" ||
      refused === "evidence-hash-mismatch" ||
      refused === "criteria-changed" ||
      refused === "validation-changed" ||
      refused === "candidate-not-current" ||
      refused === "already-signed";
    return {
      message: SIGN_REFUSAL_TEXT[refused],
      kind: reloadRequired ? "stale" : "blocked",
      reloadRequired,
      retryable: false,
      refusal: refused,
    };
  }

  if (status === 401) {
    return {
      message: "登录状态已失效，请重新登录。",
      kind: "forbidden",
      reloadRequired: true,
      retryable: false,
      refusal: null,
    };
  }
  if (status === 403) {
    return {
      message: message === "" ? READER_ONLY_TEXT : message,
      kind: "forbidden",
      reloadRequired: false,
      retryable: false,
      refusal: null,
    };
  }
  if (status === 404) {
    return {
      message: "这个功能或报告不存在，或者你没有权限。",
      kind: "stale",
      reloadRequired: true,
      retryable: false,
      refusal: null,
    };
  }
  if (status === 409) {
    return {
      message: message === "" ? "签署前提已经变了，请刷新后再签。" : message,
      kind: "conflict",
      reloadRequired: true,
      retryable: false,
      refusal: null,
    };
  }
  if (status === 422) {
    return {
      message: message === "" ? "这份签署还不能登记。" : message,
      kind: "blocked",
      reloadRequired: false,
      retryable: false,
      refusal: null,
    };
  }
  if (status !== null && status >= 500) {
    return {
      message: "服务暂时不可用；签署没有登记，稍后可以重试。",
      kind: "server",
      reloadRequired: false,
      retryable: true,
      refusal: null,
    };
  }
  if (message !== "") {
    return { message, kind: "unknown", reloadRequired: false, retryable: true, refusal: null };
  }
  return {
    message: "网络似乎断了；签署没有登记，恢复后可以重试。",
    kind: "network",
    reloadRequired: false,
    retryable: true,
    refusal: null,
  };
}

/* ================================================================== */
/* 传输                                                                */
/* ================================================================== */

export const DEFAULT_BASE_PREFIX = "/api/v1";

/** 命令键：同一次签署的重试要沿用它，内容变了才换。 */
export function mintCommandKey(seed: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `acceptance-sign-${hash.toString(16)}`;
}

/**
 * 发一次签署。
 *
 * 命令键放头部（服务端的 `keyOf` 头优先），body 里不重复——两处不一致时谁是
 * 权威就成了问题。
 */
export function createSignTransport(options: {
  projectId: string;
  featureId: string;
  basePrefix?: string;
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  getAccessToken?: () => string | null | undefined;
}): SignTransport {
  const trimmed = options.projectId.trim();
  const feature = options.featureId.trim();
  if (trimmed === "") throw new TypeError("签署需要 projectId");
  if (feature === "") throw new TypeError("签署需要 featureId");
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
      `${basePrefix}/projects/${encodeURIComponent(trimmed)}/features/${encodeURIComponent(
        feature,
      )}/acceptance/sign`,
      {
        method: "POST",
        headers,
        credentials: "same-origin",
        body: JSON.stringify({
          revision: input.revision,
          candidateSha: input.candidateSha,
          evidenceHash: input.evidenceHash,
          decision: input.decision,
          deviations: input.deviations,
          note: input.note,
        }),
      },
    );

    const text = await response.text();
    let payload: unknown = null;
    try {
      payload = text === "" ? null : JSON.parse(text);
    } catch {
      payload = null;
    }

    if (!response.ok) {
      const record = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : {};
      const error = new Error(
        typeof record["message"] === "string" ? record["message"] : `签署失败（HTTP ${response.status}）`,
      ) as Error & { status: number; code: unknown; details: unknown };
      error.status = response.status;
      error.code = record["code"];
      error.details = record["details"];
      throw error;
    }

    const body = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : {};
    const result = (body["result"] ?? body) as Record<string, unknown>;
    const signature = (result["signature"] ?? result) as Record<string, unknown>;
    return {
      signatureId: String(signature["signatureId"] ?? ""),
      reportRevision: Number(signature["reportRevision"] ?? 0),
      candidateSha: String(signature["candidateSha"] ?? ""),
      decision: String(signature["decision"] ?? "pass") as SignDecision,
      signedBy: String(signature["signedBy"] ?? ""),
      signedAt: String(signature["signedAt"] ?? ""),
      criteriaTotal: Number(signature["criteriaTotal"] ?? 0),
      criteriaVerified: Number(signature["criteriaVerified"] ?? 0),
      criteriaFailed: Number(signature["criteriaFailed"] ?? 0),
      criteriaUnverified: Number(signature["criteriaUnverified"] ?? 0),
      requiredUnverified: Number(signature["requiredUnverified"] ?? 0),
      revoked: signature["revoked"] === true,
    };
  };
}

/* ================================================================== */
/* 渲染                                                                */
/* ================================================================== */

export function shortSha(sha: string | null | undefined): string {
  if (typeof sha !== "string" || sha === "") return "—";
  return sha.length <= 12 ? sha : sha.slice(0, 12);
}

export function shortHash(hash: string | null | undefined): string {
  if (typeof hash !== "string" || hash === "") return "—";
  return hash.length <= 10 ? hash : hash.slice(0, 10);
}

export function formatStamp(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  const date = new Date(ms);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes(),
  )}`;
}

export interface SignAcceptanceActionProps {
  /** 当前这一版报告的版本号。 */
  revision: number;
  /** 这一版在说哪一段代码。 */
  sha: string;
  /** 这一版的证据清单摘要。 */
  evidenceHash: string;
  /** 页面判定：这个人可以签。 */
  allowed: boolean;
  /** 报告里的逐条标准。缺省为空数组（没有标准就没有「通过」可言）。 */
  criteria?: readonly SignCriterion[];
  summary?: SignReportSummary;
  /** 提交端口。不给就用默认的 HTTP 实现。 */
  transport?: SignTransport;
  /** 已经有有效签署时，直接把结论摆出来而不是给表单。 */
  existing?: SubmittedSignature | null;
  /** 签署成功后回调，让页面去刷新报告与签署记录。 */
  onSigned?: (signature: SubmittedSignature) => void;
  projectId?: string;
  featureId?: string;
  basePrefix?: string;
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  getAccessToken?: () => string | null | undefined;
}

export function SignAcceptanceAction(props: SignAcceptanceActionProps): ReactElement {
  const {
    revision,
    sha,
    evidenceHash,
    allowed,
    criteria = [],
    summary,
    existing = null,
    onSigned,
  } = props;

  /**
   * 打开这一页时看到的三个值。
   *
   * 用 ref 而不是 state：它必须在整段会话里保持不变，而 state 的更新会触发
   * 重渲染、也可能在并发模式里被丢弃。它只用来判断「现在还签不签得动」。
   */
  const opened = useRef<SignTarget | null>({ revision, candidateSha: sha, evidenceHash });
  const current: SignTarget = { revision, candidateSha: sha, evidenceHash };

  const [decision, setDecision] = useState<SignDecision>("pass");
  const [deviations, setDeviations] = useState<{ stableId: string; reason: string }[]>([]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const once = useRef(false);
  const [failure, setFailure] = useState<SignFailure | null>(null);
  const [signed, setSigned] = useState<SubmittedSignature | null>(existing);

  const blockers = useMemo(
    () =>
      signBlockers({
        allowed,
        opened: opened.current,
        current,
        criteria,
        decision,
        deviations,
        note,
      }),
    // `current` is rebuilt each render from the same three props, so listing the
    // primitives is both cheaper and more honest than listing the object.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allowed, revision, sha, evidenceHash, criteria, decision, deviations, note],
  );

  const canSubmit = blockers.length === 0 && !busy;

  const submit = useCallback(async () => {
    if (once.current) return;
    if (blockers.length > 0) return;
    const target = opened.current;
    if (target === null) return;

    once.current = true;
    setBusy(true);
    setFailure(null);
    try {
      const payload = signInput({ target, decision, deviations, note, commandKey: mintCommandKey(
        `${target.revision}:${target.candidateSha}:${target.evidenceHash}:${decision}:${deviations
          .map((d) => `${d.stableId}=${d.reason.trim()}`)
          .join(",")}:${note.trim()}`,
      ) });
      const transport =
        props.transport ??
        createSignTransport({
          projectId: props.projectId ?? "",
          featureId: props.featureId ?? "",
          ...(props.basePrefix === undefined ? {} : { basePrefix: props.basePrefix }),
          ...(props.fetch === undefined ? {} : { fetch: props.fetch }),
          ...(props.getAccessToken === undefined ? {} : { getAccessToken: props.getAccessToken }),
        });
      const result = await transport(payload);
      setSigned(result);
      onSigned?.(result);
    } catch (error) {
      setFailure(classifySignFailure(error));
    } finally {
      once.current = false;
      setBusy(false);
    }
  }, [blockers.length, decision, deviations, note, onSigned, props]);

  if (signed !== null) {
    return (
      <section data-testid="sign-done" data-decision={signed.decision}>
        <h3>签署记录</h3>
        <p data-testid="sign-done-headline">
          {SIGN_DECISION_LABELS[signed.decision]} · 报告第 {signed.reportRevision} 版 · 候选{" "}
          {shortSha(signed.candidateSha)}
        </p>
        <p data-testid="sign-done-by">
          签署人 <strong>{signed.signedBy === "" ? "—" : signed.signedBy}</strong> ·{" "}
          {formatStamp(signed.signedAt)}
        </p>
        <p data-testid="sign-done-counts">
          标准 {signed.criteriaVerified}/{signed.criteriaTotal} 已验，失败 {signed.criteriaFailed}，
          未验证 {signed.criteriaUnverified}
          {signed.requiredUnverified > 0 ? `（必选未验 ${signed.requiredUnverified}）` : ""}
        </p>
        {signed.revoked ? <p data-testid="sign-done-revoked">这份签署已被撤销。</p> : null}
        <p data-testid="sign-done-note">{NOT_A_PROOF_NOTE}</p>
      </section>
    );
  }

  return (
    <section data-testid="sign-action" data-blocked={blockers.length > 0 ? "yes" : "no"}>
      <h3>签署验收报告</h3>

      <dl data-testid="sign-target">
        <dt>报告版本</dt>
        <dd data-testid="sign-target-revision">第 {revision} 版</dd>
        <dt>候选</dt>
        <dd data-testid="sign-target-sha">
          <code>{shortSha(sha)}</code>
        </dd>
        <dt>证据摘要</dt>
        <dd data-testid="sign-target-evidence">
          <code>{shortHash(evidenceHash)}</code>
        </dd>
        {summary === undefined ? null : (
          <>
            <dt>标准</dt>
            <dd data-testid="sign-target-summary">
              {summary.criteriaVerified}/{summary.criteriaTotal} 已验，失败 {summary.criteriaFailed}，
              未验证 {summary.criteriaUnverified}
            </dd>
          </>
        )}
      </dl>

      {!allowed ? (
        <p data-testid="sign-reader-only">{READER_ONLY_TEXT}</p>
      ) : (
        <>
          <fieldset data-testid="sign-decisions">
            <legend>结论</legend>
            {SIGN_DECISIONS.map((choice) => {
              const disabled = choice === "pass" && passBlocked(criteria);
              return (
                <label key={choice} data-testid={`sign-choice-${choice}`} data-disabled={disabled ? "yes" : "no"}>
                  <input
                    type="radio"
                    name="acceptance-sign-decision"
                    value={choice}
                    checked={decision === choice}
                    disabled={disabled || busy}
                    onChange={() => setDecision(choice)}
                  />
                  {SIGN_DECISION_LABELS[choice]}
                  <span data-testid={`sign-choice-hint-${choice}`}>{SIGN_DECISION_HINTS[choice]}</span>
                </label>
              );
            })}
          </fieldset>

          {decision === "conditional" ? (
            <fieldset data-testid="sign-deviations">
              <legend>偏差</legend>
              <p data-testid="sign-deviations-hint">
                只有非必选标准可以作为偏差接受；必选标准必须验过才能签。
              </p>
              {deviable(criteria).length === 0 ? (
                <p data-testid="sign-deviations-none">这份报告没有可列偏差的标准。</p>
              ) : null}
              {deviations.map((entry, index) => (
                <div key={entry.stableId} data-testid={`sign-deviation-${entry.stableId}`}>
                  <code>{entry.stableId}</code>
                  <input
                    type="text"
                    aria-label={`${entry.stableId} 的理由`}
                    value={entry.reason}
                    maxLength={MAX_DEVIATION_REASON}
                    disabled={busy}
                    onChange={(event) =>
                      setDeviations((rows) =>
                        rows.map((row, at) => (at === index ? { ...row, reason: event.target.value } : row)),
                      )
                    }
                  />
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setDeviations((rows) => rows.filter((_, at) => at !== index))}
                  >
                    移除
                  </button>
                </div>
              ))}
              {deviations.length >= MAX_DEVIATIONS ? null : (
                <select
                  data-testid="sign-deviation-add"
                  disabled={busy}
                  value=""
                  onChange={(event) => {
                    const stableId = event.target.value;
                    if (stableId === "") return;
                    setDeviations((rows) =>
                      rows.some((row) => row.stableId === stableId) ? rows : [...rows, { stableId, reason: "" }],
                    );
                    event.target.value = "";
                  }}
                >
                  <option value="">添加一条偏差…</option>
                  {deviable(criteria)
                    .filter((criterion) => !deviations.some((row) => row.stableId === criterion.stableId))
                    .map((criterion) => (
                      <option key={criterion.stableId} value={criterion.stableId}>
                        {criterion.stableId} · {criterion.description}
                      </option>
                    ))}
                </select>
              )}
            </fieldset>
          ) : null}

          <label data-testid="sign-note">
            {decision === "reject" ? "不通过的理由（必填）" : "备注（可选）"}
            <textarea
              value={note}
              maxLength={MAX_SIGN_NOTE}
              disabled={busy}
              aria-label="签署备注"
              onChange={(event) => setNote(event.target.value)}
            />
          </label>
        </>
      )}

      {blockers.length > 0 ? (
        <ul data-testid="sign-blockers">
          {blockers.map((blocker) => (
            <li key={blocker.code} data-testid={`sign-blocker-${blocker.code}`}>
              {blocker.detail}
            </li>
          ))}
        </ul>
      ) : null}

      {failure !== null ? (
        <p data-testid="sign-failure" data-kind={failure.kind}>
          {failure.message}
        </p>
      ) : null}

      {allowed ? (
        <button
          type="button"
          data-testid="sign-submit"
          disabled={!canSubmit}
          onClick={() => void submit()}
        >
          {busy ? "正在签署…" : `签署：${SIGN_DECISION_LABELS[decision]}`}
        </button>
      ) : null}

      <p data-testid="sign-note-proof">{NOT_A_PROOF_NOTE}</p>
    </section>
  );
}
