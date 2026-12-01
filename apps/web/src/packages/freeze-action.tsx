/**
 * Freezing a published task package revision.
 *
 * Freezing is a dispatch-control action, not an edit and not a kill switch: it
 * stops this revision from being handed to *new* runs and leaves every run that
 * already exists exactly where it is. That asymmetry is the whole reason this
 * screen needs more than a button, and it drives the four rules below.
 *
 * 1. **Freezing is per revision and cannot be repeated.** The unit is one
 *    published revision with one hash, not the package. A freeze carries the
 *    reason it was recorded under, so "freeze again with a different reason" is
 *    a conflict to be shown, never a silent second row.
 * 2. **Nobody is stopped by this screen.** Existing runs keep running. The panel
 *    says so in words, shows each active run with the disposition 「继续运行」,
 *    and never renders a state as terminated — the operator may have to stop
 *    those runs by hand, but that is a different decision with a different audit
 *    trail, and pretending this button did it would hide the work still owed.
 * 3. **The permission is the server's.** `allowed` arrives from the caller
 *    (derived from `workOrder.dispatch` and the current freeze state); we do not
 *    widen it locally and we do not re-derive it from a role name.
 * 4. **History stays readable.** Freezing is a tombstone on one revision; the
 *    older publications, their hashes and the freeze record itself remain
 *    browsable afterwards. The panel keeps the history mounted and points at it
 *    rather than replacing the page with a "done" screen.
 */
import { useMemo, useRef, useState, type ReactElement } from "react";

import { ApiRequestError, DEFAULT_BASE_PREFIX, toDisplayMessage } from "../lib/http.ts";
import type { ShellRoute } from "../shell.tsx";

/** Matches the server's `MAX_FREEZE_REASON_LENGTH`. */
export const MAX_FREEZE_REASON_LENGTH = 500;

/** Work order states that mean a run exists at freeze time. Mirrors the server. */
export const ACTIVE_RUN_STATES = ["queued", "running", "waiting_input", "canceling"] as const;
export type ActiveRunState = (typeof ACTIVE_RUN_STATES)[number];

export const RUN_STATE_LABELS: Readonly<Record<string, string>> = {
  draft: "草稿",
  ready: "待派工",
  queued: "已入队",
  running: "运行中",
  waiting_input: "等待输入",
  canceling: "取消中",
  review: "待评审",
  blocked: "受阻",
  failed: "失败",
  done: "已完成",
  canceled: "已取消",
};

/**
 * What happens to a run when its package is frozen.
 *
 * There is exactly one outcome for anything already in flight: nothing. The
 * label is a sentence, not a state word, because "queued → frozen" would look
 * like a transition the system performed.
 */
export const DISPOSITION_CONTINUES = "continues" as const;

export const DISPOSITION_LABELS: Readonly<Record<string, string>> = {
  continues: "继续运行，不因冻结停止",
};

export const FREEZE_QUERY_KEY = ["packages", "freezes"] as const;

/** What the read side knows about an existing freeze. */
export interface FreezeSnapshot {
  readonly id: string;
  readonly packageId: string;
  readonly revision: number;
  readonly sha256: string;
  readonly reason: string;
  readonly frozenBy: string;
  readonly frozenAt: string;
  /** Work order states recorded at freeze time, keyed by work order id. */
  readonly states: Readonly<Record<string, string>>;
  readonly activeIds: readonly string[];
}

/** One row of the freeze history: which revision, when, by whom, why. */
export interface FreezeHistoryRow {
  readonly id: string;
  readonly revision: number;
  readonly sha256: string;
  readonly reason: string;
  readonly frozenBy: string;
  readonly frozenAt: string;
  readonly activeIds: readonly string[];
}

/** What the operator is about to freeze. */
export interface FreezeTarget {
  readonly packageId: string;
  readonly revision: number;
  /** Hash of the publication being frozen, when the caller knows it. */
  readonly sha256?: string | null;
  /** `task_packages.version`, sent as `expectedVersion`. */
  readonly expectedVersion: number;
  /** Server-derived: `workOrder.dispatch` and not already frozen. */
  readonly allowed: boolean;
  /** The freeze already in place for this revision, if any. */
  readonly freeze?: FreezeSnapshot | null;
  /** Runs that existed when the freeze landed (or that exist now, before freezing). */
  readonly activeIds?: readonly string[];
  readonly states?: Readonly<Record<string, string>>;
  /** Human labels for work orders, e.g. `WO-003`. */
  readonly orderLabels?: Readonly<Record<string, string>>;
}

