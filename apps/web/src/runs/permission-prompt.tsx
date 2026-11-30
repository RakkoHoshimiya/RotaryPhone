/**
 * One native permission request, put in front of a person.
 *
 * An agent that wants to run a command or write a file stops and asks. RP-Q09
 * stores that ask, RP-Q10 records the answer and RP-Q11 delivers it. This screen
 * is the human end of that chain, and four rules follow from what it is: an
 * authorisation that a machine will act on.
 *
 * 1. **The ask is shown in full before anything is pressed.** Which instance, which
 *    session, which scope, which summary the agent gave, and when the ask expires.
 *    A person who approves "allow" without seeing the scope has approved a rumour —
 *    and unlike a wrong form field, this one runs code.
 * 2. **Every option is exactly the native one, and it lasts one time.** The buttons
 *    are the harness's own options, in its own order, labelled with what they mean.
 *    There is no "always allow": a permanent approval is an authorisation nobody
 *    re-reads, and RP-Q10 refuses those on the server. If one ever arrives we
 *    disable it here too rather than offer a button that is guaranteed to fail.
 * 3. **Answered is not delivered.** The answer is recorded in the control plane,
 *    then waits for the runner to pick it up and report back. Until a receipt says
 *    `delivered`, the screen says so: 已答复，尚未送达 / 送达未知 / 已送达 are three
 *    different sentences for three different situations, and flattening them to
 *    "done" would tell the operator the agent has moved on when it has not.
 * 4. **A 409 means "your copy was stale", not "try again".** Somebody else answered,
 *    the ask expired, or the order moved. Retrying the same decision would at best
 *    replay and at worst authorise something that is no longer the question, so a
 *    conflict offers "重新读取请求" instead of a retry button.
 */
import { useEffect, useRef, useState, type ReactElement } from "react";

import { isErrorCode } from "@rotaryphone/contracts";

import { ApiRequestError, DEFAULT_BASE_PREFIX, toDisplayMessage } from "../lib/http.ts";
import type { ShellRoute } from "../shell.tsx";

/** The capability a harness must declare before it can ask at all (RP-H01). Mirrors `CAPABILITY_FLAGS`. */
export const APPROVAL_CAPABILITY = "approval.request" as const;

/** Matches the server's `ANSWER_PERMISSION` (RP-Q10). */
export const ANSWER_PERMISSION = "workOrder.dispatch" as const;

/** The one request state a person may answer from. Mirrors `ANSWERABLE_REQUEST_STATES`. */
export const ANSWERABLE_STATES = ["pending"] as const;

/** Every state a permission request can be in. Mirrors `INBOX_REQUEST_STATES`. */
export const REQUEST_STATES = [
  "pending",
  "answered",
  "delivered",
  "unknown",
  "expired",
  "diagnostic",
] as const;

/** Every delivery state an answer can be in. Mirrors `INBOX_DELIVERY_STATES`. */
export const DELIVERY_STATES = ["queued", "delivered", "unknown", "expired"] as const;

/**
 * Decision kinds a native harness may publish.
 *
 * The three widening kinds are listed only to be refused: RP-Q09 never records
 * them and RP-Q10 rejects them, so a widening option reaching this screen means
 * something upstream is wrong and we must not offer it.
 */
export const SAFE_OPTION_KINDS = ["allow", "deny", "deny_and_interrupt"] as const;
export const WIDENING_OPTION_KINDS = [
  "acceptForSession",
  "acceptWithExecpolicyAmendment",
  "applyNetworkPolicyAmendment",
] as const;

/** Matches the server's `MAX_ANSWER_NOTE_LENGTH`. */
export const MAX_ANSWER_NOTE_LENGTH = 500;

/** Refetch key for the run inbox once an answer lands. */
export const INBOX_QUERY_KEY = ["runs", "inbox"] as const;

export const SCOPE_LABELS: Readonly<Record<string, string>> = {
  read: "读取",
  write: "写入文件",
  execute: "执行命令",
  network: "网络访问",
  other: "其他",
};

export const REQUEST_STATE_LABELS: Readonly<Record<string, string>> = {
  pending: "等待答复",
  answered: "已答复",
  delivered: "已送达",
  unknown: "送达未知",
  expired: "已过期",
  diagnostic: "未驱动工单",
};

