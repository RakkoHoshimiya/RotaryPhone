/**
 * Retrying a failed or stuck work order — the screen that has to answer
 * "why may I not press this" before it answers "press this".
 *
 * A retry is not a replay button. RP-Q07 only allows it when three separate
 * questions all come back "yes", and each of them fails in a different place:
 *
 * 1. **Is the old job actually gone?** Without a trusted exit proof (or a
 *    cancelled run with a ledger) the container may still be running. Retrying
 *    then puts two processes on one working tree — the exact failure that shows
 *    up in review as "the tests passed, then failed, then passed".
 * 2. **Is anything about the old job still unknown?** An answer whose delivery
 *    state is `unknown` may or may not have reached the agent. Re-running can
 *    consume the same one-shot approval twice.
 * 3. **Is there still something in flight?** A `queued` run has not been claimed
 *    yet, but the coordinator will claim it any moment; treating it as "no run"
 *    gives two runs for one order.
 *
 * Four rules follow, and the screen enforces all four:
 *
 * - **Blockers are shown as a list, never as one vague sentence.** "旧作业待对账"
 *   and "工单没有失败" need different actions from the reader, so they are never
 *   folded into a single "不能重试".
 * - **The reason is required.** A retry without a reason is an unexplained hole
 *   in the order's history; the API refuses it and this form refuses it first, in
 *   the same words.
 * - **A retry happens once.** The click is guarded by a ref (two clicks in the
 *   same tick both see `busy === false` when the guard is state), and the command
 *   key is minted per attempt and kept across retries so a network retry replays
 *   the recorded request instead of writing a second one.
 * - **The old attempt stays reachable.** A successful retry does not erase the run
 *   that failed: the result block keeps its id, its attempt number and its exit
 *   evidence, and links to that run's history. Losing the failed attempt is how
 *   "we retried and it worked" quietly becomes "nothing ever failed".
 *
 * The new generation is **not** created here. The server moves the order back to
 * `ready`; a later dispatch (RP-U19) produces the new run, and which harness it
 * lands on is decided by U14 and the server's selection rules — never by this
 * form.
 */
import { useRef, useState, type ReactElement } from "react";

import { ApiRequestError, DEFAULT_BASE_PREFIX, toDisplayMessage,
  toStaticMessage,
} from "../lib/http.ts";
import type { ShellRoute } from "../shell.tsx";

/** Matches the server's `RETRY_PERMISSION` (RP-Q07). */
export const RETRY_PERMISSION = "workOrder.dispatch" as const;

/** The states RP-Q07 accepts a retry from. */
export const RETRYABLE_STATES = ["blocked", "failed"] as const;

/** Run states that still count as "something is in flight". */
export const ACTIVE_RUN_STATES = ["queued", "claimed", "running", "stopping"] as const;

/** Matches the server's `MAX_RETRY_REASON_LENGTH`. */
export const MAX_RETRY_REASON_LENGTH = 500;

/** Refetch key for the order detail once a retry lands. */
export const RETRY_QUERY_KEY = ["work-orders", "detail"] as const;

/** The order is already finished; nothing can be retried. */
export const CLOSED_STATES = ["done", "canceled"] as const;

/**
 * The four blockers this screen can decide on its own.
 *
 * The other two server refusals (`retry-limit-reached`, `native-session-open`)
 * are only knowable after submission — the page does not count attempts and does
 * not read the inbox — so they exist as *failure* classifications, not as
 * pre-submit blockers.
 */
export const RETRY_BLOCKERS = [
  "not-retryable",
  "active-run",
  "exit-unconfirmed",
  "delivery-unknown",
] as const;

export type RetryBlocker = (typeof RETRY_BLOCKERS)[number];

export const RETRY_BLOCKER_LABELS: Readonly<Record<RetryBlocker, string>> = {
  "not-retryable": "这张工单没有失败或卡住，没有可以重试的执行。",
  "active-run": "这条工单还有一条执行没结束（排队中也算），先等它停下来。",
  "exit-unconfirmed": "上一次执行是否退出还没有被证实；在证实之前重跑会让两个容器写同一份工作树。",
  "delivery-unknown": "上一次执行有一次答复的投递状态未知，重跑可能让同一次授权被消费两次；先对账。",
};

