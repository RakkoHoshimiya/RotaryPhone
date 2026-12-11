/**
 * Dispatching one published work order into the run queue.
 *
 * Dispatch is the moment a plan stops being text and becomes a claim on a machine:
 * a run row is frozen with the package revision, the commit and the instance, and
 * from then on the order belongs to the queue. That makes this screen an
 * *authorisation* form, and four rules follow from it.
 *
 * 1. **Every precondition is shown before the button is pressed.** Which package
 *    revision is being dispatched, which commit the runner will start from, which
 *    instance it will land on and how many dependencies are already finished. A
 *    person confirming "dispatch" without seeing those is confirming a rumour.
 * 2. **A dispatch happens once.** The click is guarded by a ref, not only by React
 *    state (state updates are asynchronous, so two fast clicks both pass the
 *    check), and the command key is minted once per attempt and kept across
 *    retries. A double click and a network retry both come back with the same
 *    `runId` — the screen says so instead of pretending it queued twice.
 * 3. **"Queued" is the honest answer.** Dispatch puts the run in the queue; it
 *    does not start anything. Until a runner claims it, the screen shows 排队中,
 *    never "运行中", and the refresh that follows an event is what changes it.
 * 4. **A refusal names the blocker.** No instance selected, a frozen package, an
 *    unmet dependency or a stale version each get their own sentence. A disabled
 *    button with no reason is the thing this screen exists to avoid.
 */
import { useRef, useState, type ReactElement } from "react";

import { ApiRequestError, DEFAULT_BASE_PREFIX, toDisplayMessage,
  toStaticMessage,
} from "../lib/http.ts";

/** Matches the server's `DISPATCH_PERMISSION` (RP-Q01). */
export const DISPATCH_PERMISSION = "workOrder.dispatch" as const;

/** The only state a dispatch may be issued from. Mirrors `DISPATCHABLE_ORDER_STATES`. */
export const DISPATCHABLE_STATES = ["ready"] as const;

/** What the run looks like the instant it is queued. */
export const QUEUED_RUN_STATE = "queued" as const;

/** The states that mean "somebody already has this run". */
export const ACTIVE_RUN_STATES = ["queued", "claimed", "running", "stopping"] as const;

/** Matches the server's `MAX_DISPATCH_NOTE_LENGTH`. */
export const MAX_DISPATCH_NOTE_LENGTH = 500;

/** Refetch key for the order detail once a dispatch lands. */
export const DISPATCH_QUERY_KEY = ["work-orders", "detail"] as const;

export const RUN_STATE_LABELS: Readonly<Record<string, string>> = {
  queued: "排队中",
  claimed: "已被领取",
  running: "运行中",
  stopping: "停止中",
  finished: "已结束",
  lost: "已失联",
  canceled: "已取消",
};

/** What DispatchAction needs to know about the order. */
export interface DispatchableOrder {
  readonly id: string;
  readonly key?: string | null;
  readonly state: string;
  /** The version the caller read, for the compare-and-set. */
  readonly version: number;
  /** The text generation; dispatch refuses if it moved since the page was rendered. */
  readonly generation: number;
}

/** The approved package revision that will be frozen into the run. */
export interface DispatchPackage {
  readonly packageId: string;
  readonly kind: string;
  readonly revision: number;
  readonly sha256: string;
  /** Revisions of this package that were frozen and therefore cannot start a run. */
  readonly frozenRevisions?: readonly number[];
}

/** The commit the runner will start from. */
export interface DispatchBaseline {
  readonly repositoryId: string;
  readonly repositoryName?: string;
  readonly ref: string;
  readonly sha: string;
}

/** The instance the run will land on, or `null` when nothing was selected. */
export interface DispatchInstance {
  readonly instanceId: string;
  readonly name: string;
  readonly kind: string;
  readonly configVersion: number;
  readonly model?: string | null;
}

export interface DispatchOrderFacts {
  readonly order: DispatchableOrder;
  readonly package: DispatchPackage | null;
  readonly baseline: DispatchBaseline | null;
  readonly instance: DispatchInstance | null;
  /** True when the active run already exists, so this is a "look at it" case. */
  readonly activeRun?: { readonly runId: string; readonly state: string } | null;
  readonly dependencies?: { readonly total: number; readonly finished: number };
}

export interface DispatchAvailability {
  /** True only when a dispatch may be issued, when `allowed` says the caller may act. */
  readonly dispatchable: boolean;
  /** Why not, in sentences the reader can act on. Empty when dispatchable. */
  readonly blockers: readonly string[];
  /** True when the blocker is a permission, so the sentence can name the capability. */
  readonly forbidden: boolean;
}