export const DELIVERY_LABELS: Readonly<Record<string, string>> = {
  queued: "尚未送达",
  delivered: "已送达",
  unknown: "送达未知",
  expired: "未送达即过期",
};

/** One option exactly as the harness published it. */
export interface PermissionOption {
  /** The native option id. This is what the server resolves the answer against. */
  readonly id: string;
  /** The harness's own wording, shown as-is. */
  readonly label: string;
  /** What choosing this option means. */
  readonly kind: string;
}

/** What this screen needs to know about one permission request. */
export interface PermissionRequestFacts {
  readonly requestId: string;
  readonly nativeRequestId: string;
  readonly runId: string;
  readonly workOrderId: string;
  readonly attempt: number;
  /** The native session that asked. Answers for another session are refused (RP-Q11). */
  readonly sessionId: string;
  readonly scope: string;
  readonly summary: string;
  readonly options: readonly PermissionOption[];
  /** One of `REQUEST_STATES`. */
  readonly state: string;
  /** ISO instant after which the ask is void. */
  readonly expiresAt: string;
  /** The order version the page read, for the compare-and-set on answer. */
  readonly workOrderVersion: number;
  readonly workOrderState?: string | null;
  /** Delivery of the answer, when the caller has already fetched it from RP-Q11. */
  readonly deliveryState?: string | null;
}

export interface PromptAvailability {
  /** True only when a person can answer right now. */
  readonly answerable: boolean;
  /** Why not, in sentences the reader can act on. Empty when answerable. */
  readonly blockers: readonly string[];
  /** True when the blocker is a permission, so the sentence can name the capability. */
  readonly forbidden: boolean;
  /** True when the deadline has passed. Separated out so the UI can say "过期" once. */
  readonly expired: boolean;
}