/** What the reader should do about each blocker. */
export const RETRY_BLOCKER_ACTIONS: Readonly<Record<RetryBlocker, string>> = {
  "not-retryable": "如果确实需要重来，请新建一张工单；终态工单不会被重开。",
  "active-run": "打开这张工单的运行记录，等它自己结束或被取消。",
  "exit-unconfirmed": "等对账拿到退出证明，或先取消这次执行。",
  "delivery-unknown": "先对账那条未知投递，确认它到底有没有送达。",
};

/** Server refusals that can only come back from a submission. */
export const RETRY_REFUSAL_LABELS: Readonly<Record<string, string>> = {
  "not-retryable": "工单状态不允许重试",
  "active-run": "还有一条执行没结束",
  "exit-unconfirmed": "旧作业退出未证实",
  "delivery-unknown": "有一次投递状态未知",
  "retry-limit-reached": "自动重试的尝试次数已用尽，需要人工判断",
  "native-session-open": "这条执行已经建立了原生会话，重跑等于重发任务",
};

export const ORDER_STATE_LABELS: Readonly<Record<string, string>> = {
  draft: "草稿",
  ready: "已发布",
  queued: "排队中",
  running: "运行中",
  waiting_input: "等待输入",
  canceling: "取消中",
  review: "待审核",
  blocked: "受阻",
  failed: "失败",
  done: "已完成",
  canceled: "已取消",
};

export const RUN_STATE_LABELS: Readonly<Record<string, string>> = {
  queued: "排队中",
  claimed: "已领取",
  running: "运行中",
  stopping: "停止中",
  finished: "已结束",
  lost: "失联",
  canceled: "已取消",
};

/**
 * How the last attempt ended, in the reader's terms.
 *
 * This is the "失败分类" the ticket asks for: the same run state means very
 * different things to somebody deciding whether to press again.
 */
export const FAILURE_CLASSES = [
  "crashed",
  "failed-tests",
  "stuck",
  "cancelled",
  "lost",
  "unknown",
] as const;

export type FailureClass = (typeof FAILURE_CLASSES)[number];

export const FAILURE_CLASS_LABELS: Readonly<Record<FailureClass, string>> = {
  crashed: "进程异常结束",
  "failed-tests": "用例没有通过",
  stuck: "卡住，没有继续",
  cancelled: "被取消",
  lost: "失联，退出未证实",
  unknown: "结束方式不明",
};

/** What RetryAction needs to know about the order. */
export interface RetryableOrder {
  readonly id: string;
  readonly key?: string | null;
  readonly state: string;
  /** The version the caller read, for the compare-and-set. */
  readonly version: number;
  /** `manual` orders are done by a person; the wording differs. */
  readonly mode?: string | null;
}

/** The run that failed — kept in the result block even after a successful retry. */
export interface RetryableRun {
  readonly runId: string;
  readonly state: string;
  /** Which attempt this was; the next claim of a new run starts again at 1. */
  readonly attempt?: number | null;
  /** Set when RP-Q06 held the slot: lease expired, exit unproven. */
  readonly reconcileState?: "held" | "lost" | null;
  /** True when an answer's delivery is still `unknown` (RP-Q11). */
  readonly deliveryUnknown?: boolean;
  /** True once a trusted exit proof exists for this attempt. */
  readonly exitConfirmed?: boolean;
}

export interface RetryOrderFacts {
  readonly order: RetryableOrder;
  /** The most recent run; absent when the order has never been dispatched. */
  readonly run?: RetryableRun | null;
  /** Why the run stopped, when the caller has that information. */
  readonly failure?: {
    readonly kind?: FailureClass | null;
    readonly exitCode?: number | null;
    readonly proofSource?: string | null;
    readonly detail?: string | null;
  } | null;
}

export interface RetryPrecondition {
  readonly code: RetryBlocker;
  readonly label: string;
  readonly action: string;
}