export interface ActiveRunRow {
  readonly workOrderId: string;
  readonly label: string;
  readonly state: string;
  readonly stateLabel: string;
  /** Always `continues`: this screen never stops anything. */
  readonly disposition: typeof DISPOSITION_CONTINUES;
  readonly dispositionLabel: string;
}

export interface FreezeImpact {
  readonly revision: number;
  readonly sha256Short: string | null;
  readonly activeCount: number;
  readonly activeRuns: readonly ActiveRunRow[];
  /** The consequences, in the operator's words, shown before the button. */
  readonly statements: readonly string[];
  /** True when something is in flight and the operator must acknowledge it. */
  readonly requiresAcknowledgement: boolean;
}

export const SHORT_HASH_LENGTH = 12;

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.trim() !== "" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function shortHash(sha256: string | null | undefined): string | null {
  if (typeof sha256 !== "string" || sha256.length < SHORT_HASH_LENGTH) return null;
  return sha256.slice(0, SHORT_HASH_LENGTH);
}

/**
 * What freezing this revision actually does.
 *
 * The statements are deliberately not a summary of the button: they are the four
 * facts an operator has to hold at once — new dispatch stops, running work keeps
 * running, history stays, and undoing this is a new revision.
 */
export function describeFreezeImpact(target: FreezeTarget): FreezeImpact {
  const states = target.states ?? {};
  const activeIds = target.activeIds ?? [];
  const labels = target.orderLabels ?? {};

  const activeRuns: ActiveRunRow[] = activeIds.map((workOrderId) => {
    const state = states[workOrderId] ?? "running";
    return {
      workOrderId,
      label: labels[workOrderId] ?? workOrderId,
      state,
      stateLabel: RUN_STATE_LABELS[state] ?? state,
      disposition: DISPOSITION_CONTINUES,
      dispositionLabel: DISPOSITION_LABELS[DISPOSITION_CONTINUES] as string,
    };
  });

  const statements: string[] = [
    `第 ${target.revision} 版将不再发放给新的运行与领取。`,
    "已入队或正在运行的工单不会被停止；它们继续按原文本执行。",
    "已发布的历史版本、哈希与冻结记录仍然可查。",
    "解冻不是一步操作：要继续推进需要新的修订，冻结记录不会被改写。",
  ];

  return {
    revision: target.revision,
    sha256Short: shortHash(target.sha256 ?? target.freeze?.sha256 ?? null),
    activeCount: activeRuns.length,
    activeRuns,
    statements,
    requiresAcknowledgement: activeRuns.length > 0,
  };
}

/** Whether the submit control should be usable at all. */
export function canSubmitFreeze(target: FreezeTarget, reason: string, acknowledged: boolean): boolean {
  if (!target.allowed) return false;
  if (isFrozen(target)) return false;
  if (reason.trim() === "") return false;
  if (reason.trim().length > MAX_FREEZE_REASON_LENGTH) return false;
  const impact = describeFreezeImpact(target);
  if (impact.requiresAcknowledgement && !acknowledged) return false;
  return true;
}

export function isFrozen(target: FreezeTarget): boolean {
  return target.freeze !== null && target.freeze !== undefined;
}

/** Why the button is off, in one sentence, or `null` when it is on. */
export function freezeRefusal(target: FreezeTarget, reason: string, acknowledged: boolean): string | null {
  if (isFrozen(target)) {
    const freeze = target.freeze as FreezeSnapshot;
    return `第 ${freeze.revision} 版已于 ${freeze.frozenAt} 由 ${freeze.frozenBy} 冻结，不能重复冻结。`;
  }
  // Every unmet condition is reported, not just the first one: an operator staring at a
  // disabled button should not have to fix the form one rejection at a time.
  const reasons: string[] = [];
  if (!target.allowed) reasons.push("冻结需要派工管理权限（workOrder.dispatch），当前账号没有。");
  const trimmed = reason.trim();
  if (trimmed === "") {
    reasons.push("请写明冻结理由：这条记录是后来的人理解「为什么停下」的唯一依据。");
  } else if (trimmed.length > MAX_FREEZE_REASON_LENGTH) {
    reasons.push(`理由最多 ${MAX_FREEZE_REASON_LENGTH} 字，当前 ${trimmed.length} 字。`);
  }
  const impact = describeFreezeImpact(target);
  if (impact.requiresAcknowledgement && !acknowledged) {
    reasons.push(`还有 ${impact.activeCount} 个工单在运行或排队；请先确认你已知晓它们不会被停止。`);
  }
  return reasons.length === 0 ? null : reasons.join(" ");
}

