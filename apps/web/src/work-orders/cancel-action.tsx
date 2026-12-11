/**
 * Cancelling a work order — the one action on this screen that stops work somebody
 * else's machine is doing.
 *
 * Cancellation is not a state flip. It is a request that lands in one of three
 * very different places, and the screen has to keep them apart:
 *
 * 1. **The queue entry was never claimed.** Nothing is running; the order is
 *    finished the moment the request lands. Showing "stop requested, waiting" for
 *    this case would leave a person staring at a machine that is already idle.
 * 2. **A run holds the slot.** The intent is recorded and the runner is asked to
 *    stop, but the slot stays occupied until an exit proof arrives (RP-Q12). This
 *    is *waiting on hardware*, and the screen must say so instead of claiming the
 *    order is cancelled — a queued-but-not-yet-stopped process is exactly the
 *    thing that shows up in a review as "but the tests ran after I cancelled".
 * 3. **There was no run at all.** The order itself is cancelled; nothing to wait
 *    for.
 *
 * Four rules follow:
 *
 * - **The reason is required.** A cancellation without a reason is an unexplained
 *   hole in the order's history; the API refuses it and this form refuses it
 *   first, in the same words.
 * - **A cancel happens once.** The click is guarded by a ref, not only by React
 *   state (two clicks in the same tick both see `busy === false`), and the command
 *   key is minted per attempt and kept across retries, so a retry replays the
 *   recorded intent instead of writing a second one.
 * - **Repeats are shown as repeats.** The server answers a second press with the
 *   same `requestId` and `alreadyRequested: true`. The screen says "already asked"
 *   and never stacks a second result block.
 * - **This screen never guesses the outcome.** After the request lands, what
 *   follows depends on a machine that may be off. The page is told to refetch and
 *   the request record (RP-Q12's exit proof, RP-Q06's held state) is what changes
 *   later — not a timer in the browser.
 */
import { useRef, useState, type ReactElement } from "react";

import { ApiRequestError, DEFAULT_BASE_PREFIX, toDisplayMessage,
  toStaticMessage,
} from "../lib/http.ts";
import type { ShellRoute } from "../shell.tsx";

/** Matches the server's `CANCEL_PERMISSION` (RP-Q05). */
export const CANCEL_PERMISSION = "workOrder.dispatch" as const;

/**
 * What the server calls the three landing places. Mirrors `CANCEL_DISPOSITIONS`.
 *
 * Exported so the detail page can render the same vocabulary without having to
 * hold a second copy of the list.
 */
export const CANCEL_DISPOSITIONS = [
  "canceled-unclaimed",
  "stop-requested",
  "canceled-without-run",
] as const;

export type CancelDisposition = (typeof CANCEL_DISPOSITIONS)[number];

export const CANCEL_DISPOSITION_LABELS: Readonly<Record<CancelDisposition, string>> = {
  "canceled-unclaimed": "排队未领取，已直接取消",
  "stop-requested": "停止请求已受理，等待退出确认",
  "canceled-without-run": "工单已取消（没有运行中的执行）",
};

/** The states a cancel may be issued from. Mirrors what the server accepts. */
export const CANCELABLE_STATES = [
  "draft",
  "ready",
  "queued",
  "running",
  "waiting_input",
  "blocked",
  "failed",
] as const;

/** States where the order is already finished and there is nothing to cancel. */
export const CLOSED_STATES = ["done", "canceled"] as const;

/** The order is already stopping; a second request only adds a repeat counter. */
export const CANCELING_STATE = "canceling" as const;

/** Matches the server's `MAX_CANCEL_REASON_LENGTH`. */
export const MAX_CANCEL_REASON_LENGTH = 500;

/** Refetch key for the order detail once a cancel lands. */
export const CANCEL_QUERY_KEY = ["work-orders", "detail"] as const;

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

/** What CancelAction needs to know about the order. */
export interface CancelableOrder {
  readonly id: string;
  readonly key?: string | null;
  readonly state: string;
  /** The version the caller read, for the compare-and-set. */
  readonly version: number;
  /** True for a manual order; the wording differs because a person is doing it. */
  readonly mode?: string | null;
}

/** The run that would have to be stopped, if there is one. */
export interface CancelableRun {
  readonly runId: string;
  readonly state: string;
  /** When the stop was already asked for; `null` before the request lands. */
  readonly stopRequestedAt?: string | null;
}

export interface CancelOrderFacts {
  readonly order: CancelableOrder;
  /** The active run, when one exists. */
  readonly run?: CancelableRun | null;
  /** How many dependencies already point at this order, for the warning. */
  readonly dependents?: number;
}

