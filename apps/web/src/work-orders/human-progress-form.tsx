/**
 * Recording what a person has done on a manual work order.
 *
 * A manual order has no session to stream and no agent to summarise itself, so the
 * person writes the record by hand. That makes this screen a *ledger entry* form,
 * not a status editor, and four rules follow from it.
 *
 * 1. **The form never sets state.** `POST /human-progress` appends a statement and
 *    returns the work order untouched (RP-W11). Nothing here offers "mark done",
 *    "block this" or a percentage — those would be a second source of truth next
 *    to the order's own state.
 * 2. **A draft is kept until it is accepted.** The text lives in local state and
 *    survives a failure, a conflict and a refetch. A person who typed three
 *    paragraphs and hit a stale version must not lose them; the server's new
 *    version is shown next to the draft and they decide whether to resubmit.
 * 3. **Retrying is not recording again.** The command key is minted once per
 *    draft and kept across retries, so an offline retry replays the recorded
 *    entry instead of appending a second one. When the server says it replayed
 *    (`duplicate` / `replayed`), the screen says so instead of pretending it
 *    wrote something new.
 * 4. **Read-only readers still see progress.** The history below the form renders
 *    for everyone who may read the order; only the form itself is gated on
 *    `workOrder.human` and on the order actually being a running manual order.
 */
import { useEffect, useRef, useState, type ReactElement } from "react";

import { ApiRequestError, DEFAULT_BASE_PREFIX, toDisplayMessage,
  toStaticMessage,
} from "../lib/http.ts";

/** Matches the server's `HUMAN_PROGRESS_PERMISSION` (RP-W11). */
export const HUMAN_PROGRESS_PERMISSION = "workOrder.human" as const;

/** The only state a person may record progress against. Mirrors `HUMAN_PROGRESS_STATES`. */
export const RECORDABLE_STATES = ["running"] as const;

/**
 * The database value for "a person works this".
 *
 * The plan says `mode=human`; the column stores `manual` (see
 * `work_orders_mode_known` in `030-work-orders.sql`), and that is the wire value.
 */
export const MANUAL_MODE = "manual" as const;

/** Mirror of the server limits, so the counter and the server agree. */
export const MAX_PROGRESS_SUMMARY_LENGTH = 4000;
export const MAX_PROGRESS_NEXT_STEP_LENGTH = 2000;
export const MAX_PROGRESS_BLOCKERS = 10;
export const MAX_PROGRESS_BLOCKER_LENGTH = 200;

/** Refetch key for the order detail (body + history) once an entry is accepted. */
export const HUMAN_PROGRESS_QUERY_KEY = ["work-orders", "detail"] as const;

export const MODE_LABELS: Readonly<Record<string, string>> = {
  agent: "自动执行",
  manual: "人工执行",
};

/** What the form needs to know about the order. */
export interface ProgressableOrder {
  readonly id: string;
  /** One of `agent` | `manual`. */
  readonly mode: string;
  readonly state: string;
  /** The version the caller read, for the compare-and-set. */
  readonly version: number;
  readonly key?: string | null;
}

/** One recorded statement, as the history endpoint returns it (RP-W11). */
export interface ProgressEntry {
  readonly id: string;
  readonly workOrderId: string;
  readonly seq: number;
  readonly summary: string;
  readonly blockers: readonly string[];
  readonly nextStep: string | null;
  readonly recordedBy: string;
  readonly recordedAt: string;
  readonly orderVersion: number;
}

/** The draft, as it is typed. `blockers` is a list because one entry may have several. */
export interface ProgressDraft {
  readonly summary: string;
  readonly blockers: readonly string[];
  readonly nextStep: string;
}

export const EMPTY_DRAFT: ProgressDraft = { summary: "", blockers: [], nextStep: "" };

export interface HumanProgressRequest {
  readonly summary: string;
  readonly blockers: readonly string[];
  readonly nextStep?: string;
  readonly expectedVersion: number;
  readonly commandKey: string;
}

export interface HumanProgressResponse {
  readonly entry: ProgressEntry;
  /** True when the server saw the identical entry already and did not append. */
  readonly duplicate: boolean;
  /** True when the whole command was replayed from the receipt table. */
  readonly replayed: boolean;
}

export type HumanProgressTransport = (request: HumanProgressRequest) => Promise<HumanProgressResponse>;