export function validateFreezeReason(reason: string): string | null {
  const trimmed = reason.trim();
  if (trimmed === "") return "请写明冻结理由。";
  if (trimmed.length > MAX_FREEZE_REASON_LENGTH) {
    return `理由最多 ${MAX_FREEZE_REASON_LENGTH} 字，当前 ${trimmed.length} 字。`;
  }
  return null;
}

/** The line shown once a freeze exists, before the operator tries anything. */
export function frozenNotice(freeze: FreezeSnapshot): string {
  const active = freeze.activeIds.length;
  return active === 0
    ? `第 ${freeze.revision} 版已冻结（${freeze.frozenAt}，${freeze.frozenBy}）：${freeze.reason}。冻结时没有在途工单；历史版本仍可查看。`
    : `第 ${freeze.revision} 版已冻结（${freeze.frozenAt}，${freeze.frozenBy}）：${freeze.reason}。冻结时有 ${active} 个工单在途，它们没有被停止，需要人工处理。`;
}

/** History rows, newest revision first, with the frozen one marked. */
export function describeFreezeHistory(
  rows: readonly FreezeHistoryRow[],
): Array<FreezeHistoryRow & { revLabel: string; hashShort: string; activeCount: number }> {
  return [...rows]
    .sort((left, right) => right.revision - left.revision)
    .map((row) => ({
      ...row,
      revLabel: `第 ${row.revision} 版`,
      hashShort: shortHash(row.sha256) ?? row.sha256.slice(0, SHORT_HASH_LENGTH),
      activeCount: row.activeIds.length,
    }));
}

export function normalizeFreezeSnapshot(raw: unknown): FreezeSnapshot | null {
  const record = asRecord(raw);
  const id = asString(record.id);
  const revision = asNumber(record.revision);
  if (id === "" || revision <= 0) return null;
  const states = asRecord(record.states);
  const cleanStates: Record<string, string> = {};
  for (const [key, value] of Object.entries(states)) {
    if (typeof value === "string") cleanStates[key] = value;
  }
  return {
    id,
    packageId: asString(record.packageId),
    revision,
    sha256: asString(record.sha256),
    reason: asString(record.reason),
    frozenBy: asString(record.frozenBy),
    frozenAt: asString(record.frozenAt),
    states: cleanStates,
    activeIds: Array.isArray(record.activeIds)
      ? record.activeIds.filter((entry): entry is string => typeof entry === "string")
      : [],
  };
}

export function normalizeFreezeHistory(raw: unknown): FreezeHistoryRow[] {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(asRecord(raw).freezes)
      ? (asRecord(raw).freezes as unknown[])
      : [];
  const rows: FreezeHistoryRow[] = [];
  for (const entry of list) {
    const snapshot = normalizeFreezeSnapshot(entry);
    if (snapshot === null) continue;
    rows.push({
      id: snapshot.id,
      revision: snapshot.revision,
      sha256: snapshot.sha256,
      reason: snapshot.reason,
      frozenBy: snapshot.frozenBy,
      frozenAt: snapshot.frozenAt,
      activeIds: snapshot.activeIds,
    });
  }
  return rows;
}

// --- transport -------------------------------------------------------------

export interface FreezeRequest {
  readonly reason: string;
  readonly expectedVersion: number;
  readonly commandKey: string;
}

export interface FreezeResponse {
  readonly freeze: FreezeSnapshot;
  readonly activeIds: readonly string[];
  readonly reused: boolean;
  readonly alreadyFrozen: boolean;
}

export interface FreezeTransport {
  freeze(packageId: string, revision: number, request: FreezeRequest): Promise<FreezeResponse>;
}

export interface FreezeLoader {
  load(): Promise<{ freeze: FreezeSnapshot | null; history: FreezeHistoryRow[] }>;
}

function classifyStatusKind(status: number): "unauthenticated" | "forbidden" | "conflict" | "invalid" | "server" | "unknown" {
  if (status === 401) return "unauthenticated";
  if (status === 403 || status === 404) return "forbidden";
  if (status === 409) return "conflict";
  if (status === 422) return "invalid";
  if (status >= 500) return "server";
  return "unknown";
}