/**
 * Decide whether the button applies, and say why when it does not.
 *
 * Exported so the order detail page can render the same sentences without
 * re-deriving what "dispatchable" means — the split every action in this app uses.
 */
export function dispatchAvailability(
  facts: DispatchOrderFacts,
  allowed: boolean,
): DispatchAvailability {
  const blockers: string[] = [];
  let forbidden = false;

  if (!allowed) {
    blockers.push("你没有 workOrder.dispatch 权限，可以查看派工条件，但不能把它推进队列。");
    forbidden = true;
  }
  if (!(DISPATCHABLE_STATES as readonly string[]).includes(facts.order.state)) {
    blockers.push(
      facts.order.state === "queued"
        ? "这张工单已经在队列里了；要看进度请打开运行详情。"
        : `这张工单当前是 ${facts.order.state}，只有已发布（ready）的工单可以派工。`,
    );
  }
  if (facts.activeRun !== undefined && facts.activeRun !== null) {
    blockers.push(
      `这张工单已经有一条活动运行（${RUN_STATE_LABELS[facts.activeRun.state] ?? facts.activeRun.state}，${facts.activeRun.runId}）；同一工单同时只允许一条。`,
    );
  }
  if (facts.package === null) {
    blockers.push("这张工单还没有发布过的任务包文本；先发布再派工。");
  } else {
    const frozen = facts.package.frozenRevisions ?? [];
    if (frozen.includes(facts.package.revision)) {
      blockers.push(
        `要派工的任务包第 ${facts.package.revision} 版已被冻结，不会再发放新运行；请先发布一个新修订。`,
      );
    }
  }
  if (facts.instance === null) {
    blockers.push("这张工单还没有选定执行实例；派工需要一个确定落在哪台机器上的实例。");
  }
  if (facts.baseline === null) {
    blockers.push("项目还没有登记仓库基线；跑在没有基线的工作区上无法审计。");
  }
  if (facts.dependencies !== undefined && facts.dependencies.finished < facts.dependencies.total) {
    blockers.push(
      `还有 ${facts.dependencies.total - facts.dependencies.finished} 个前置工单没有完成，派工会被依赖检查拒绝。`,
    );
  }

  return { dispatchable: blockers.length === 0, blockers, forbidden };
}

/** How much of the run is described, for the confirmation block. */
export interface DispatchSummaryLine {
  readonly label: string;
  readonly value: string;
  readonly hint?: string;
}

/**
 * The facts a person is actually confirming.
 *
 * No value is invented: a missing package or baseline renders as "尚未确定" so the
 * reader sees the gap rather than a blank row that looks like data.
 */
export function summarizeDispatch(facts: DispatchOrderFacts): DispatchSummaryLine[] {
  const lines: DispatchSummaryLine[] = [];
  const pkg = facts.package;
  lines.push(
    pkg === null
      ? { label: "任务包", value: "尚未发布", hint: "没有已发布文本时无法派工" }
      : {
          label: "任务包",
          value: `${pkg.kind} · 第 ${pkg.revision} 版`,
          hint: `sha256 ${shortHash(pkg.sha256)}`,
        },
  );
  const baseline = facts.baseline;
  lines.push(
    baseline === null
      ? { label: "执行基线", value: "尚未登记", hint: "缺少基线时无法审计这次运行" }
      : {
          label: "执行基线",
          value: `${baseline.repositoryName ?? baseline.repositoryId}@${baseline.ref}`,
          hint: `提交 ${shortHash(baseline.sha)}`,
        },
  );
  const instance = facts.instance;
  lines.push(
    instance === null
      ? { label: "执行实例", value: "尚未选定", hint: "未选实例时无法派工" }
      : {
          label: "执行实例",
          value: `${instance.name}（${instance.kind}）`,
          hint: `配置第 ${instance.configVersion} 版${instance.model == null ? "" : ` · 模型 ${instance.model}`}`,
        },
  );
  if (facts.dependencies !== undefined) {
    lines.push({
      label: "前置工单",
      value: `${facts.dependencies.finished} / ${facts.dependencies.total} 已完成`,
      ...(facts.dependencies.finished < facts.dependencies.total
        ? { hint: "未完成的前置会挡住派工" }
        : {}),
    });
  }
  return lines;
}

export function shortHash(sha: string): string {
  return sha.length <= 12 ? sha : sha.slice(0, 12);
}