function asDate(value: string): Date | null {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Decide whether the buttons apply, and say why when they do not.
 *
 * `capabilities` is optional on purpose: when the caller has not loaded the
 * instance's capability set we do not invent a blocker — the server is the
 * authority either way. What we never do is *pretend* the ask can be answered
 * when we already know the instance cannot receive one.
 */
export function promptAvailability(
  request: PermissionRequestFacts,
  capabilities: Readonly<Record<string, boolean>> | undefined,
  allowed: boolean,
  now: Date,
): PromptAvailability {
  const blockers: string[] = [];
  let forbidden = false;

  if (!allowed) {
    blockers.push(`你没有 ${ANSWER_PERMISSION} 权限，可以查看这次请求，但不能替它做决定。`);
    forbidden = true;
  }
  if (capabilities !== undefined && capabilities[APPROVAL_CAPABILITY] !== true) {
    blockers.push(
      `执行实例没有声明 ${APPROVAL_CAPABILITY} 能力，答复没有地方可送；这次请求只作记录。`,
    );
  }

  const expiresAt = asDate(request.expiresAt);
  const expired = expiresAt !== null && expiresAt.getTime() <= now.getTime();

  if (!(ANSWERABLE_STATES as readonly string[]).includes(request.state)) {
    blockers.push(
      request.state === "diagnostic"
        ? "这次请求没有驱动工单（实例当时不具备审批能力），答复无处可送。"
        : `这次请求当前是 ${REQUEST_STATE_LABELS[request.state] ?? request.state}，已经不需要再答复。`,
    );
  }
  if (expired) {
    blockers.push(
      `请求已在 ${formatInstant(request.expiresAt)} 过期；过期的请求不能补答，否则等于对一件旧事授权。`,
    );
  }
  const usable = request.options.filter((option) => isSafeOption(option));
  if (usable.length === 0) {
    blockers.push(
      request.options.length === 0
        ? "原生请求没有发布任何选项；没有选项的请求不能答复。"
        : "原生请求只发布了长期批准一类的选项，这类授权不对人提供，因此不能答复。",
    );
  }

  return { answerable: blockers.length === 0, blockers, forbidden, expired };
}

/** True for the three one-shot decisions; false for the widening kinds. */
export function isSafeOption(option: PermissionOption): boolean {
  return (SAFE_OPTION_KINDS as readonly string[]).includes(option.kind);
}

/** Why an option is disabled, or `null` when it is offered. */
export function optionBlocker(option: PermissionOption): string | null {
  if (isSafeOption(option)) return null;
  return (
    `“${option.label}”是长期批准（${option.kind}），等于一次没人会再看一眼的授权；` +
    "服务端会拒绝它，所以这里也不提供。"
  );
}

/** The scope in words, falling back to the raw value rather than inventing one. */
export function scopeLabel(scope: string): string {
  return SCOPE_LABELS[scope] ?? scope;
}

/**
 * One sentence for the delivery situation.
 *
 * The three "not done yet" states never collapse into "done": that sentence is
 * reserved for a receipt that actually says `delivered`.
 */
export function deliveryNotice(request: PermissionRequestFacts): string {
  const delivery = request.deliveryState ?? null;
  switch (delivery) {
    case "delivered":
      return "答复已送达执行进程，Agent 收到后才会继续。";
    case "queued":
      return "答复已记录，正在等待 Runner 取走并送到执行进程；送到之前 Agent 仍停在原地。";
    case "unknown":
      return (
        "答复是否送到说不清（连接在投递途中中断）。这条答复不会自动重发，" +
        "需要先由运行对账确认，再决定下一步。"
      );
    case "expired":
      return "答复没有送出就过期了；这次请求作废，Agent 不会收到任何决定。";
    default:
      break;
  }
  switch (request.state) {
    case "pending":
      return "还没有人答复，Agent 停在这次请求上等着。";
    case "answered":
      return "答复已记录，还没有送达回执；送到之前 Agent 仍停在原地。";
    case "delivered":
      return "答复已送达执行进程，Agent 收到后才会继续。";
    case "unknown":
      return "答复是否送到说不清，这条答复不会自动重发，需要先由运行对账确认。";
    case "expired":
      return "这次请求已经过期，Agent 不会收到任何决定。";
    case "diagnostic":
      return "这是一条诊断记录：实例当时不具备审批能力，答复不驱动工单。";
    default:
      return "这次请求的状态未知，请重新读取后再决定。";
  }
}

/** Render an ISO instant for the operator, falling back to the raw value. */
export function formatInstant(iso: string): string {
  const parsed = asDate(iso);
  if (parsed === null) return iso === "" ? "未知时间" : iso;
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ` +
    `${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`
  );
}

/** How long the ask has left, in words. `null` when the deadline has passed. */
export function remainingLabel(request: PermissionRequestFacts, now: Date): string | null {
  const expiresAt = asDate(request.expiresAt);
  if (expiresAt === null) return null;
  const left = expiresAt.getTime() - now.getTime();
  if (left <= 0) return null;
  const minutes = Math.floor(left / 60_000);
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    return `还剩约 ${hours} 小时 ${minutes % 60} 分`;
  }
  if (minutes >= 1) return `还剩约 ${minutes} 分钟`;
  return "还剩不到一分钟";
}

export interface AnswerRequest {
  readonly requestId: string;
  readonly decision: string;
  readonly expectedVersion: number;
  readonly note?: string;
}

/** What the answer endpoint returns. Mirrors `PermissionAnswer` (RP-Q10). */
export interface PermissionAnswerResponse {
  readonly messageId: string;
  readonly requestId: string;
  readonly nativeRequestId?: string;
  readonly runId?: string;
  readonly workOrderId?: string;
  readonly attempt?: number;
  readonly optionId: string;
  readonly decision: string;
  readonly deliveryState: string;
  readonly answeredBy?: string;
  readonly answeredAt?: string;
  readonly deliveredAt?: string | null;
  readonly requestState?: string;
  readonly workOrderState?: string;
  readonly workOrderVersion?: number;
  readonly replayed?: boolean;
}

export type AnswerTransport = (
  runId: string,
  request: AnswerRequest,
) => Promise<PermissionAnswerResponse>;

export interface PromptFailure {
  readonly message: string;
  readonly kind: "forbidden" | "conflict" | "invalid" | "stale" | "offline" | "server" | "unknown";
  /** True when the page must re-read the request rather than retry the same decision. */
  readonly reloadRequired: boolean;
  readonly retryable: boolean;
}

export function classifyPromptFailure(error: unknown): PromptFailure {
  if (!(error instanceof ApiRequestError)) {
    return {
      message: "答复没有提交成功，请稍后重试。",
      kind: "unknown",
      reloadRequired: false,
      retryable: false,
    };
  }
  if (error.kind === "network" || error.kind === "timeout" || error.kind === "unavailable") {
    return {
      message:
        error.kind === "timeout"
          ? "请求超时，这次答复是否已经记录不确定；重新读取请求再决定，不要盲目重试。"
          : "网络不可达，这次答复是否已经记录不确定；恢复后重新读取请求再决定。",
      kind: "offline",
      reloadRequired: true,
      retryable: false,
    };
  }
  if (error.code === "STALE_VERSION") {
    return {
      message: "工单在你打开之后被改过，答复没有提交；请重新读取请求后按最新状态再决定。",
      kind: "stale",
      reloadRequired: true,
      retryable: false,
    };
  }
  if (error.code === "CONFLICT") {
    // Somebody else answered, the ask expired, the option is gone or the order
    // moved. Every one of those means "your copy is stale", never "try again".
    return {
      message: `这次请求已经不能这样答复：${error.message}。请重新读取请求，确认它还在等你。`,
      kind: "conflict",
      reloadRequired: true,
      retryable: false,
    };
  }
  if (error.code === "FORBIDDEN" || error.kind === "forbidden") {
    return { message: error.message, kind: "forbidden", reloadRequired: false, retryable: false };
  }
  if (error.code === "NOT_FOUND") {
    return {
      message: "这次请求已经不在了（可能运行已经结束）；请重新读取运行状态。",
      kind: "conflict",
      reloadRequired: true,
      retryable: false,
    };
  }
  if (error.kind === "server" || error.status >= 500) {
    return {
      message: "服务暂时不可用，答复没有提交；稍后可以重试。",
      kind: "server",
      reloadRequired: false,
      retryable: true,
    };
  }
  return { message: toDisplayMessage(error), kind: "unknown", reloadRequired: false, retryable: false };
}

/** The line shown once an answer lands. */
export function answeredNotice(response: PermissionAnswerResponse): string {
  const option = response.optionId;
  if (response.replayed === true) {
    return `这次答复已经记录过；本次是重新提交，没有多出一条（选项 ${option}）。`;
  }
  const delivery = DELIVERY_LABELS[response.deliveryState] ?? response.deliveryState;
  return `答复已记录（选项 ${option}），投递状态：${delivery}。送达之前 Agent 仍会等着。`;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function authHeaders(token: string | null | undefined, json: boolean): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (json) headers["content-type"] = "application/json";
  if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;
  return headers;
}

/**
 * POST /runs/{runId}/inbox
 *
 * The run id is the only scope in the path: a permission request belongs to one
 * run and one attempt, and the runner that delivers it is bound to the same run.
 */
export function createAnswerTransport(options: {
  basePrefix?: string;
  fetch?: typeof globalThis.fetch;
  getAccessToken?: () => string | null | undefined;
} = {}): AnswerTransport {
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  return async function answer(runId, request) {
    const trimmed = runId.trim();
    if (!UUID_PATTERN.test(trimmed)) throw new TypeError("answer transport needs a run uuid");
    const note = request.note?.trim() ?? "";
    const response = await fetchImpl(`${basePrefix}/runs/${encodeURIComponent(trimmed)}/inbox`, {
      method: "POST",
      headers: authHeaders(options.getAccessToken?.(), true),
      credentials: "same-origin",
      body: JSON.stringify({
        requestId: request.requestId,
        decision: request.decision,
        expectedVersion: request.expectedVersion,
        ...(note === "" ? {} : { note }),
      }),
    });
    const headerRequestId = response.headers.get("x-request-id");
    const text = await response.text();
    let body: unknown;
    try {
      body = text.trim() === "" ? undefined : JSON.parse(text);
    } catch {
      throw new ApiRequestError({
        code: "UNPARSEABLE_RESPONSE",
        status: response.status,
        kind: "unknown",
        message: "答复的结果无法解析。",
        requestId: headerRequestId,
        retryable: false,
      });
    }
    if (!response.ok) {
      const record = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const error = record["error"];
      const detail = error !== null && typeof error === "object" ? (error as Record<string, unknown>) : {};
      const code = detail["code"];
      const message = detail["message"];
      throw new ApiRequestError({
        code: typeof code === "string" && isErrorCode(code) ? code : "INTERNAL",
        status: response.status,
        kind: response.status === 409 ? "conflict" : "server",
        message: typeof message === "string" ? message : "答复被拒绝。",
        requestId: headerRequestId,
        details: detail["details"],
        retryable: false,
      });
    }
    return body as PermissionAnswerResponse;
  };
}

export interface PermissionPromptProps {
  readonly request: PermissionRequestFacts;
  /** The instance's declared capabilities. Omitted means "not loaded". */
  readonly capabilities?: Readonly<Record<string, boolean>>;
  /** False when the caller lacks `workOrder.dispatch`. */
  readonly allowed?: boolean;
  /** The clock. Pass it in tests; omitted means "read the wall clock and keep it fresh". */
  readonly now?: () => Date;
  readonly answer?: AnswerTransport;
  readonly runId?: string;
  readonly basePrefix?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly getAccessToken?: () => string | null | undefined;
  /** Called after a successful answer so the caller can refetch the inbox. */
  readonly onAnswered?: (answer: PermissionAnswerResponse) => void;
  /** Called when the page must re-read the request (409, stale, ambiguous network). */
  readonly onReload?: () => void;
  /** Called by "刷新投递状态" so the caller can refetch the inbox (RP-Q11). */
  readonly onRefreshDelivery?: () => void;
}

/** Tick once a second so an expiring request disables itself without a refresh. */
function useNow(provided: (() => Date) | undefined): Date {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (provided !== undefined) return;
    const timer = setInterval(() => setTick((value) => value + 1), 1_000);
    return () => clearInterval(timer);
  }, [provided]);
  void tick;
  return provided === undefined ? new Date() : provided();
}

export function PermissionPrompt(props: PermissionPromptProps): ReactElement {
  const { request } = props;
  const allowed = props.allowed ?? true;
  const now = useNow(props.now);

  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<PromptFailure | null>(null);
  const [landed, setLanded] = useState<PermissionAnswerResponse | null>(null);
  // A ref, not state: two clicks in the same tick both see `busy === false` when the
  // guard is a state flag, and a second answer is exactly what this screen prevents.
  const inFlight = useRef(false);

  const availability = promptAvailability(request, props.capabilities, allowed, now);
  const remaining = remainingLabel(request, now);
  const transport =
    props.answer ??
    createAnswerTransport({
      ...(props.basePrefix === undefined ? {} : { basePrefix: props.basePrefix }),
      ...(props.fetch === undefined ? {} : { fetch: props.fetch }),
      ...(props.getAccessToken === undefined ? {} : { getAccessToken: props.getAccessToken }),
    });

  const noteError =
    note.trim().length > MAX_ANSWER_NOTE_LENGTH
      ? `说明最多 ${MAX_ANSWER_NOTE_LENGTH} 字，当前 ${note.trim().length} 字。`
      : null;

  // Once an answer has landed this session the form is finished: the request is no
  // longer pending, and leaving the buttons up would invite a second decision on a
  // question that has already been answered.
  const formOpen = availability.answerable && landed === null;
  // Each option is itself the answer: pressing one *is* choosing it, so there is no
  // separate "choose then confirm" step that could be left half-done.
  const enabled = formOpen && !busy && noteError === null;

  const submit = async (option: PermissionOption) => {
    if (!formOpen || inFlight.current || noteError !== null) return;
    inFlight.current = true;
    setBusy(true);
    setFailure(null);
    try {
      const response = await transport(request.runId, {
        requestId: request.requestId,
        decision: option.id,
        expectedVersion: request.workOrderVersion,
        ...(note.trim() === "" ? {} : { note: note.trim() }),
      });
      setLanded(response);
      setNote("");
      props.onAnswered?.(response);
    } catch (error) {
      const classified = classifyPromptFailure(error);
      setFailure(classified);
      if (classified.reloadRequired) props.onReload?.();
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const deliveryState = landed?.deliveryState ?? request.deliveryState ?? null;
  const shownState = landed?.requestState ?? request.state;

  return (
    <section className="permission-prompt" aria-labelledby="permission-prompt-heading" data-testid="permission-prompt">
      <header className="permission-prompt-header">
        <h3 id="permission-prompt-heading">执行进程请求授权</h3>
        <p className="permission-prompt-state" data-testid="permission-prompt-state">
          {REQUEST_STATE_LABELS[shownState] ?? shownState}
          {deliveryState === null ? null : (
            <span className="permission-prompt-delivery" data-testid="permission-prompt-delivery">
              {" "}
              · {DELIVERY_LABELS[deliveryState] ?? deliveryState}
            </span>
          )}
        </p>
      </header>

      <dl className="permission-prompt-facts" data-testid="permission-prompt-facts">
        <dt>范围</dt>
        <dd data-testid="permission-prompt-scope">{scopeLabel(request.scope)}</dd>
        <dt>请求内容</dt>
        <dd data-testid="permission-prompt-summary">{request.summary}</dd>
        <dt>执行实例会话</dt>
        <dd data-testid="permission-prompt-session">
          {request.sessionId} · 第 {request.attempt} 次尝试
        </dd>
        <dt>原生请求号</dt>
        <dd data-testid="permission-prompt-native-request">{request.nativeRequestId}</dd>
        <dt>期限</dt>
        <dd data-testid="permission-prompt-expires">
          {formatInstant(request.expiresAt)}
          {remaining === null ? "（已过期）" : `（${remaining}）`}
        </dd>
      </dl>

      <p className="permission-prompt-delivery-notice" data-testid="permission-prompt-delivery-notice">
        {landed === null ? deliveryNotice({ ...request, deliveryState }) : answeredNotice(landed)}
      </p>

      {landed === null ? null : (
        <div className="permission-prompt-landed" data-testid="permission-prompt-landed">
          <p data-testid="permission-prompt-landed-option">已答复：{landed.optionId}</p>
          {props.onRefreshDelivery === undefined ? null : (
            <button type="button" data-testid="permission-prompt-refresh" onClick={() => props.onRefreshDelivery?.()}>
              刷新投递状态
            </button>
          )}
        </div>
      )}

      {formOpen ? (
        <div className="permission-prompt-form" data-testid="permission-prompt-form">
          <p className="permission-prompt-note-hint">
            这次决定只对上面这一次请求有效，不会变成长期批准。
          </p>
          <ul className="permission-prompt-options" data-testid="permission-prompt-options">
            {request.options.map((option) => {
              const blocker = optionBlocker(option);
              return (
                <li key={option.id} className="permission-prompt-option">
                  <button
                    type="button"
                    data-testid={`permission-prompt-option-${option.id}`}
                    data-kind={option.kind}
                    disabled={!enabled || blocker !== null}
                    title={blocker ?? undefined}
                    onClick={() => void submit(option)}
                  >
                    {option.label}
                  </button>
                  {blocker === null ? null : (
                    <span className="permission-prompt-option-blocker">{blocker}</span>
                  )}
                </li>
              );
            })}
          </ul>

          <label className="permission-prompt-note">
            <span>说明（可选）</span>
            <textarea
              data-testid="permission-prompt-note"
              value={note}
              rows={2}
              maxLength={MAX_ANSWER_NOTE_LENGTH * 2}
              onChange={(event) => setNote(event.target.value)}
              placeholder="例如：这次允许，因为只读一次日志"
            />
          </label>
          <p className="permission-prompt-count" data-testid="permission-prompt-count">
            {note.trim().length} / {MAX_ANSWER_NOTE_LENGTH}
          </p>
          {busy ? (
            <p className="permission-prompt-busy" data-testid="permission-prompt-busy">
              正在提交答复…
            </p>
          ) : null}
        </div>
      ) : null}

      {formOpen || availability.blockers.length === 0 ? null : (
        <ul className="permission-prompt-blockers" data-testid="permission-prompt-blockers">
          {availability.blockers.map((blocker) => (
            <li key={blocker} data-forbidden={availability.forbidden ? "true" : "false"}>
              {blocker}
            </li>
          ))}
        </ul>
      )}

      {noteError === null ? null : (
        <p className="permission-prompt-refusal" data-testid="permission-prompt-note-error">
          {noteError}
        </p>
      )}

      {failure === null ? null : (
        <div className="permission-prompt-failure" data-testid="permission-prompt-failure" role="alert">
          <p data-testid="permission-prompt-failure-message">{failure.message}</p>
          {failure.reloadRequired && props.onReload !== undefined ? (
            <button type="button" data-testid="permission-prompt-reload" onClick={() => props.onReload?.()}>
              重新读取请求
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}

/**
 * Mount the prompt at the run's inbox path.
 *
 * `runId` comes from the route param in the real app; tests pass it directly.
 */
export function createPermissionPromptRoute(
  options: PermissionPromptProps & { path?: string; label?: string; order?: number },
): ShellRoute {
  const {
    path = "/runs/:runId/permission",
    label = "权限请求",
    order = 7,
    ...props
  } = options;
  return { path, label, order, element: <PermissionPrompt {...props} /> };
}