export interface HumanProgressFailure {
  readonly message: string;
  readonly kind: "forbidden" | "conflict" | "invalid" | "stale" | "offline" | "server" | "unknown";
  /** True when the order moved on: the page should re-read it, the draft stays. */
  readonly reloadRequired: boolean;
  readonly retryable: boolean;
}

export interface ProgressAvailability {
  /** True only for a manual, running order when the caller may act. */
  readonly recordable: boolean;
  /** Why not, in one sentence the reader can act on. `null` when recordable. */
  readonly reason: string | null;
  /** True when the blocker is a permission, so the sentence can name the capability. */
  readonly forbidden: boolean;
}

/**
 * Decide whether the form applies, and say why when it does not.
 *
 * Exported so the order detail page can render the same sentence without
 * re-deriving what "recordable" means — the same split `startAvailability` uses.
 */
export function progressAvailability(
  order: ProgressableOrder,
  canRecord: boolean,
): ProgressAvailability {
  if (order.mode !== MANUAL_MODE) {
    return {
      recordable: false,
      reason: `这张工单是${MODE_LABELS[order.mode] ?? order.mode}，进度由运行回写自动记录；人工入口只服务人工工单。`,
      forbidden: false,
    };
  }
  if (!(RECORDABLE_STATES as readonly string[]).includes(order.state)) {
    return {
      recordable: false,
      reason:
        order.state === "ready"
          ? "这张人工工单还没有开始。先点「开始」把它置为运行中，之后才有可记录的进度。"
          : `这张工单当前是 ${order.state}，只有运行中的人工工单可以记录进度。`,
      forbidden: false,
    };
  }
  if (!canRecord) {
    return {
      recordable: false,
      reason: "你没有 workOrder.human 权限，可以查看进度记录，但不能代他人填报。",
      forbidden: true,
    };
  }
  return { recordable: true, reason: null, forbidden: false };
}