export interface DispatchRequest {
  readonly expectedVersion: number;
  readonly generation: number;
  readonly note?: string;
  readonly commandKey: string;
}

export interface DispatchResponse {
  readonly runId: string;
  readonly workOrderId: string;
  readonly state: string;
  readonly queueSeq: string;
  readonly specHash: string;
  readonly enqueuedAt: string;
  readonly workOrderVersion: number;
  /** True when an idempotent replay produced this outcome instead of a new run. */
  readonly reused: boolean;
}

export type DispatchTransport = (
  orderId: string,
  request: DispatchRequest,
) => Promise<DispatchResponse>;

export interface DispatchFailure {
  readonly message: string;
  readonly kind: "forbidden" | "conflict" | "invalid" | "stale" | "offline" | "server" | "unknown";
  /** True when the page must re-read the order rather than retry blindly. */
  readonly reloadRequired: boolean;
  readonly retryable: boolean;
}

/** The line shown once a dispatch lands. */
export function dispatchedNotice(response: DispatchResponse): string {
  const state = RUN_STATE_LABELS[response.state] ?? response.state;
  const queue = `队列位置 ${response.queueSeq}`;
  if (response.reused) {
    return `这张工单已经派过工；本次是重复回放，没有产生第二条运行。运行 ${response.runId} 当前${state}（${queue}）。`;
  }
  return `已入队：运行 ${response.runId}，当前${state}（${queue}）。Runner 领取之前不会有任何执行。`;
}

/**
 * Render an ISO instant for the operator.
 *
 * Falls back to the raw string rather than inventing a time.
 */
