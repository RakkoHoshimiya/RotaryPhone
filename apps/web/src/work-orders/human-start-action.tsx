/**
 * Starting a manual work order from the order screen.
 *
 * A manual order is worked by a person, so "start" is not a dispatch decision and
 * not a queue operation: it is the person picking the work up. That framing gives
 * this screen four rules.
 *
 * 1. **Only a manual order that is ready can be started.** An agent order is
 *    started by the coordinator after it is claimed from the queue — a button here
 *    would let a human jump the queue and bypass the claim. A manual order in any
 *    other state is either already running or not published yet. Both are shown as
 *    an explanation, not as a disabled button with no reason.
 * 2. **A start happens once.** The click is guarded by a ref, not only by React
 *    state (state updates are asynchronous, so two fast clicks both pass the
 *    check). The command key is minted once per attempt and kept across retries,
 *    so a network retry replays the recorded start instead of producing a second
 *    one.
 * 3. **409 means "somebody else started it".** That is not an error to retry; it
 *    is the page being out of date. The screen asks the caller to reload and says
 *    what the order looks like now instead of offering the button again.
 * 4. **The real start time comes from the server.** We never show the local clock
 *    as "started at" — the server records the instant inside the same transaction
 *    as the state change, and the response carries it.
 */
import { useRef, useState, type ReactElement } from "react";

import { ApiRequestError, DEFAULT_BASE_PREFIX, toDisplayMessage,
  toStaticMessage,
} from "../lib/http.ts";
import type { ShellRoute } from "../shell.tsx";

/** Matches the server's `HUMAN_START_PERMISSION` (RP-W10). */
export const HUMAN_START_PERMISSION = "workOrder.human" as const;

/** The only state a human may pick up from. Mirrors `HUMAN_STARTABLE_STATES`. */
export const STARTABLE_STATES = ["ready"] as const;

/** What the order looks like after a successful start. */
export const STARTED_STATE = "running" as const;

/**
 * The database value for "a person works this".
 *
 * The plan says `mode=human`; the column stores `manual` (see
 * `work_orders_mode_known` in `030-work-orders.sql`). The wire value is the
 * column's, so the UI compares against `manual` and the label says 人工.
 */
export const MANUAL_MODE = "manual" as const;

/** Matches the server's `MAX_HUMAN_START_NOTE_LENGTH`. */
export const MAX_START_NOTE_LENGTH = 500;

/** Refetch key for the order detail once a start lands. */
export const HUMAN_START_QUERY_KEY = ["work-orders", "detail"] as const;

export const MODE_LABELS: Readonly<Record<string, string>> = {
  agent: "自动执行",
  manual: "人工执行",
};

/** What the button needs to know about the order. */
export interface StartableOrder {
  readonly id: string;
  /** One of `agent` | `manual`. */
  readonly mode: string;
  readonly state: string;
  /** The version the caller read, for the compare-and-set. */
  readonly version: number;
  readonly key?: string | null;
}

export interface StartAvailability {
  /** True only for a manual order in a startable state, when the caller may act. */
  readonly startable: boolean;
  /** Why not, in one sentence the reader can act on. `null` when startable. */
  readonly reason: string | null;
  /** True when the blocker is a permission, so the sentence can name the capability. */
  readonly forbidden: boolean;
}

export interface HumanStartRequest {
  readonly expectedVersion: number;
  readonly note?: string;
  readonly commandKey: string;
}

export interface HumanStartResponse {
  readonly workOrderId: string;
  readonly fromState: string;
  readonly toState: string;
  readonly version: number;
  readonly startedAt: string;
  readonly startedBy: string;
  /** True when the server replayed a recorded start rather than executing one. */
  readonly replayed: boolean;
}

export type HumanStartTransport = (request: HumanStartRequest) => Promise<HumanStartResponse>;

export interface HumanStartFailure {
  readonly message: string;
  readonly kind: "forbidden" | "conflict" | "invalid" | "stale" | "offline" | "server" | "unknown";
  /** True when the order is no longer startable: the page must reload, not retry. */
  readonly reloadRequired: boolean;
  readonly retryable: boolean;
}

/**
 * Decide whether the button applies, and say why when it does not.
 *
 * Exported so the order detail page can render the same sentence without
 * re-deriving what "startable" means.
 */