export interface CancelAvailability {
  /** True only when a cancel may be issued. */
  readonly cancelable: boolean;
  /** Why not, in sentences the reader can act on. Empty when cancelable. */
  readonly blockers: readonly string[];
  /** True when the blocker is a permission, so the sentence can name it. */
  readonly forbidden: boolean;
  /** True when this press would only bump a repeat counter. */
  readonly alreadyAsked: boolean;
}

/**
 * Decide whether the button applies, and say why when it does not.
 *
 * Exported so the order detail page renders the same sentences without deriving
 * "cancelable" a second time.
 */
export function cancelAvailability(
  facts: CancelOrderFacts,
  allowed: boolean,
): CancelAvailability {
  const blockers: string[] = [];
  let forbidden = false;
  const { order } = facts;

  if (!allowed) {
    blockers.push(
      "你没有 workOrder.dispatch 权限，可以查看取消条件，但不能请求取消。",
    );
    forbidden = true;
  }

  const alreadyAsked = order.state === CANCELING_STATE || facts.run?.state === "stopping";

  if ((CLOSED_STATES as readonly string[]).includes(order.state)) {
    blockers.push(
      order.state === "done"
        ? "工单已经完成，没有可以取消的执行。"
        : "工单已经取消过了。",
    );
  } else if (order.state === CANCELING_STATE) {
    // Not a blocker for the *fact* of cancelling, but it is a blocker for
    // "pressing this does something new" — so the button stays enabled and the
    // sentence says the press only records that you asked again.
    blockers.push("这张工单已经在取消流程里；再按一次只会记下你又一次请求，不会产生第二条取消记录。");
  } else if (!(CANCELABLE_STATES as readonly string[]).includes(order.state)) {
    blockers.push(`这张工单当前是 ${ORDER_STATE_LABELS[order.state] ?? order.state}，不在可取消的状态里。`);
  }

  // A press on an already-cancelling order is legal — it records that you asked
  // again — so the "already in the flow" sentence is not a blocker for enabling
  // the button. Closed orders and everything else are.
  const blocked = (CLOSED_STATES as readonly string[]).includes(order.state)
    ? true
    : order.state === CANCELING_STATE
      ? false
      : blockers.length > 0;

  return { cancelable: !blocked && !forbidden, blockers, forbidden, alreadyAsked };
}

/** One line of what will happen to the machine, phrased for the run that exists. */
export interface CancelConsequence {
  readonly headline: string;
  readonly detail: string;
  readonly waitsForMachine: boolean;
}

/**
 * What pressing cancel will actually do, before it is pressed.
 *
 * The three cases come from the state of the run, not from the state of the order:
 * an order marked `canceling` with a run in `stopping` is waiting on hardware;
 * a `queued` run is a queue entry that can be dropped; no run at all is just the
 * order.
 */
export function cancelConsequence(facts: CancelOrderFacts): CancelConsequence {
  const run = facts.run ?? null;
  if (run === null) {
    return {
      headline: "这张工单现在没有执行中的运行，取消会直接关闭工单。",
      detail:
        facts.order.mode === "manual"
          ? "人工工单取消后不会再出现在任何人的待办里；已上传的证据仍保留在历史中。"
          : "没有运行意味着没有机器在用这张工单；取消只是把它移出后续排期。",
      waitsForMachine: false,
    };
  }
  if (run.state === "queued") {
    return {
      headline: "这条运行还在排队、没有被领取，取消会把它从队列里拿掉。",
      detail: "没有任何机器在执行它，所以取消立即生效，不需要等待退出确认。",
      waitsForMachine: false,
    };
  }
  return {
    headline: "这台机器上有一次执行正在进行，取消会请求它停止。",
    detail:
      "停止请求发出后，槽位仍被占用，直到运行方交回退出证明（RP-Q12）。在此之前工单显示「取消中」，" +
      "已经跑出来的输出也可能还在路上——它们会进历史，但不会把工单推回完成。",
    waitsForMachine: true,
  };
}

export interface CancelRequest {
  readonly expectedVersion: number;
  readonly reason: string;
  readonly commandKey: string;
}

export interface CancelResponse {
  readonly requestId: string;
  readonly workOrderId: string;
  readonly disposition: CancelDisposition;
  readonly runId: string | null;
  readonly runState: string | null;
  readonly workOrderState: string;
  readonly workOrderVersion: number;
  readonly leaseReleased: boolean;
  readonly attempts: number;
  readonly alreadyRequested: boolean;
  readonly replayed: boolean;
  readonly requestedAt: string;
}

export type CancelTransport = (
  orderId: string,
  request: CancelRequest,
) => Promise<CancelResponse>;