export function formatEnqueuedAt(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso === "" ? "未知时间" : iso;
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ` +
    `${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`
  );
}

export function classifyDispatchFailure(error: unknown): DispatchFailure {
  if (!(error instanceof ApiRequestError)) {
    return {
      message: "派工失败，请稍后重试。",
      kind: "unknown",
      reloadRequired: false,
      retryable: false,
    };
  }
  if (error.kind === "network" || error.kind === "timeout" || error.kind === "unavailable") {
    return {
      message:
        error.kind === "timeout"
          ? "请求超时，这次派工是否已入队不确定；用同一次提交重试会拿回原运行，不会多出一条。"
          : "网络不可达，这次派工是否已入队不确定；恢复后可以原样重试，同一次提交不会多出一条。",
      kind: "offline",
      reloadRequired: true,
      retryable: true,
    };
  }
  if (error.code === "STALE_VERSION") {
    return {
      message: "工单或它的文本代次在你打开之后被改过，派工没有提交；请刷新后按最新状态再决定。",
      kind: "stale",
      reloadRequired: true,
      retryable: false,
    };
  }
  if (error.code === "CONFLICT") {
    // Both "somebody else dispatched it" and "this order cannot be dispatched now"
    // arrive as CONFLICT; the server's sentence says which.
    return {
      message: `派工被拒绝：${error.message}`,
      kind: "conflict",
      reloadRequired: true,
      retryable: false,
    };
  }
  if (error.code === "DEPENDENCY_NOT_READY") {
    return {
      message: `派工条件还没满足：${error.message}`,
      kind: "conflict",
      reloadRequired: true,
      retryable: false,
    };
  }
  if (error.code === "FORBIDDEN" || error.kind === "forbidden") {
    return { message: error.message, kind: "forbidden", reloadRequired: false, retryable: false };
  }
  if (error.kind === "server" || error.status >= 500) {
    return {
      message: "服务暂时不可用，派工没有提交；稍后可以重试。",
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

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertProjectId(projectId: string): string {
  const trimmed = projectId.trim();
  if (!UUID_PATTERN.test(trimmed)) throw new TypeError("dispatch transport needs a project uuid");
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
 * POST /projects/{projectId}/work-orders/{workOrderId}/dispatch
 *
 * The project id is in the path because every command is project-scoped; the order
 * id alone would let a stale page dispatch a same-numbered order in another project.
 */
export function createDispatchTransport(options: {
  projectId: string;
  basePrefix?: string;
  fetch?: typeof globalThis.fetch;
  getAccessToken?: () => string | null | undefined;
}): DispatchTransport {
  const projectId = assertProjectId(options.projectId);
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  return async function dispatch(orderId, request) {
    const trimmed = orderId.trim();
    if (trimmed === "") throw new TypeError("dispatch transport needs a work order id");
    const url =
      `${basePrefix}/projects/${encodeURIComponent(projectId)}` +
      `/work-orders/${encodeURIComponent(trimmed)}/dispatch`;
    const note = request.note?.trim() ?? "";
    const response = await fetchImpl(url, {
      method: "POST",
      headers: authHeaders(options.getAccessToken?.(), true),
      credentials: "same-origin",
      body: JSON.stringify({
        expectedVersion: request.expectedVersion,
        generation: request.generation,
        commandKey: request.commandKey,
        ...(note === "" ? {} : { note }),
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
    const runId = asString(result.runId);
    if (runId === "") {
      throw new ApiRequestError({
        code: "INTERNAL",
        status: 500,
        kind: "server",
        message: "服务端没有返回运行 id；这次派工的结果不确定，请刷新后看队列。",
        requestId: headerRequestId,
        retryable: false,
      });
    }
    return {
      runId,
      workOrderId: asString(result.workOrderId, trimmed),
      state: asString(result.state, QUEUED_RUN_STATE),
      queueSeq: asString(result.queueSeq, ""),
      specHash: asString(result.specHash, ""),
      enqueuedAt: asString(result.enqueuedAt, ""),
      workOrderVersion:
        typeof result.workOrderVersion === "number" ? result.workOrderVersion : 0,
      reused: result.reused === true,
    };
  };
}

export function mintDispatchKey(prefix = "dispatch"): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID();
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface DispatchActionProps {
  /** Everything the confirmation block shows and the request needs. */
  readonly facts: DispatchOrderFacts;
  /** Server-derived: the caller holds `workOrder.dispatch`. */
  readonly allowed: boolean;
  /** Optional transport; `createDispatchTransport` when omitted and a projectId is given. */
  readonly dispatch?: DispatchTransport;
  readonly projectId?: string;
  readonly basePrefix?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly getAccessToken?: () => string | null | undefined;
  /** Called with the accepted response so the page can refetch the order. */
  readonly onChanged?: (response: DispatchResponse) => void;
  /** Called when the page must re-read the order (stale, conflict, ambiguity). */
  readonly onReload?: () => void;
}

export function DispatchAction(props: DispatchActionProps): ReactElement {
  const { facts, allowed } = props;
  const [note, setNote] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<DispatchFailure | null>(null);
  const [landed, setLanded] = useState<DispatchResponse | null>(null);
  // A ref, not state: two clicks in the same tick both see `busy === false` when the
  // guard is a state flag, and a double dispatch is exactly what this screen prevents.
  const inFlight = useRef(false);
  // Minted per attempt and kept across retries, so a network retry replays the
  // recorded dispatch instead of queueing a second run.
  const commandKey = useRef<string | null>(null);

  const availability = dispatchAvailability(facts, allowed);
  const summary = summarizeDispatch(facts);
  const existingRun = landed ?? facts.activeRun ?? null;
  const transport =
    props.dispatch ??
    (props.projectId === undefined
      ? null
      : createDispatchTransport({
          projectId: props.projectId,
          ...(props.basePrefix === undefined ? {} : { basePrefix: props.basePrefix }),
          ...(props.fetch === undefined ? {} : { fetch: props.fetch }),
          ...(props.getAccessToken === undefined ? {} : { getAccessToken: props.getAccessToken }),
        }));

  const noteError =
    note.trim().length > MAX_DISPATCH_NOTE_LENGTH
      ? `说明最多 ${MAX_DISPATCH_NOTE_LENGTH} 字，当前 ${note.trim().length} 字。`
      : null;
  // Once a dispatch has landed in this session the form is finished: the page is
  // about to refetch, and re-rendering the button would invite a second run under a
  // new command key. The run block above is the answer from here on.
  const formOpen = availability.dispatchable && landed === null;
  const enabled =
    availability.dispatchable &&
    confirmed &&
    !busy &&
    noteError === null &&
    transport !== null;

  const submit = async () => {
    if (!enabled || transport === null) return;
    if (inFlight.current) return;
    inFlight.current = true;
    commandKey.current ??= mintDispatchKey();
    setBusy(true);
    setFailure(null);
    try {
      const response = await transport(facts.order.id, {
        expectedVersion: facts.order.version,
        generation: facts.order.generation,
        ...(note.trim() === "" ? {} : { note: note.trim() }),
        commandKey: commandKey.current,
      });
      setLanded(response);
      commandKey.current = null;
      setConfirmed(false);
      setNote("");
      props.onChanged?.(response);
    } catch (error) {
      const classified = classifyDispatchFailure(error);
      setFailure(classified);
      if (classified.reloadRequired) props.onReload?.();
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  return (
    <section className="dispatch-action" aria-labelledby="dispatch-action-heading" data-testid="dispatch-action">
      <header className="dispatch-action-header">
        <h3 id="dispatch-action-heading">派工</h3>
        <p className="dispatch-action-order" data-testid="dispatch-action-order">
          {facts.order.key ?? facts.order.id} · 版本 {facts.order.version} · 文本代次 {facts.order.generation}
        </p>
      </header>

      {existingRun === null ? null : (
        <div className="dispatch-action-run" data-testid="dispatch-action-run">
          <p data-testid="dispatch-action-run-notice">
            {landed === null
              ? `这张工单已经有一条运行：${existingRun.runId}（${RUN_STATE_LABELS[existingRun.state] ?? existingRun.state}）。`
              : dispatchedNotice(landed)}
          </p>
          <dl className="dispatch-action-facts">
            <dt>运行</dt>
            <dd data-testid="dispatch-action-run-id">{existingRun.runId}</dd>
            <dt>状态</dt>
            <dd data-testid="dispatch-action-run-state">
              {RUN_STATE_LABELS[existingRun.state] ?? existingRun.state}
            </dd>
            {landed === null ? null : (
              <>
                <dt>入队时间</dt>
                <dd data-testid="dispatch-action-enqueued-at">{formatEnqueuedAt(landed.enqueuedAt)}</dd>
              </>
            )}
          </dl>
          {existingRun.state === QUEUED_RUN_STATE ? (
            <p className="dispatch-action-queued" data-testid="dispatch-action-queued">
              已入队，等待 Runner 领取。领取之前不会启动任何进程，工单也不会进入运行中。
            </p>
          ) : null}
        </div>
      )}

      <dl className="dispatch-action-summary" data-testid="dispatch-action-summary">
        {summary.map((line) => (
          <div key={line.label} className="dispatch-action-summary-line">
            <dt>{line.label}</dt>
            <dd data-testid={`dispatch-action-summary-${line.label}`}>
              {line.value}
              {line.hint === undefined ? null : <span className="dispatch-action-hint">{line.hint}</span>}
            </dd>
          </div>
        ))}
      </dl>

      {formOpen ? (
        <div className="dispatch-action-confirm" data-testid="dispatch-action-confirm">
          <label className="dispatch-action-check">
            <input
              type="checkbox"
              data-testid="dispatch-action-acknowledge"
              checked={confirmed}
              onChange={(event) => setConfirmed(event.target.checked)}
            />
            <span>我已核对上面的任务包版本、执行基线与执行实例</span>
          </label>
          <label className="dispatch-action-field">
            <span>说明（可留空，进审计）</span>
            <input
              type="text"
              data-testid="dispatch-action-note"
              value={note}
              onChange={(event) => setNote(event.target.value)}
            />
          </label>
          {noteError === null ? null : (
            <p className="dispatch-action-refusal" data-testid="dispatch-action-note-error">
              {noteError}
            </p>
          )}
          <div className="dispatch-action-actions">
            <button
              type="button"
              data-testid="dispatch-action-submit"
              disabled={!enabled}
              onClick={() => {
                void submit();
              }}
            >
              {busy ? "派工中…" : "确认派工"}
            </button>
          </div>
          {transport === null ? (
            <p className="dispatch-action-refusal" data-testid="dispatch-action-no-transport">
              没有可用的派工通道：请从工单详情页进入，或传入 dispatch。
            </p>
          ) : null}
        </div>
      ) : landed !== null ? null : (
        <div className="dispatch-action-blocked" data-testid="dispatch-action-blocked">
          <p>现在还不能派工：</p>
          <ul>
            {availability.blockers.map((blocker) => (
              <li key={blocker}>{blocker}</li>
            ))}
          </ul>
        </div>
      )}

      {failure === null ? null : (
        <div className="dispatch-action-failure" data-testid="dispatch-action-failure" role="alert">
          <p data-testid="dispatch-action-failure-message">{failure.message}</p>
          {failure.reloadRequired ? (
            <button type="button" data-testid="dispatch-action-reload" onClick={() => props.onReload?.()}>
              重新读取工单
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}

/** Path helper so the order detail page can link here without repeating the shape. */
export function dispatchPath(workOrderId: string): string {
  return `/work-orders/${encodeURIComponent(workOrderId)}/dispatch`;
}