export function startAvailability(order: StartableOrder, canStart: boolean): StartAvailability {
  if (order.mode !== MANUAL_MODE) {
    return {
      startable: false,
      reason: `这张工单是${MODE_LABELS[order.mode] ?? order.mode}，由协调者从队列领取后自动开始；人工入口只服务人工工单。`,
      forbidden: false,
    };
  }
  if (!(STARTABLE_STATES as readonly string[]).includes(order.state)) {
    return {
      startable: false,
      reason: describeStateBlocker(order.state),
      forbidden: false,
    };
  }
  if (!canStart) {
    return {
      startable: false,
      reason: `开始人工工单需要 ${HUMAN_START_PERMISSION} 权限，当前账号没有。`,
      forbidden: true,
    };
  }
  return { startable: true, reason: null, forbidden: false };
}

function describeStateBlocker(state: string): string {
  if (state === STARTED_STATE) return "这张工单已经开始，页面上显示的是当时的开始时间。";
  if (state === "draft") return "工单还是草稿，发布之后才能开始。";
  if (state === "queued") return "工单在队列里等待派工；人工工单不会进入队列。";
  if (state === "review") return "工单已经提交评审，不再需要开始。";
  if (state === "done" || state === "canceled") return `工单已经结束（${state === "done" ? "已完成" : "已取消"}）。`;
  if (state === "blocked" || state === "failed") return "工单当前受阻或失败；先恢复（resume）再开始。";
  return `工单当前状态是 ${state}，不能从这里开始。`;
}

/** A note is optional; the only rule is the server's length cap. */
export function validateStartNote(note: string): string | null {
  if (note.trim().length > MAX_START_NOTE_LENGTH) {
    return `说明最多 ${MAX_START_NOTE_LENGTH} 字，当前 ${note.trim().length} 字。`;
  }
  return null;
}

/** The line shown once a start has landed. */
export function startedNotice(response: HumanStartResponse): string {
  const when = formatStartTime(response.startedAt);
  const who = response.startedBy === "" ? "你" : response.startedBy;
  return response.replayed
    ? `这张工单已经由 ${who} 于 ${when} 开始过；本次提交是重复回放，没有产生第二次开始。`
    : `已由 ${who} 于 ${when} 开始，状态为${describeRunning(response.toState)}。`;
}

function describeRunning(state: string): string {
  return state === STARTED_STATE ? "运行中" : state;
}

/**
 * Render an ISO instant for the operator.
 *
 * Falls back to the raw string rather than inventing a time: showing a made-up
 * clock next to "started at" is worse than showing the value we were given.
 */