export interface CancelFailure {
  readonly message: string;
  readonly kind:
    | "forbidden"
    | "conflict"
    | "invalid"
    | "stale"
    | "offline"
    | "server"
    | "unknown";
  /** True when the page must re-read the order rather than retry blindly. */
  readonly reloadRequired: boolean;
  readonly retryable: boolean;
}

/**
 * What the operator is told once the request lands.
 *
 * `waiting` is the load-bearing flag: RP-Q12's exit proof is what finishes the
 * job, so a waiting result must never be rendered as "cancelled".
 */
export function describeCancelOutcome(response: CancelResponse): {
  label: string;
  waiting: boolean;
  finished: boolean;
  repeats: number;
} {
  const label = CANCEL_DISPOSITION_LABELS[response.disposition];
  const waiting = response.disposition === "stop-requested";
  const finished = !waiting;
  return { label, waiting, finished, repeats: Math.max(0, response.attempts - 1) };
}

/** The sentence shown under the result block. */
export function canceledNotice(response: CancelResponse): string {
  const outcome = describeCancelOutcome(response);
  if (response.alreadyRequested) {
    const times = outcome.repeats === 0 ? "" : `（这是第 ${response.attempts} 次请求）`;
    return `这张工单已经在取消流程里，本次没有产生新的取消记录${times}。${outcome.label}。`;
  }
  if (outcome.waiting) {
    return `${outcome.label}：运行 ${response.runId ?? "（未知）"} 仍在占用槽位，等到退出证明才会真正结束。`;
  }
  return `${outcome.label}。`;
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

/** Why the reason box is not acceptable yet, or `null`. */
export function reasonProblem(reason: string): string | null {
  const trimmed = reason.trim();
  if (trimmed === "") return "取消必须写明理由：这条理由会留在工单历史里，给后来的人看。";
  if (trimmed.length > MAX_CANCEL_REASON_LENGTH) {
    return `理由最多 ${MAX_CANCEL_REASON_LENGTH} 字，当前 ${trimmed.length} 字。`;
  }
  return null;
}

export function classifyCancelFailure(error: unknown): CancelFailure {
  if (!(error instanceof ApiRequestError)) {
    return {
      message: "取消请求失败，请稍后重试。",
      kind: "unknown",
      reloadRequired: false,
      retryable: false,
    };
  }
  if (error.kind === "network" || error.kind === "timeout" || error.kind === "unavailable") {
    return {
      message:
        error.kind === "timeout"
          ? "请求超时，这次取消是否已记录不确定；用同一次提交重试会拿回原记录，不会多出一条。"
          : "网络不可达，这次取消是否已记录不确定；恢复后可以原样重试，同一次提交不会多出一条。",
      kind: "offline",
      reloadRequired: true,
      retryable: true,
    };
  }
  if (error.code === "STALE_VERSION") {
    return {
      message: "工单在你打开之后被改过，取消没有提交；请刷新后按最新状态再决定。",
      kind: "stale",
      reloadRequired: true,
      retryable: false,
    };
  }
  if (error.code === "CONFLICT") {
    // "already cancelled", "already done" and "already stopping" all arrive here.
    return {
      message: `取消被拒绝：${error.message}`,
      kind: "conflict",
      reloadRequired: true,
      retryable: false,
    };
  }
  if (error.code === "VALIDATION_FAILED") {
    return { message: error.message, kind: "invalid", reloadRequired: false, retryable: false };
  }
  if (error.code === "FORBIDDEN" || error.kind === "forbidden") {
    return { message: error.message, kind: "forbidden", reloadRequired: false, retryable: false };
  }
  if (error.kind === "server" || error.status >= 500) {
    return {
      message: "服务暂时不可用，取消没有提交；稍后可以重试。",
      kind: "server",
      reloadRequired: false,
      retryable: true,
    };
  }
  return {
    message: toDisplayMessage(error),
    kind: "unknown",
    reloadRequired: false,
    retryable: false,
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

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertProjectId(projectId: string): string {
  const trimmed = projectId.trim();
  if (!UUID_PATTERN.test(trimmed)) throw new TypeError("cancel transport needs a project uuid");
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

function asDisposition(value: unknown): CancelDisposition {
  return (CANCEL_DISPOSITIONS as readonly string[]).includes(value as string)
    ? (value as CancelDisposition)
    : "stop-requested";
}

/**
 * POST /projects/{projectId}/work-orders/{workOrderId}/cancel
 *
 * The project id is in the path because the command is project-scoped; the order
 * id alone would let a stale page cancel a same-numbered order in another project.
 */
export function createCancelTransport(options: {
  projectId: string;
  basePrefix?: string;
  fetch?: typeof globalThis.fetch;
  getAccessToken?: () => string | null | undefined;
}): CancelTransport {
  const projectId = assertProjectId(options.projectId);
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  return async function cancel(orderId, request) {
    const trimmed = orderId.trim();
    if (trimmed === "") throw new TypeError("cancel transport needs a work order id");
    const url =
      `${basePrefix}/projects/${encodeURIComponent(projectId)}` +
      `/work-orders/${encodeURIComponent(trimmed)}/cancel`;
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
    const requestId = asString(result.requestId);
    if (requestId === "") {
      throw new ApiRequestError({
        code: "INTERNAL",
        status: 500,
        kind: "server",
        message: "服务端没有返回取消记录 id；这次取消的结果不确定，请刷新后看工单状态。",
        requestId: headerRequestId,
        retryable: false,
      });
    }
    return {
      requestId,
      workOrderId: asString(result.workOrderId, trimmed),
      disposition: asDisposition(result.disposition),
      runId: typeof result.runId === "string" ? result.runId : null,
      runState: typeof result.runState === "string" ? result.runState : null,
      workOrderState: asString(result.workOrderState, CANCELING_STATE),
      workOrderVersion:
        typeof result.version === "number"
          ? result.version
          : typeof result.workOrderVersion === "number"
            ? result.workOrderVersion
            : 0,
      leaseReleased: result.leaseReleased === true,
      attempts: typeof result.attempts === "number" ? result.attempts : 1,
      alreadyRequested: result.alreadyRequested === true,
      replayed: result.replayed === true,
      requestedAt: asString(result.requestedAt, ""),
    };
  };
}

export function mintCancelKey(prefix = "cancel"): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID();
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface CancelActionProps {
  /** Everything the consequence block shows and the request needs. */
  readonly facts: CancelOrderFacts;
  /** Server-derived: the caller holds `workOrder.dispatch`. */
  readonly allowed: boolean;
  /** Optional transport; `createCancelTransport` when omitted and a projectId is given. */
  readonly cancel?: CancelTransport;
  readonly projectId?: string;
  readonly basePrefix?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly getAccessToken?: () => string | null | undefined;
  /** Called with the accepted response so the page can refetch the order. */
  readonly onChanged?: (response: CancelResponse) => void;
  /** Called when the page must re-read the order (stale, conflict, ambiguity). */
  readonly onReload?: () => void;
}

export function CancelAction(props: CancelActionProps): ReactElement {
  const { facts, allowed } = props;
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<CancelFailure | null>(null);
  const [landed, setLanded] = useState<CancelResponse | null>(null);
  // A ref, not state: two clicks in the same tick both see `busy === false` when
  // the guard is a state flag, and a double cancel writes two intents.
  const inFlight = useRef(false);
  // Minted per attempt and kept across retries, so a network retry replays the
  // recorded intent instead of writing a second one.
  const commandKey = useRef<string | null>(null);

  const availability = cancelAvailability(facts, allowed);
  const consequence = cancelConsequence(facts);
  const outcome = landed === null ? null : describeCancelOutcome(landed);
  const transport =
    props.cancel ??
    (props.projectId === undefined
      ? null
      : createCancelTransport({
          projectId: props.projectId,
          ...(props.basePrefix === undefined ? {} : { basePrefix: props.basePrefix }),
          ...(props.fetch === undefined ? {} : { fetch: props.fetch }),
          ...(props.getAccessToken === undefined ? {} : { getAccessToken: props.getAccessToken }),
        }));

  const problem = reasonProblem(reason);
  // Once a request has landed in this session the form is finished: the page is
  // about to refetch, and re-rendering the reason box would invite a second intent
  // under a new command key. The result block above is the answer from here on.
  const formOpen = availability.cancelable && landed === null;
  const enabled =
    availability.cancelable && confirmed && !busy && problem === null && transport !== null;

  const submit = async () => {
    if (!enabled || transport === null) return;
    if (inFlight.current) return;
    inFlight.current = true;
    commandKey.current ??= mintCancelKey();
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
      setConfirmed(false);
      setReason("");
      props.onChanged?.(response);
    } catch (error) {
      const classified = classifyCancelFailure(error);
      setFailure(classified);
      if (classified.reloadRequired) props.onReload?.();
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const title =
    facts.order.key === undefined || facts.order.key === null
      ? "取消这张工单"
      : `取消工单 ${facts.order.key}`;

  return (
    <section className="cancel-action" aria-labelledby="cancel-action-title">
      <h2 id="cancel-action-title">{title}</h2>

      {/* ---------------------------------------------- what is being stopped */}
      <div
        className={`cancel-consequence${consequence.waitsForMachine ? " cancel-consequence--waits" : ""}`}
        role="note"
      >
        <p className="cancel-consequence__headline">{consequence.headline}</p>
        <p className="cancel-consequence__detail">{consequence.detail}</p>
        {consequence.waitsForMachine ? (
          <p className="cancel-consequence__waiting">
            这一步要等机器回话：取消请求不会立刻把工单变成「已取消」。
          </p>
        ) : null}
      </div>

      {availability.blockers.length > 0 ? (
        <ul className="cancel-action__blockers" role="list">
          {availability.blockers.map((blocker) => (
            <li key={blocker}>{blocker}</li>
          ))}
        </ul>
      ) : null}

      {/* ------------------------------------------------------- the result */}
      {landed !== null && outcome !== null ? (
        <div
          className={`cancel-result${outcome.waiting ? " cancel-result--waiting" : " cancel-result--finished"}`}
          role="status"
          aria-live="polite"
        >
          <p className="cancel-result__label">
            {outcome.waiting ? "停止中：" : "已取消："}
            {CANCEL_DISPOSITION_LABELS[landed.disposition]}
          </p>
          <p className="cancel-result__notice">{canceledNotice(landed)}</p>
          <dl className="cancel-result__facts">
            <dt>取消记录</dt>
            <dd>{landed.requestId}</dd>
            <dt>原状态</dt>
            <dd>{ORDER_STATE_LABELS[facts.order.state] ?? facts.order.state}</dd>
            {landed.runId === null ? null : (
              <>
                <dt>运行</dt>
                <dd>
                  {landed.runId}
                  {landed.runState === null
                    ? ""
                    : `（${ORDER_STATE_LABELS[landed.runState] ?? landed.runState}）`}
                </dd>
              </>
            )}
            <dt>槽位</dt>
            <dd>
              {landed.leaseReleased
                ? "已释放"
                : "仍被占用，等退出证明；在此之前同一台机器上不会接新活"}
            </dd>
            <dt>提交时间</dt>
            <dd>{formatRequestedAt(landed.requestedAt)}</dd>
          </dl>
          {landed.replayed ? (
            <p className="cancel-result__replay">这次是重试回放，服务端没有写第二条记录。</p>
          ) : null}
        </div>
      ) : null}

      {/* --------------------------------------------------------- the failure */}
      {failure !== null ? (
        <div className="cancel-action__failure" role="alert">
          <p>{failure.message}</p>
          {failure.reloadRequired ? (
            <p className="cancel-action__reload">
              页面上的状态可能已经过时，请刷新后再看一次工单。
            </p>
          ) : null}
        </div>
      ) : null}

      {/* ------------------------------------------------------------ the form */}
      {formOpen ? (
        <form
          className="cancel-action__form"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <label htmlFor="cancel-reason">取消理由</label>
          <textarea
            id="cancel-reason"
            name="reason"
            value={reason}
            rows={3}
            maxLength={MAX_CANCEL_REASON_LENGTH}
            aria-describedby={problem === null ? "cancel-reason-hint" : "cancel-reason-problem"}
            aria-invalid={problem !== null}
            onChange={(event) => setReason(event.target.value)}
            disabled={busy}
          />
          <p id="cancel-reason-hint" className="cancel-action__hint">
            理由会留在工单历史里。{MAX_CANCEL_REASON_LENGTH} 字以内。
          </p>
          {problem === null ? null : (
            <p id="cancel-reason-problem" className="cancel-action__problem" role="alert">
              {problem}
            </p>
          )}

          <label className="cancel-action__confirm">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(event) => setConfirmed(event.target.checked)}
              disabled={busy}
            />
            我明白这会中断当前执行，且不会立刻结束
          </label>

          <button type="submit" disabled={!enabled}>
            {busy
              ? "正在提交取消请求…"
              : consequence.waitsForMachine
                ? "请求停止这次执行"
                : "取消这张工单"}
          </button>
        </form>
      ) : null}

      {formOpen || landed !== null ? null : (
        <p className="cancel-action__closed">
          现在不需要也不能发出取消请求；上面的说明写的是原因。
        </p>
      )}
    </section>
  );
}

export function createCancelRoute(
  options: CancelActionProps & { path?: string; label?: string; order?: number },
): ShellRoute {
  const {
    path = "/work-orders/:workOrderId/cancel",
    label = "取消工单",
    order = 8,
    ...props
  } = options;
  return { path, label, order, element: <CancelAction {...props} /> };
}