export interface RetryAvailability {
  readonly retryable: boolean;
  readonly blockers: readonly RetryPrecondition[];
  /** The caller may not retry at all (no `workOrder.dispatch`). */
  readonly forbidden: boolean;
}

/**
 * Decide locally whether a retry may be offered.
 *
 * Mirrors RP-Q07's `retryAvailability` rule for rule. Kept in the client because
 * a button that lights up and then fails is worse than one that never lights up,
 * and because the reader deserves to see *all* blockers at once rather than the
 * first one the server happens to hit.
 */
export function retryPreconditions(facts: RetryOrderFacts, allowed: boolean): RetryAvailability {
  const blockers: RetryPrecondition[] = [];

  if (!(RETRYABLE_STATES as readonly string[]).includes(facts.order.state)) {
    blockers.push({
      code: "not-retryable",
      label: RETRY_BLOCKER_LABELS["not-retryable"],
      action: RETRY_BLOCKER_ACTIONS["not-retryable"],
    });
  }

  const run = facts.run ?? null;
  if (run !== null && (ACTIVE_RUN_STATES as readonly string[]).includes(run.state)) {
    blockers.push({
      code: "active-run",
      label: RETRY_BLOCKER_LABELS["active-run"],
      action: RETRY_BLOCKER_ACTIONS["active-run"],
    });
  }

  if (run !== null) {
    if (run.deliveryUnknown === true) {
      blockers.push({
        code: "delivery-unknown",
        label: RETRY_BLOCKER_LABELS["delivery-unknown"],
        action: RETRY_BLOCKER_ACTIONS["delivery-unknown"],
      });
    }
    // A cancelled run has a ledger; it does not need an exit proof. Every other
    // run does, and `reconcileState` being `held`/`lost` is the explicit signal
    // that the proof is missing.
    const needsProof = run.state !== "canceled";
    if (needsProof && run.exitConfirmed !== true) {
      blockers.push({
        code: "exit-unconfirmed",
        label: RETRY_BLOCKER_LABELS["exit-unconfirmed"],
        action: RETRY_BLOCKER_ACTIONS["exit-unconfirmed"],
      });
    }
  }

  const ordered = (RETRY_BLOCKERS as readonly string[])
    .map((code) => blockers.find((blocker) => blocker.code === code))
    .filter((blocker): blocker is RetryPrecondition => blocker !== undefined);

  return {
    retryable: allowed && ordered.length === 0,
    blockers: ordered,
    forbidden: !allowed,
  };
}

/** Classify how the last attempt ended, from whatever facts the page has. */
export function classifyOldRun(facts: RetryOrderFacts): FailureClass {
  const run = facts.run ?? null;
  if (run === null) return "unknown";
  if (run.reconcileState === "lost") return "lost";
  if (run.reconcileState === "held") return "stuck";
  if (run.state === "canceled") return "cancelled";
  if (run.state === "lost") return "lost";

  const declared = facts.failure?.kind ?? null;
  if (declared !== null && (FAILURE_CLASSES as readonly string[]).includes(declared)) {
    return declared;
  }

  const exitCode = facts.failure?.exitCode ?? null;
  if (exitCode !== null && exitCode !== 0) return "crashed";
  if (facts.order.state === "failed") return "failed-tests";
  if (facts.order.state === "blocked") return "stuck";
  return "unknown";
}

/**
 * Describe the attempt that is about to be superseded.
 *
 * "旧运行" has to be specific: an id, an attempt number and how it ended. A
 * generic "上一次执行失败了" tells the reader nothing they can act on.
 */