export function formatStartTime(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso === "" ? "未知时间" : iso;
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ` +
    `${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`
  );
}

export function classifyStartFailure(error: unknown): HumanStartFailure {
  if (!(error instanceof ApiRequestError)) {
    return {
      message: "开始失败，请稍后重试。",
      kind: "unknown",
      reloadRequired: false,
      retryable: false,
    };
  }
  if (error.kind === "network" || error.kind === "timeout" || error.kind === "unavailable") {
    return {
      message:
        error.kind === "timeout"
          ? "请求超时，工单是否已开始不确定；请刷新工单详情确认后再决定是否重试。"
          : "网络不可达，工单是否已开始不确定；请刷新工单详情确认后再决定是否重试。",
      kind: "offline",
      // A start is a state change: after an ambiguous failure, retrying blindly can
      // only be safe because the command key makes it a replay — but the operator
      // still needs the page to agree with the server, so we ask for a reload.
      reloadRequired: true,
      retryable: true,
    };
  }
  if (error.code === "STALE_VERSION") {
    return {
      // "reloaded" would be a lie: this module cannot reload the page itself, it
      // can only ask the caller to. Say what happened and what to do next.
      message: "工单在你打开之后被改过，开始没有提交；请刷新后按最新状态再决定。",
      kind: "stale",
      reloadRequired: true,
      retryable: false,
    };
  }
  if (error.code === "CONFLICT") {
    return {
      message: `工单当前不能从这个入口开始：${error.message}`,
      kind: "conflict",
      reloadRequired: true,
      retryable: false,
    };
  }
  if (error.code === "FORBIDDEN" || error.kind === "forbidden") {
    return { message: error.message, kind: "forbidden", reloadRequired: false, retryable: false };
  }
  if (error.code === "DEPENDENCY_NOT_READY") {
    return {
      message: `前置工单还没完成：${error.message}`,
      kind: "conflict",
      reloadRequired: false,
      retryable: false,
    };
  }
  if (error.kind === "server" || error.status >= 500) {
    return {
      message: "服务暂时不可用，开始没有提交；稍后可以重试。",
      kind: "server",
      reloadRequired: false,
      retryable: true,
    };
  }
  return { message: toDisplayMessage(error), kind: "unknown", reloadRequired: false, retryable: false };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertProjectId(projectId: string): string {
  const trimmed = projectId.trim();
  if (!UUID_PATTERN.test(trimmed)) throw new TypeError("human-start transport needs a project uuid");
  return trimmed;
}

function assertWorkOrderId(workOrderId: string): string {
  const trimmed = workOrderId.trim();
  if (trimmed === "") throw new TypeError("human-start transport needs a work order id");
  return trimmed;
}

function authHeaders(token: string | null | undefined, json: boolean): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (json) headers["content-type"] = "application/json";
  if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;
  return headers;
}

function statusKind(status: number): "unauthenticated" | "forbidden" | "conflict" | "invalid" | "server" | "unknown" {
  if (status === 401) return "unauthenticated";
  if (status === 403 || status === 404) return "forbidden";
  if (status === 409) return "conflict";
  if (status === 422) return "invalid";
  if (status >= 500) return "server";
  return "unknown";
}

/**
 * POST /projects/{projectId}/work-orders/{workOrderId}/human-start
 *
 * The project id is part of the path because every command in this API is scoped
 * to a project; the order id alone would let a stale page start a same-numbered
 * order in another project.
 */
export function createHumanStartTransport(options: {
  projectId: string;
  workOrderId: string;
  basePrefix?: string;
  fetch?: typeof globalThis.fetch;
  getAccessToken?: () => string | null | undefined;
}): HumanStartTransport {
  const projectId = assertProjectId(options.projectId);
  const workOrderId = assertWorkOrderId(options.workOrderId);
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const url =
    `${basePrefix}/projects/${encodeURIComponent(projectId)}` +
    `/work-orders/${encodeURIComponent(workOrderId)}/human-start`;

  return async function start(request) {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: authHeaders(options.getAccessToken?.(), true),
      credentials: "same-origin",
      body: JSON.stringify({
        expectedVersion: request.expectedVersion,
        commandKey: request.commandKey,
        ...(request.note === undefined || request.note.trim() === "" ? {} : { note: request.note.trim() }),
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
    const toState = typeof result.toState === "string" ? result.toState : STARTED_STATE;
    return {
      workOrderId: typeof result.workOrderId === "string" ? result.workOrderId : workOrderId,
      fromState: typeof result.fromState === "string" ? result.fromState : "",
      toState,
      version: typeof result.version === "number" ? result.version : 0,
      startedAt: typeof result.startedAt === "string" ? result.startedAt : "",
      startedBy: typeof result.startedBy === "string" ? result.startedBy : "",
      replayed: result.replayed === true,
    };
  };
}

export function mintStartKey(prefix = "start"): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID();
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface HumanStartActionProps {
  /** The order as the detail page sees it. */
  readonly workOrder: StartableOrder;
  /** Server-derived: the caller holds `workOrder.human`. */
  readonly canStart: boolean;
  /** Optional transport; `createHumanStartTransport` when omitted and a projectId is given. */
  readonly start?: HumanStartTransport;
  readonly projectId?: string;
  readonly basePrefix?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly getAccessToken?: () => string | null | undefined;
  /** Called after a start lands, so the page can refetch the order. */
  readonly onChanged?: (response: HumanStartResponse) => void;
  /** Called when the page must reload the order (stale, conflict, ambiguity). */
  readonly onReload?: () => void;
  /** The start the page already knows about, if any. */
  readonly startedAt?: string | null;
}

export function HumanStartAction(props: HumanStartActionProps): ReactElement {
  const { workOrder, canStart } = props;
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<HumanStartFailure | null>(null);
  const [landed, setLanded] = useState<HumanStartResponse | null>(null);
  // A ref, not state: two clicks in the same tick both see `busy === false` if the
  // guard is a state flag, and a double start is exactly what this screen prevents.
  const inFlight = useRef(false);
  // Minted per attempt and kept across retries, so a retried request replays the
  // recorded start instead of asking for a second one.
  const commandKey = useRef<string | null>(null);

  const availability = startAvailability(workOrder, canStart);
  const alreadyRunning = landed === null && workOrder.state === STARTED_STATE;
  const transport =
    props.start ??
    (props.projectId === undefined
      ? null
      : createHumanStartTransport({
          projectId: props.projectId,
          workOrderId: workOrder.id,
          ...(props.basePrefix === undefined ? {} : { basePrefix: props.basePrefix }),
          ...(props.fetch === undefined ? {} : { fetch: props.fetch }),
          ...(props.getAccessToken === undefined ? {} : { getAccessToken: props.getAccessToken }),
        }));

  const noteError = validateStartNote(note);
  const enabled = availability.startable && !busy && noteError === null && transport !== null;

  const submit = async () => {
    if (!enabled || transport === null) return;
    if (inFlight.current) return;
    inFlight.current = true;
    commandKey.current ??= mintStartKey();
    setBusy(true);
    setFailure(null);
    try {
      const response = await transport({
        expectedVersion: workOrder.version,
        commandKey: commandKey.current,
        ...(note.trim() === "" ? {} : { note: note.trim() }),
      });
      setLanded(response);
      // The attempt succeeded: a later attempt is a new intent, not a retry.
      commandKey.current = null;
      props.onChanged?.(response);
    } catch (error) {
      const classified = classifyStartFailure(error);
      setFailure(classified);
      if (classified.reloadRequired) {
        // Drop the key: the page is about to show a different reality, so the next
        // click is a fresh decision rather than a replay of this one.
        commandKey.current = null;
        props.onReload?.();
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const running = landed !== null || alreadyRunning;
  const runningFrom = landed?.startedAt ?? props.startedAt ?? null;

  return (
    <section className="human-start" aria-labelledby="human-start-heading" data-testid="human-start">
      <header className="human-start-header">
        <h2 id="human-start-heading">开始人工工单</h2>
        <p className="human-start-mode" data-testid="human-start-mode">
          {MODE_LABELS[workOrder.mode] ?? workOrder.mode} · 状态{" "}
          <span data-testid="human-start-state">{landed?.toState ?? workOrder.state}</span>
        </p>
      </header>

      {running ? (
        <div className="human-start-running" data-testid="human-start-running">
          <p data-testid="human-start-notice">
            {landed === null
              ? "这张工单已经开始，正在由人执行。"
              : startedNotice(landed)}
          </p>
          {runningFrom === null ? null : (
            <dl className="human-start-facts" data-testid="human-start-facts">
              <dt>开始时间</dt>
              <dd data-testid="human-start-started-at">{formatStartTime(runningFrom)}</dd>
              {landed === null ? null : (
                <>
                  <dt>开始人</dt>
                  <dd data-testid="human-start-started-by">{landed.startedBy}</dd>
                </>
              )}
            </dl>
          )}
          <p className="human-start-hint">
            进度请在「人工进度」里记录；提交成果由「人工提交」完成。开始之后不再提供开始入口。
          </p>
        </div>
      ) : (
        <>
          <p className="human-start-effect" data-testid="human-start-effect">
            开始会把工单从 <strong>{workOrder.state}</strong> 推到{" "}
            <strong>{STARTED_STATE}</strong>，并记录真实的开始时间与开始时看到的发布修订。
            开始之后进度与成果分别在别处记录，这里不会改变评审或签署。
          </p>

          <label className="human-start-note">
            <span>说明（可选）</span>
            <textarea
              data-testid="human-start-note"
              value={note}
              rows={2}
              maxLength={MAX_START_NOTE_LENGTH * 2}
              onChange={(event) => setNote(event.target.value)}
              placeholder="例如：今天下午开始处理"
            />
          </label>
          <p className="human-start-count" data-testid="human-start-count">
            {note.trim().length} / {MAX_START_NOTE_LENGTH}
          </p>

          <div className="human-start-actions">
            <button
              type="button"
              data-testid="human-start-submit"
              disabled={!enabled}
              title={availability.reason ?? noteError ?? undefined}
              onClick={() => void submit()}
            >
              {busy ? "正在开始…" : "开始工单"}
            </button>
          </div>

          {availability.reason === null || running ? null : (
            <p className="human-start-refusal" data-testid="human-start-refusal">
              {availability.reason}
            </p>
          )}

          {noteError === null ? null : (
            <p className="human-start-refusal" data-testid="human-start-note-error">
              {noteError}
            </p>
          )}

          {transport === null ? (
            <p className="human-start-refusal" data-testid="human-start-no-transport">
              没有可用的提交通道：请从项目页打开这张工单。
            </p>
          ) : null}
        </>
      )}

      {failure === null ? null : (
        <div className="human-start-failure" data-testid="human-start-failure" role="alert">
          <p data-testid="human-start-failure-message">{failure.message}</p>
          {failure.reloadRequired && props.onReload !== undefined ? (
            <button type="button" data-testid="human-start-reload" onClick={() => props.onReload?.()}>
              重新读取工单
            </button>
          ) : null}
          {failure.retryable && !failure.reloadRequired ? (
            <p className="human-start-hint">可以直接重试：同一个命令键重试只会回放，不会开始两次。</p>
          ) : null}
        </div>
      )}
    </section>
  );
}

export function createHumanStartRoute(
  options: HumanStartActionProps & { path?: string; label?: string; order?: number },
): ShellRoute {
  const {
    path = "/work-orders/:workOrderId/start",
    label = "开始工单",
    order = 6,
    ...props
  } = options;
  return { path, label, order, element: <HumanStartAction {...props} /> };
}