function authHeaders(options: {
  getAccessToken?: () => string | null | undefined;
  json?: boolean;
}): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (options.json === true) headers["content-type"] = "application/json";
  const token = options.getAccessToken?.();
  if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;
  return headers;
}

export function createFreezeTransport(options: {
  projectId: string;
  basePrefix?: string;
  fetch?: typeof globalThis.fetch;
  getAccessToken?: () => string | null | undefined;
}): FreezeTransport {
  const projectId = options.projectId.trim();
  if (projectId === "") throw new TypeError("freeze transport needs a projectId");
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  return {
    async freeze(packageId, revision, request) {
      const url =
        `${basePrefix}/projects/${encodeURIComponent(projectId)}/packages/${encodeURIComponent(packageId)}` +
        `/revisions/${revision}/freeze`;
      const response = await fetchImpl(url, {
        method: "POST",
        headers: authHeaders({ getAccessToken: options.getAccessToken, json: true }),
        credentials: "same-origin",
        body: JSON.stringify({
          reason: request.reason,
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
      if (!response.ok) {
        const record = asRecord(body);
        const kind = classifyStatusKind(response.status);
        throw new ApiRequestError({
          code: typeof record.code === "string" ? (record.code as never) : "INTERNAL",
          status: response.status,
          kind,
          message:
            typeof record.message === "string" && record.message !== ""
              ? record.message
              : toDisplayMessage({ kind } as unknown),
          requestId: typeof record.requestId === "string" ? record.requestId : headerRequestId,
          details: record.details,
          retryable: response.status >= 500,
        });
      }
      const record = asRecord(body);
      const snapshot = normalizeFreezeSnapshot(record.freeze ?? record);
      if (snapshot === null) throw new TypeError("freeze response did not contain a freeze record");
      return {
        freeze: snapshot,
        activeIds: Array.isArray(record.activeIds)
          ? record.activeIds.filter((entry): entry is string => typeof entry === "string")
          : snapshot.activeIds,
        reused: record.reused === true,
        alreadyFrozen: record.alreadyFrozen === true,
      };
    },
  };
}

export function createFreezeLoader(options: {
  projectId: string;
  packageId: string;
  basePrefix?: string;
  fetch?: typeof globalThis.fetch;
  getAccessToken?: () => string | null | undefined;
}): FreezeLoader {
  const projectId = options.projectId.trim();
  const packageId = options.packageId.trim();
  if (projectId === "") throw new TypeError("freeze loader needs a projectId");
  if (packageId === "") throw new TypeError("freeze loader needs a packageId");
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  return {
    async load() {
      const url =
        `${basePrefix}/projects/${encodeURIComponent(projectId)}/packages/${encodeURIComponent(packageId)}/freezes`;
      const response = await fetchImpl(url, {
        method: "GET",
        headers: authHeaders({ getAccessToken: options.getAccessToken }),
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
        const record = asRecord(body);
        const kind = classifyStatusKind(response.status);
        throw new ApiRequestError({
          code: typeof record.code === "string" ? (record.code as never) : "INTERNAL",
          status: response.status,
          kind,
          message:
            typeof record.message === "string" && record.message !== ""
              ? record.message
              : toDisplayMessage({ kind } as unknown),
          requestId: typeof record.requestId === "string" ? record.requestId : headerRequestId,
          details: record.details,
          retryable: response.status >= 500,
        });
      }
      const history = normalizeFreezeHistory(body);
      return { freeze: history.length === 0 ? null : (normalizeFreezeSnapshot(listOf(body)[0]) ?? null), history };
    },
  };
}

function listOf(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  const record = asRecord(raw);
  return Array.isArray(record.freezes) ? (record.freezes as unknown[]) : [];
}

// --- failures --------------------------------------------------------------

export interface FreezeFailure {
  readonly message: string;
  readonly kind: "forbidden" | "conflict" | "invalid" | "stale" | "offline" | "server" | "unknown";
  readonly stale: boolean;
  readonly retryable: boolean;
  /** True when the revision turned out to be frozen already: show it as done. */
  readonly alreadyFrozen: boolean;
}

export function classifyFreezeFailure(error: unknown): FreezeFailure {
  if (error instanceof ApiRequestError) {
    const stale = error.code === "STALE_VERSION";
    const alreadyFrozen = error.code === "CONFLICT" && /冻结/.test(error.message);
    const kind: FreezeFailure["kind"] =
      error.kind === "forbidden"
        ? "forbidden"
        : stale
          ? "stale"
          : error.kind === "conflict"
            ? "conflict"
            : error.kind === "invalid"
              ? "invalid"
              : error.kind === "network" || error.kind === "timeout" || error.kind === "unavailable"
                ? "offline"
                : error.kind === "server"
                  ? "server"
                  : "unknown";
    return {
      // A refusal explains itself better than the generic fallback, so a 403 or a
      // server-side conflict keeps the server's wording: swallowing "你没有权限" into
      // "出错了" hides the one thing the operator needs to know.
      message: stale
        ? "任务包在你确认期间被改过，冻结没有提交；请刷新后按最新版本再决定。"
        : kind === "forbidden" || alreadyFrozen
          ? error.message
          : toDisplayMessage(error),
      kind,
      stale,
      retryable: error.retryable && !stale,
      alreadyFrozen,
    };
  }
  return {
    message: toDisplayMessage(error),
    kind: "unknown",
    stale: false,
    retryable: false,
    alreadyFrozen: false,
  };
}

// --- component -------------------------------------------------------------

export function mintFreezeKey(prefix = "freeze"): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID();
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface FreezePackageActionProps {
  readonly packageId: string;
  readonly revision: number;
  /** Server-derived: the caller may freeze. */
  readonly allowed: boolean;
  readonly sha256?: string | null;
  readonly expectedVersion: number;
  readonly freeze?: FreezeSnapshot | null;
  readonly activeIds?: readonly string[];
  readonly states?: Readonly<Record<string, string>>;
  readonly orderLabels?: Readonly<Record<string, string>>;
  readonly transport?: FreezeTransport;
  readonly history?: readonly FreezeHistoryRow[];
  /** Called after a freeze lands so the caller can refetch dispatch-claimable flags. */
  readonly onFrozen?: (response: FreezeResponse) => void;
}

export function FreezePackageAction(props: FreezePackageActionProps): ReactElement {
  const target: FreezeTarget = {
    packageId: props.packageId,
    revision: props.revision,
    sha256: props.sha256 ?? null,
    expectedVersion: props.expectedVersion,
    allowed: props.allowed,
    freeze: props.freeze ?? null,
    activeIds: props.activeIds ?? [],
    states: props.states ?? {},
    orderLabels: props.orderLabels ?? {},
  };

  const [reason, setReason] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const [failure, setFailure] = useState<FreezeFailure | null>(null);
  const [busy, setBusy] = useState(false);
  const [landed, setLanded] = useState<FreezeResponse | null>(null);
  // Kept across a failed attempt so a retry replays instead of writing a second
  // freeze under a different reason.
  const commandKey = useRef(mintFreezeKey());

  const impact = useMemo(() => describeFreezeImpact(target), [props.revision, props.activeIds, props.states]);

  const frozen = isFrozen(target);
  const refusal = freezeRefusal(target, reason, acknowledged);
  const enabled = canSubmitFreeze(target, reason, acknowledged) && !busy && props.transport !== undefined;

  const submit = async () => {
    if (props.transport === undefined) return;
    const invalid = validateFreezeReason(reason);
    if (invalid !== null) {
      setFailure({ message: invalid, kind: "invalid", stale: false, retryable: false, alreadyFrozen: false });
      return;
    }
    if (!canSubmitFreeze(target, reason, acknowledged)) return;
    setBusy(true);
    setFailure(null);
    try {
      const response = await props.transport.freeze(props.packageId, props.revision, {
        reason: reason.trim(),
        expectedVersion: props.expectedVersion,
        commandKey: commandKey.current,
      });
      commandKey.current = mintFreezeKey();
      setLanded(response);
      setReason("");
      setAcknowledged(false);
      props.onFrozen?.(response);
    } catch (error) {
      setFailure(classifyFreezeFailure(error));
    } finally {
      setBusy(false);
    }
  };

  const effectiveFreeze = landed?.freeze ?? target.freeze ?? null;
  const history = describeFreezeHistory(props.history ?? []);
  const shown = effectiveFreeze ?? null;

  return (
    <section
      className="freeze-action"
      aria-labelledby="freeze-heading"
      data-testid="freeze-action"
      data-frozen={shown === null ? "false" : "true"}
    >
      <h3 id="freeze-heading">冻结第 {props.revision} 版</h3>

      <p className="freeze-meta" data-testid="freeze-meta">
        第 {props.revision} 版
        {impact.sha256Short === null ? null : ` · 哈希 ${impact.sha256Short}`}
        {shown === null ? " · 可领取" : " · 已冻结"}
      </p>

      {shown === null ? null : (
        <p className="freeze-frozen" role="status" data-testid="freeze-notice">
          {frozenNotice(shown)}
        </p>
      )}

      <ul className="freeze-effects" data-testid="freeze-effects">
        {impact.statements.map((statement) => (
          <li key={statement} data-testid="freeze-effect">
            {statement}
          </li>
        ))}
      </ul>

      {impact.activeRuns.length === 0 ? (
        <p className="freeze-no-runs" data-testid="freeze-no-runs">
          冻结时没有排队或运行中的工单。
        </p>
      ) : (
        <>
          <p className="freeze-runs-intro" data-testid="freeze-runs-intro">
            有 {impact.activeCount} 个工单在冻结时会处于在途状态。它们不会被停止：
          </p>
          <table className="freeze-runs" data-testid="freeze-runs">
            <thead>
              <tr>
                <th scope="col">工单</th>
                <th scope="col">当前状态</th>
                <th scope="col">冻结后的处置</th>
              </tr>
            </thead>
            <tbody>
              {impact.activeRuns.map((run) => (
                <tr key={run.workOrderId} data-testid={`freeze-run-${run.workOrderId}`}>
                  <td>{run.label}</td>
                  <td>{run.stateLabel}</td>
                  <td data-disposition={run.disposition}>{run.dispositionLabel}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {shown !== null ? null : (
        <>
          <label className="freeze-reason">
            <span>冻结理由</span>
            <textarea
              name="reason"
              value={reason}
              data-testid="freeze-reason"
              maxLength={MAX_FREEZE_REASON_LENGTH}
              placeholder="例如：方案第 3 节与已批准需求冲突，暂停派工等待修订"
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
          <p className="freeze-count" data-testid="freeze-count">
            {reason.trim().length} / {MAX_FREEZE_REASON_LENGTH}
          </p>

          {impact.requiresAcknowledgement ? (
            <label className="freeze-ack">
              <input
                type="checkbox"
                name="acknowledge"
                checked={acknowledged}
                data-testid="freeze-ack"
                onChange={(event) => setAcknowledged(event.target.checked)}
              />
              <span>
                我已知晓：冻结不会停止上面 {impact.activeCount} 个在途工单，它们需要人工处理。
              </span>
            </label>
          ) : null}

          <div className="freeze-actions">
            <button
              type="button"
              data-testid="freeze-submit"
              disabled={!enabled}
              title={refusal ?? undefined}
              onClick={() => void submit()}
            >
              {busy ? "正在冻结…" : "冻结这一版"}
            </button>
          </div>

          {refusal === null ? null : (
            <p className="freeze-refusal" data-testid="freeze-refusal">
              {refusal}
            </p>
          )}
        </>
      )}

      {failure === null ? null : (
        <p
          className="freeze-error"
          role="alert"
          data-testid="freeze-error"
          data-stale={failure.stale ? "true" : "false"}
        >
          {failure.message}
        </p>
      )}

      <div className="freeze-history" data-testid="freeze-history">
        <h4>冻结历史</h4>
        {history.length === 0 ? (
          <p data-testid="freeze-history-empty">这个任务包还没有冻结记录；历史版本依然可以查看。</p>
        ) : (
          <ol>
            {history.map((row) => (
              <li key={row.id} data-testid={`freeze-history-${row.revision}`}>
                {row.revLabel} · 哈希 {row.hashShort} · {row.frozenAt} 由 {row.frozenBy}：{row.reason}
                {row.activeCount === 0 ? "（冻结时无在途工单）" : `（冻结时 ${row.activeCount} 个工单在途，未停止）`}
              </li>
            ))}
          </ol>
        )}
      </div>
    </section>
  );
}

export function createFreezeActionRoute(
  options: Omit<FreezePackageActionProps, "path">,
): ShellRoute {
  return {
    path: `/packages/:packageId/revisions/:revision/freeze`,
    label: "冻结任务包",
    element: <FreezePackageAction {...options} />,
  };
}