export function describeOldRun(facts: RetryOrderFacts): {
  readonly headline: string;
  readonly detail: string;
  readonly attempt: number | null;
  readonly runId: string | null;
  readonly failureClass: FailureClass;
} {
  const run = facts.run ?? null;
  const failureClass = classifyOldRun(facts);
  const label = FAILURE_CLASS_LABELS[failureClass];

  if (run === null) {
    return {
      headline: "这张工单还没有执行过",
      detail: "重试会把它放回可派工状态；下一次派工才会产生真正的执行。",
      attempt: null,
      runId: null,
      failureClass,
    };
  }

  const attempt = run.attempt ?? null;
  const attemptText = attempt === null ? "" : `第 ${attempt} 次尝试`;
  const stateLabel = RUN_STATE_LABELS[run.state] ?? run.state;
  const exitCode = facts.failure?.exitCode ?? null;
  const exitText =
    exitCode === null
      ? ""
      : exitCode === 0
        ? "，退出码 0"
        : `，退出码 ${exitCode}`;
  const source = facts.failure?.proofSource ?? null;
  const sourceText = source === null ? "" : `（证据来源：${source}）`;
  const detail = facts.failure?.detail ?? null;

  return {
    headline: `上一次执行${attemptText === "" ? "" : `（${attemptText}）`}${label}`,
    detail:
      `运行处于「${stateLabel}」${exitText}${sourceText}。` +
      (detail === null || detail.trim() === "" ? "" : ` ${detail.trim()}`),
    attempt,
    runId: run.runId,
    failureClass,
  };
}

/**
 * What the next attempt will be called.
 *
 * Deliberately not "generation": RP-Q01's generation only moves when the package
 * is republished, and saying otherwise would make the number on screen disagree
 * with the number in the queue.
 */
export function nextAttemptLabel(facts: RetryOrderFacts): string {
  const attempt = facts.run?.attempt ?? null;
  if (attempt === null) return "下一次派工会产生第一次尝试";
  return `旧的第 ${attempt} 次尝试保留在历史里；下一次派工会产生一条新的运行，尝试号从 1 重新开始。`;
}

export interface RetryRequest {
  readonly expectedVersion: number;
  readonly reason: string;
  readonly commandKey: string;
}

export interface RetryResponse {
  readonly workOrderId: string;
  readonly workOrderKey: string | null;
  readonly retriedFrom: string;
  readonly workOrderState: string;
  readonly version: number;
  readonly previousRunId: string | null;
  readonly previousAttempt: number | null;
  readonly previousRunState: string | null;
  readonly proofId: string | null;
  readonly proofSource: string | null;
  readonly reason: string;
  readonly requestedBy: string;
  readonly requestedAt: string;
  readonly replayed: boolean;
}

export type RetryTransport = (workOrderId: string, request: RetryRequest) => Promise<RetryResponse>;

export type RetryFailureKind =
  | "offline"
  | "stale"
  | "conflict"
  | "blocked"
  | "invalid"
  | "forbidden"
  | "server"
  | "unknown";

export interface RetryFailure {
  readonly message: string;
  readonly kind: RetryFailureKind;
  readonly reloadRequired: boolean;
  readonly retryable: boolean;
  /** When the server named a refusal, which one. */
  readonly refusal: string | null;
  /** The reader-facing label for that refusal, when known. */
  readonly refusalLabel: string | null;
}

/** Why the reason box is not acceptable yet, or `null`. */
export function reasonProblem(reason: string): string | null {
  const trimmed = reason.trim();
  if (trimmed === "") return "重试必须写明理由：这条理由会留在工单历史里，给后来的人看。";
  if (trimmed.length > MAX_RETRY_REASON_LENGTH) {
    return `理由最多 ${MAX_RETRY_REASON_LENGTH} 字，当前 ${trimmed.length} 字。`;
  }
  return null;
}