/** Parse a textarea of blockers: one per line, blanks dropped, order preserved. */
export function parseBlockers(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/** Render a blocker list back into the textarea, one per line. */
export function formatBlockers(blockers: readonly string[]): string {
  return blockers.join("\n");
}

/**
 * Validate the draft against the server's limits.
 *
 * Returns one sentence per problem, in the order a person reads the form, so the
 * refusal block reads top-to-bottom like the fields.
 */
export function validateDraft(draft: ProgressDraft): string[] {
  const problems: string[] = [];
  const summary = draft.summary.trim();
  if (summary === "") {
    problems.push("请写下这次做了什么：服务端不接受空摘要。");
  } else if (summary.length > MAX_PROGRESS_SUMMARY_LENGTH) {
    problems.push(
      `摘要最多 ${MAX_PROGRESS_SUMMARY_LENGTH} 字，当前 ${summary.length} 字。长内容请放进交付物或文档。`,
    );
  }
  if (draft.blockers.length > MAX_PROGRESS_BLOCKERS) {
    problems.push(`阻塞项最多 ${MAX_PROGRESS_BLOCKERS} 条，当前 ${draft.blockers.length} 条。`);
  }
  for (const blocker of draft.blockers) {
    if (blocker.length > MAX_PROGRESS_BLOCKER_LENGTH) {
      problems.push(
        `每条阻塞最多 ${MAX_PROGRESS_BLOCKER_LENGTH} 字：「${blocker.slice(0, 20)}…」超了 ${blocker.length - MAX_PROGRESS_BLOCKER_LENGTH} 字。`,
      );
      break;
    }
  }
  if (draft.nextStep.trim().length > MAX_PROGRESS_NEXT_STEP_LENGTH) {
    problems.push(`下一步最多 ${MAX_PROGRESS_NEXT_STEP_LENGTH} 字，当前 ${draft.nextStep.trim().length} 字。`);
  }
  return problems;
}

/** True when the draft has anything worth sending. */
export function draftIsEmpty(draft: ProgressDraft): boolean {
  return draft.summary.trim() === "" && draft.blockers.length === 0 && draft.nextStep.trim() === "";
}

/** The line shown once an entry is accepted. */
export function recordedNotice(response: HumanProgressResponse): string {
  const seq = response.entry.seq;
  const when = formatRecordedAt(response.entry.recordedAt);
  if (response.replayed || response.duplicate) {
    return `这条记录服务端已经有了（第 ${seq} 条，${when}）；本次提交是重复回放，没有写入第二条。`;
  }
  return `已记录第 ${seq} 条进度（${when}）。`;
}

/**
 * Render an ISO instant for the operator.
 *
 * Falls back to the raw string rather than inventing a time: a made-up clock next
 * to a ledger entry is worse than the value we were given.
 */
export function formatRecordedAt(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso === "" ? "未知时间" : iso;
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ` +
    `${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`
  );
}

/** What the reader sees in the history list: latest first, with blockers and next step. */
export function describeHistory(entries: readonly ProgressEntry[]): readonly ProgressEntry[] {
  return [...entries].sort((left, right) => right.seq - left.seq);
}

export function classifyProgressFailure(error: unknown): HumanProgressFailure {
  if (!(error instanceof ApiRequestError)) {
    return {
      message: "提交失败，请稍后重试。",
      kind: "unknown",
      reloadRequired: false,
      retryable: false,
    };
  }
  if (error.kind === "network" || error.kind === "timeout" || error.kind === "unavailable") {
    return {
      message:
        error.kind === "timeout"
          ? "请求超时，这条进度是否已记录不确定；草稿还在，刷新后可以原样重试（同一次提交不会记两条）。"
          : "网络不可达，这条进度是否已记录不确定；草稿还在，恢复后可以原样重试（同一次提交不会记两条）。",
      kind: "offline",
      reloadRequired: true,
      retryable: true,
    };
  }
  if (error.code === "STALE_VERSION") {
    return {
      // The draft is deliberately not touched: losing three paragraphs to a race is
      // the failure this screen exists to avoid.
      message: "工单在你打开之后被改过，这条进度没有写入；草稿已保留，请看过最新版本后决定是否重提。",
      kind: "stale",
      reloadRequired: true,
      retryable: false,
    };
  }
  if (error.code === "CONFLICT") {
    return {
      message: `工单当前不接受人工进度：${error.message}`,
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
      message: "服务暂时不可用，这条进度没有写入；草稿已保留，稍后可以重试。",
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

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Normalise one entry the server returned; drops nothing a reader needs. */
export function normalizeProgressEntry(raw: unknown): ProgressEntry | null {
  const record = asRecord(raw);
  const id = asString(record.id);
  if (id === "") return null;
  const blockers = Array.isArray(record.blockers)
    ? record.blockers.filter((item): item is string => typeof item === "string")
    : [];
  const nextStep = record.nextStep;
  return {
    id,
    workOrderId: asString(record.workOrderId),
    seq: asNumber(record.seq),
    summary: asString(record.summary),
    blockers,
    nextStep: typeof nextStep === "string" ? nextStep : null,
    recordedBy: asString(record.recordedBy),
    recordedAt: asString(record.recordedAt),
    orderVersion: asNumber(record.orderVersion),
  };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertProjectId(projectId: string): string {
  const trimmed = projectId.trim();
  if (!UUID_PATTERN.test(trimmed)) {
    throw new TypeError("human-progress transport needs a project uuid");
  }
  return trimmed;
}

function assertWorkOrderId(workOrderId: string): string {
  const trimmed = workOrderId.trim();
  if (trimmed === "") throw new TypeError("human-progress transport needs a work order id");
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
 * POST /projects/{projectId}/work-orders/{workOrderId}/human-progress
 *
 * The project id is in the path because every command is project-scoped; the
 * order id alone would let a stale page write into a same-numbered order in
 * another project.
 */
export function createHumanProgressTransport(options: {
  projectId: string;
  workOrderId: string;
  basePrefix?: string;
  fetch?: typeof globalThis.fetch;
  getAccessToken?: () => string | null | undefined;
}): HumanProgressTransport {
  const projectId = assertProjectId(options.projectId);
  const workOrderId = assertWorkOrderId(options.workOrderId);
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const url =
    `${basePrefix}/projects/${encodeURIComponent(projectId)}` +
    `/work-orders/${encodeURIComponent(workOrderId)}/human-progress`;

  return async function record(request) {
    const summary = request.summary.trim();
    const nextStep = request.nextStep?.trim() ?? "";
    const response = await fetchImpl(url, {
      method: "POST",
      headers: authHeaders(options.getAccessToken?.(), true),
      credentials: "same-origin",
      body: JSON.stringify({
        summary,
        blockers: [...request.blockers],
        ...(nextStep === "" ? {} : { nextStep }),
        expectedVersion: request.expectedVersion,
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
    const entry = normalizeProgressEntry(result.entry);
    if (entry === null) {
      throw new ApiRequestError({
        code: "INTERNAL",
        status: 500,
        kind: "server",
        message: "服务端没有返回可用的进度记录；这次写入的结果不确定，请刷新后再看。",
        requestId: headerRequestId,
        retryable: false,
      });
    }
    return {
      entry,
      duplicate: result.duplicate === true,
      replayed: result.replayed === true,
    };
  };
}

export function mintProgressKey(prefix = "progress"): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID();
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface HumanProgressFormProps {
  /** The order as the detail page sees it. */
  readonly workOrder: ProgressableOrder;
  /** Server-derived: the caller holds `workOrder.human`. */
  readonly canRecord: boolean;
  /** Already-recorded entries, newest first is fine; the form sorts again. */
  readonly entries?: readonly ProgressEntry[];
  /** Optional transport; `createHumanProgressTransport` when omitted and a projectId is given. */
  readonly record?: HumanProgressTransport;
  readonly projectId?: string;
  readonly basePrefix?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly getAccessToken?: () => string | null | undefined;
  /** Called with the accepted response so the page can refetch body and history. */
  readonly onChanged?: (response: HumanProgressResponse) => void;
  /** Called when the page must re-read the order (stale, conflict, ambiguity). */
  readonly onReload?: () => void;
}

export function HumanProgressForm(props: HumanProgressFormProps): ReactElement {
  const { workOrder, canRecord } = props;
  const [draft, setDraft] = useState<ProgressDraft>(EMPTY_DRAFT);
  const [blockerText, setBlockerText] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<HumanProgressFailure | null>(null);
  const [accepted, setAccepted] = useState<HumanProgressResponse | null>(null);
  // A ref, not state: two clicks in one tick both see `busy === false` when the
  // guard is a state flag, and a double submit is exactly what this screen prevents.
  const inFlight = useRef(false);
  // Minted once per draft and kept across failures, so an offline retry replays
  // the recorded entry instead of appending a second one.
  const commandKey = useRef<string | null>(null);

  const availability = progressAvailability(workOrder, canRecord);
  const history = describeHistory(props.entries ?? []);
  const problems = validateDraft(draft);
  const transport =
    props.record ??
    (props.projectId === undefined
      ? null
      : createHumanProgressTransport({
          projectId: props.projectId,
          workOrderId: workOrder.id,
          ...(props.basePrefix === undefined ? {} : { basePrefix: props.basePrefix }),
          ...(props.fetch === undefined ? {} : { fetch: props.fetch }),
          ...(props.getAccessToken === undefined ? {} : { getAccessToken: props.getAccessToken }),
        }));
  const enabled =
    availability.recordable && !busy && problems.length === 0 && transport !== null;

  // A different draft gets a different key: the key identifies *this* text, so
  // editing after a failure and resubmitting is a new command, not a replay.
  const draftFingerprint = JSON.stringify([draft.summary.trim(), draft.blockers, draft.nextStep.trim()]);
  const lastFingerprint = useRef<string | null>(null);
  useEffect(() => {
    if (lastFingerprint.current !== draftFingerprint) {
      lastFingerprint.current = draftFingerprint;
      // Editing invalidates the *pending* key but never the accepted one: an entry
      // that already landed must not be resent under a fresh key.
      if (accepted === null) commandKey.current = null;
    }
  }, [draftFingerprint, accepted]);

  const setSummary = (value: string) => setDraft((current) => ({ ...current, summary: value }));
  const setNextStep = (value: string) => setDraft((current) => ({ ...current, nextStep: value }));
  const setBlockers = (value: string) => {
    setBlockerText(value);
    setDraft((current) => ({ ...current, blockers: parseBlockers(value) }));
  };

  const submit = async () => {
    if (!enabled || transport === null) return;
    if (inFlight.current) return;
    inFlight.current = true;
    commandKey.current ??= mintProgressKey();
    setBusy(true);
    setFailure(null);
    try {
      const response = await transport({
        summary: draft.summary.trim(),
        blockers: draft.blockers,
        nextStep: draft.nextStep.trim(),
        expectedVersion: workOrder.version,
        commandKey: commandKey.current,
      });
      setAccepted(response);
      // Clear the boxes only once the server has the entry: the draft is the
      // person's work, so it survives everything short of acceptance.
      setDraft(EMPTY_DRAFT);
      setBlockerText("");
      commandKey.current = null;
      props.onChanged?.(response);
    } catch (error) {
      const classified = classifyProgressFailure(error);
      setFailure(classified);
      if (classified.reloadRequired) props.onReload?.();
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const summaryLength = draft.summary.trim().length;

  return (
    <section className="human-progress" aria-labelledby="human-progress-heading" data-testid="human-progress">
      <header className="human-progress-header">
        <h3 id="human-progress-heading">人工进度</h3>
        <p className="human-progress-mode" data-testid="human-progress-mode">
          {MODE_LABELS[workOrder.mode] ?? workOrder.mode} · 版本 {workOrder.version}
        </p>
      </header>

      {accepted === null ? null : (
        <p className="human-progress-accepted" data-testid="human-progress-accepted">
          {recordedNotice(accepted)}
        </p>
      )}

      {availability.recordable ? (
        <div className="human-progress-form" data-testid="human-progress-form">
          <label className="human-progress-field">
            <span>这次做了什么</span>
            <textarea
              data-testid="human-progress-summary"
              value={draft.summary}
              rows={4}
              maxLength={MAX_PROGRESS_SUMMARY_LENGTH + 200}
              onChange={(event) => setSummary(event.target.value)}
              placeholder="写清楚完成了什么、改动了哪里；不要写成状态标签。"
            />
          </label>
          <p className="human-progress-count" data-testid="human-progress-count">
            {summaryLength} / {MAX_PROGRESS_SUMMARY_LENGTH} 字
          </p>

          <label className="human-progress-field">
            <span>阻塞（每行一条，可留空）</span>
            <textarea
              data-testid="human-progress-blockers"
              value={blockerText}
              rows={2}
              onChange={(event) => setBlockers(event.target.value)}
              placeholder="等某人的评审；缺一份环境凭据"
            />
          </label>

          <label className="human-progress-field">
            <span>下一步（可留空）</span>
            <textarea
              data-testid="human-progress-next-step"
              value={draft.nextStep}
              rows={2}
              maxLength={MAX_PROGRESS_NEXT_STEP_LENGTH + 200}
              onChange={(event) => setNextStep(event.target.value)}
            />
          </label>

          <div className="human-progress-actions">
            <button
              type="button"
              data-testid="human-progress-submit"
              disabled={!enabled}
              onClick={() => {
                void submit();
              }}
            >
              {busy ? "记录中…" : "记录这条进度"}
            </button>
          </div>

          {problems.length === 0 ? null : (
            <ul className="human-progress-refusal" data-testid="human-progress-problems">
              {problems.map((problem) => (
                <li key={problem}>{problem}</li>
              ))}
            </ul>
          )}

          {transport === null ? (
            <p className="human-progress-refusal" data-testid="human-progress-no-transport">
              没有可用的提交通道：请从工单详情页进入，或传入 record。
            </p>
          ) : null}
        </div>
      ) : (
        <p className="human-progress-refusal" data-testid="human-progress-refusal">
          {availability.reason}
        </p>
      )}

      {failure === null ? null : (
        <div className="human-progress-failure" data-testid="human-progress-failure" role="alert">
          <p data-testid="human-progress-failure-message">{failure.message}</p>
          {failure.reloadRequired ? (
            <button
              type="button"
              data-testid="human-progress-reload"
              onClick={() => props.onReload?.()}
            >
              重新读取工单
            </button>
          ) : null}
        </div>
      )}

      <div className="human-progress-history" data-testid="human-progress-history">
        <h4>历史记录</h4>
        {history.length === 0 ? (
          <p data-testid="human-progress-empty">还没有人工进度记录。记录会按时间追加，不会覆盖上一条。</p>
        ) : (
          <ol className="human-progress-entries">
            {history.map((entry) => (
              <li key={entry.id} data-testid="human-progress-entry" data-seq={entry.seq}>
                <p className="human-progress-entry-head">
                  第 {entry.seq} 条 · {formatRecordedAt(entry.recordedAt)} · {entry.recordedBy}
                </p>
                <p className="human-progress-entry-summary">{entry.summary}</p>
                {entry.blockers.length === 0 ? null : (
                  <p className="human-progress-entry-blockers">
                    阻塞：{entry.blockers.join("；")}
                  </p>
                )}
                {entry.nextStep === null || entry.nextStep === "" ? null : (
                  <p className="human-progress-entry-next">下一步：{entry.nextStep}</p>
                )}
              </li>
            ))}
          </ol>
        )}
      </div>
    </section>
  );
}