export function classifyRetryFailure(error: unknown): RetryFailure {
  const base = {
    refusal: null as string | null,
    refusalLabel: null as string | null,
  };

  if (!(error instanceof ApiRequestError)) {
    return {
      message: "重试请求失败，请稍后重试。",
      kind: "unknown",
      reloadRequired: false,
      retryable: false,
      ...base,
    };
  }

  const details =
    error.details !== null && typeof error.details === "object"
      ? (error.details as Record<string, unknown>)
      : {};
  const reason = typeof details.reason === "string" ? details.reason : null;

  if (error.kind === "network" || error.kind === "timeout" || error.kind === "unavailable") {
    return {
      message:
        error.kind === "timeout"
          ? "请求超时，这次重试是否已记录不确定；用同一次提交重试会拿回原结果，不会多推一次。"
          : "网络不可达，这次重试是否已记录不确定；恢复后可以原样重试，同一次提交不会多推一次。",
      kind: "offline",
      reloadRequired: true,
      retryable: true,
      ...base,
    };
  }

  if (error.code === "STALE_VERSION") {
    return {
      message: "工单在你打开之后被改过，重试没有提交；请刷新后按最新状态再决定。",
      kind: "stale",
      reloadRequired: true,
      retryable: false,
      ...base,
    };
  }

  if (error.code === "CONFLICT") {
    const label = reason === null ? null : (RETRY_REFUSAL_LABELS[reason] ?? null);
    return {
      message:
        label === null
          ? `重试被拒绝：${error.message}`
          : `重试被拒绝：${label}。${error.message}`,
      kind: label === null ? "conflict" : "blocked",
      reloadRequired: true,
      retryable: false,
      refusal: reason,
      refusalLabel: label,
    };
  }

  if (error.code === "VALIDATION_FAILED") {
    return {
      message: error.message,
      kind: "invalid",
      reloadRequired: false,
      retryable: false,
      ...base,
    };
  }

  if (error.code === "FORBIDDEN" || error.kind === "forbidden") {
    return {
      message: error.message,
      kind: "forbidden",
      reloadRequired: false,
      retryable: false,
      ...base,
    };
  }

  if (error.kind === "server" || error.status >= 500) {
    return {
      message: "服务暂时不可用，重试没有提交；稍后可以再试。",
      kind: "server",
      reloadRequired: false,
      retryable: true,
      ...base,
    };
  }

  return {
    message: toDisplayMessage(error),
    kind: "unknown",
    reloadRequired: false,
    retryable: false,
    ...base,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertProjectId(projectId: string): string {
  const trimmed = projectId.trim();
  if (!UUID_PATTERN.test(trimmed)) throw new TypeError("retry transport needs a project uuid");
  return trimmed;
}

function authHeaders(token: string | null | undefined, json: boolean): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (json) headers["content-type"] = "application/json";
  if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;
  return headers;
}

function statusKind(
  status: number,
): "unauthenticated" | "forbidden" | "conflict" | "invalid" | "server" | "unknown" {
  if (status === 401) return "unauthenticated";
  if (status === 403 || status === 404) return "forbidden";
  if (status === 409) return "conflict";
  if (status === 422) return "invalid";
  if (status >= 500) return "server";
  return "unknown";
}

/**
 * POST /projects/{projectId}/work-orders/{workOrderId}/retry
 *
 * The project id is in the path because the command is project-scoped: the order
 * id alone would let a stale page retry a same-numbered order in another project.
 */
export function createRetryTransport(options: {
  projectId: string;
  basePrefix?: string;
  fetch?: typeof globalThis.fetch;
  getAccessToken?: () => string | null | undefined;
}): RetryTransport {
  const projectId = assertProjectId(options.projectId);
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  return async function retry(workOrderId, request) {
    const trimmed = workOrderId.trim();
    if (trimmed === "") throw new TypeError("retry transport needs a work order id");
    const url =
      `${basePrefix}/projects/${encodeURIComponent(projectId)}` +
      `/work-orders/${encodeURIComponent(trimmed)}/retry`;
    const response = await fetchImpl(url, {
      method: "POST",
      headers: authHeaders(options.getAccessToken?.(), true),
      credentials: "same-origin",
      body: JSON.stringify({
        expectedVersion: request.expectedVersion,
        reason: request.reason,
        commandKey: request.commandKey,
      }),
    });
    const headerRequestId = response.headers.get("x-request-id");
    const text = await response.text();
    let body: unknown;
    try {
      body = text.trim() === "" ? undefined : JSON.parse(text);
    } catch {
      body = undefined;
    }
    const record = asRecord(body);

    if (!response.ok) {
      const kind = statusKind(response.status);
      throw new ApiRequestError({
        code: typeof record.code === "string" ? (record.code as never) : "INTERNAL",
        status: response.status,
        kind,
        message:
          typeof record.message === "string" && record.message !== ""
            ? record.message
            : toStaticMessage(kind),
        requestId: typeof record.requestId === "string" ? record.requestId : headerRequestId,
        details: record.details,
        retryable: response.status >= 500,
      });
    }

    const result = record.result === undefined ? record : asRecord(record.result);
    const workOrderState = asString(result.workOrderState);
    if (workOrderState === "") {
      // A 200 without the state it moved to cannot be shown as success: the page
      // would refetch and silently disagree with what it just told the reader.
      throw new ApiRequestError({
        code: "INTERNAL",
        status: 500,
        kind: "server",
        message: "服务端没有返回重试之后的状态；这次重试的结果不确定，请刷新后看工单。",
        requestId: headerRequestId,
        retryable: false,
      });
    }

    return {
      workOrderId: asString(result.workOrderId, trimmed),
      workOrderKey: typeof result.workOrderKey === "string" ? result.workOrderKey : null,
      retriedFrom: asString(result.retriedFrom),
      workOrderState,
      version: asNumberOrNull(result.version) ?? 0,
      previousRunId: typeof result.previousRunId === "string" ? result.previousRunId : null,
      previousAttempt: asNumberOrNull(result.previousAttempt),
      previousRunState: typeof result.previousRunState === "string" ? result.previousRunState : null,
      proofId: typeof result.evidence === "object" && result.evidence !== null
        ? asString(asRecord(result.evidence).proofId, "") || null
        : null,
      proofSource:
        typeof result.evidence === "object" && result.evidence !== null
          ? asString(asRecord(result.evidence).source, "") || null
          : null,
      reason: asString(result.reason),
      requestedBy: asString(result.requestedBy),
      requestedAt: asString(result.requestedAt),
      replayed: result.replayed === true,
    };
  };
}

export function mintRetryKey(prefix = "retry"): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID();
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Render an ISO instant for the operator.
 *
 * Falls back to the raw string rather than inventing a time.
 */
export function formatRequestedAt(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso === "" ? "未知时间" : iso;
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ` +
    `${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`
  );
}

/** Where the old attempt's history lives (RP-R07). */
export function oldRunPath(facts: RetryOrderFacts): string | null {
  const runId = facts.run?.runId ?? null;
  if (runId === null) return null;
  return `/work-orders/${encodeURIComponent(facts.order.id)}/runs/${encodeURIComponent(runId)}`;
}

/** Where the new attempt will appear once somebody dispatches it (RP-U19). */
export function dispatchPath(facts: RetryOrderFacts): string {
  return `/work-orders/${encodeURIComponent(facts.order.id)}/dispatch`;
}

export interface RetryActionProps {
  /** Everything the precondition list shows and the request needs. */
  readonly facts: RetryOrderFacts;
  /** Server-derived: the caller holds `workOrder.dispatch`. */
  readonly allowed: boolean;
  /** Optional transport; `createRetryTransport` when omitted and a projectId is given. */
  readonly retry?: RetryTransport;
  readonly projectId?: string;
  readonly basePrefix?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly getAccessToken?: () => string | null | undefined;
  /** Called with the accepted response so the page can refetch the order. */
  readonly onChanged?: (response: RetryResponse) => void;
  /** Called when the page must re-read the order (stale, conflict, ambiguity). */
  readonly onReload?: () => void;
}

export function RetryAction(props: RetryActionProps): ReactElement {
  const { facts, allowed } = props;
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<RetryFailure | null>(null);
  const [landed, setLanded] = useState<RetryResponse | null>(null);
  // A ref, not state: two clicks in the same tick both see `busy === false` when
  // the guard is a state flag, and a double retry bumps the version twice.
  const inFlight = useRef(false);
  // Minted per attempt and kept across retries, so a network retry replays the
  // recorded request instead of writing a second one.
  const commandKey = useRef<string | null>(null);

  const availability = retryPreconditions(facts, allowed);
  const oldRun = describeOldRun(facts);
  const transport =
    props.retry ??
    (props.projectId === undefined
      ? null
      : createRetryTransport({
          projectId: props.projectId,
          ...(props.basePrefix === undefined ? {} : { basePrefix: props.basePrefix }),
          ...(props.fetch === undefined ? {} : { fetch: props.fetch }),
          ...(props.getAccessToken === undefined ? {} : { getAccessToken: props.getAccessToken }),
        }));

  const problem = reasonProblem(reason);
  // Once a retry lands the form is finished: the page is about to refetch, and
  // re-rendering the box would invite a second press under a new command key.
  const formOpen = availability.retryable && landed === null;
  const enabled = availability.retryable && !busy && problem === null && transport !== null;

  const submit = async () => {
    if (!enabled || transport === null) return;
    if (inFlight.current) return;
    inFlight.current = true;
    commandKey.current ??= mintRetryKey();
    setBusy(true);
    setFailure(null);
    try {
      const response = await transport(facts.order.id, {
        expectedVersion: facts.order.version,
        reason: reason.trim(),
        commandKey: commandKey.current,
      });
      setLanded(response);
      commandKey.current = null;
      setReason("");
      props.onChanged?.(response);
    } catch (error) {
      const classified = classifyRetryFailure(error);
      setFailure(classified);
      if (classified.reloadRequired) props.onReload?.();
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const title =
    facts.order.key === undefined || facts.order.key === null
      ? "重试这张工单"
      : `重试工单 ${facts.order.key}`;
  const oldRunLink = oldRunPath(facts);

  return (
    <section className="retry-action" aria-labelledby="retry-action-title">
      <h2 id="retry-action-title">{title}</h2>

      {/* --------------------------------------------------- the old attempt */}
      <div className="retry-action__old-run" role="note">
        <p className="retry-action__headline">{oldRun.headline}</p>
        <p className="retry-action__detail">{oldRun.detail}</p>
        <dl className="retry-action__facts">
          <dt>失败分类</dt>
          <dd>{FAILURE_CLASS_LABELS[oldRun.failureClass]}</dd>
          <dt>旧运行</dt>
          <dd>{oldRun.runId === null ? "还没有运行记录" : oldRun.runId}</dd>
          <dt>旧尝试号</dt>
          <dd>{oldRun.attempt === null ? "—" : `第 ${oldRun.attempt} 次`}</dd>
          <dt>工单状态</dt>
          <dd>{ORDER_STATE_LABELS[facts.order.state] ?? facts.order.state}</dd>
        </dl>
        <p className="retry-action__next">{nextAttemptLabel(facts)}</p>
        {oldRunLink === null ? null : (
          <p className="retry-action__history">
            {/* 成功后仍然保留：失败的那次是证据，不是噪声。 */}
            <a href={oldRunLink}>查看旧运行的报告与事件</a>
          </p>
        )}
      </div>

      {/* ---------------------------------------------------- the blockers */}
      {availability.forbidden ? (
        <p className="retry-action__forbidden" role="alert">
          当前项目角色没有派工权限，不能重试；请让有派工权限的人处理。
        </p>
      ) : null}

      {availability.blockers.length > 0 ? (
        <div className="retry-action__blockers" role="group" aria-label="现在不能重试的原因">
          <ul role="list">
            {availability.blockers.map((blocker) => (
              <li key={blocker.code} data-blocker={blocker.code}>
                <p className="retry-blocker__label">{blocker.label}</p>
                <p className="retry-blocker__action">{blocker.action}</p>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {/* ------------------------------------------------------- the result */}
      {landed !== null ? (
        <div className="retry-result" role="status" aria-live="polite">
          <p className="retry-result__label">
            已回到「{ORDER_STATE_LABELS[landed.workOrderState] ?? landed.workOrderState}」
          </p>
          <p className="retry-result__notice">
            重试只把工单放回可派工状态；新的执行要等下一次派工才会产生。
            派工时会按当前规则重新选择 Harness，不由这里指定。
          </p>
          <dl className="retry-result__facts">
            <dt>重试记录</dt>
            <dd>
              {landed.requestedBy} · {formatRequestedAt(landed.requestedAt)}
            </dd>
            <dt>从</dt>
            <dd>{ORDER_STATE_LABELS[landed.retriedFrom] ?? landed.retriedFrom}</dd>
            <dt>到</dt>
            <dd>
              {ORDER_STATE_LABELS[landed.workOrderState] ?? landed.workOrderState}
              （版本 {landed.version}）
            </dd>
            <dt>旧运行</dt>
            <dd>
              {landed.previousRunId === null
                ? "没有旧运行"
                : `${landed.previousRunId}${
                    landed.previousAttempt === null ? "" : `（第 ${landed.previousAttempt} 次）`
                  }${
                    landed.previousRunState === null
                      ? ""
                      : ` · ${RUN_STATE_LABELS[landed.previousRunState] ?? landed.previousRunState}`
                  }`}
            </dd>
            <dt>退出证据</dt>
            <dd>
              {landed.proofSource === null
                ? "这次重试不依赖退出证明（例如取消过的运行）"
                : `${landed.proofSource}${
                    landed.proofId === null ? "" : ` · ${landed.proofId}`
                  }`}
            </dd>
            <dt>理由</dt>
            <dd>{landed.reason}</dd>
          </dl>
          {landed.replayed ? (
            <p className="retry-result__replay">这次是重试回放，服务端没有写第二条记录。</p>
          ) : null}
          <p className="retry-result__next">
            {/* 旧尝试入口在结果区再给一次：读者这时候最想看的是「那次到底怎么了」。 */}
            {oldRunLink === null ? null : <a href={oldRunLink}>旧运行的历史</a>}
            {"　"}
            <a href={dispatchPath(facts)}>去派工产生新的执行</a>
          </p>
        </div>
      ) : null}

      {/* ------------------------------------------------------ the failure */}
      {failure !== null ? (
        <div className="retry-action__failure" role="alert">
          <p>{failure.message}</p>
          {failure.refusalLabel === null ? null : (
            <p className="retry-action__refusal">拒绝原因：{failure.refusalLabel}</p>
          )}
          {failure.reloadRequired ? (
            <p className="retry-action__reload">
              页面上的状态可能已经过时，请刷新后再看一次工单。
            </p>
          ) : null}
        </div>
      ) : null}

      {/* --------------------------------------------------------- the form */}
      {formOpen ? (
        <form
          className="retry-action__form"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <label htmlFor="retry-reason">重试理由</label>
          <textarea
            id="retry-reason"
            name="reason"
            value={reason}
            rows={3}
            maxLength={MAX_RETRY_REASON_LENGTH}
            aria-describedby={problem === null ? "retry-reason-hint" : "retry-reason-problem"}
            aria-invalid={problem !== null}
            onChange={(event) => setReason(event.target.value)}
            disabled={busy}
          />
          <p id="retry-reason-hint" className="retry-action__hint">
            理由会留在工单历史里，说明这次为什么值得再跑一遍。{MAX_RETRY_REASON_LENGTH} 字以内。
          </p>
          {problem === null ? null : (
            <p id="retry-reason-problem" className="retry-action__problem" role="alert">
              {problem}
            </p>
          )}

          <button type="submit" disabled={!enabled}>
            {busy ? "正在提交重试…" : "把这张工单放回可派工"}
          </button>
        </form>
      ) : null}

      {formOpen || landed !== null ? null : (
        <p className="retry-action__closed">
          现在不能发出重试；上面的阻塞项写的是原因，以及可以先做什么。
        </p>
      )}
    </section>
  );
}

export function createRetryRoute(
  options: RetryActionProps & { path?: string; label?: string; order?: number },
): ShellRoute {
  const {
    path = "/work-orders/:workOrderId/retry",
    label = "重试工单",
    order = 9,
    ...props
  } = options;
  return { path, label, order, element: <RetryAction {...props} /> };
}
