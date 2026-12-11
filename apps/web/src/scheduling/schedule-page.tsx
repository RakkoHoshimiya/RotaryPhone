/**
 * The schedule view: what we committed to, what the plan now thinks, and what
 * actually happened — side by side, in the project's own time zone.
 *
 * Four rules shape this screen.
 *
 * 1. **The URL is the filter.** `milestone`, `feature`, `owner`, `state`, `focus`
 *    and `cursor` live in the query string, so "一期的、还没排上的、alice 负责的"
 *    is a link. The acceptance line for this screen is precisely about filters
 *    surviving a milestone change, and a filter held only in component state
 *    cannot survive anything.
 *
 * 2. **A filter change resets the cursor, always.** The cursor is a keyset
 *    position valid only for the filter that produced it; carrying it across a
 *    filter either skips rows or repeats them, and "one work order vanished from
 *    the plan" is the hardest bug in this app to report. `withSchedulePatch`
 *    clears it unless the patch names a cursor itself.
 *
 * 3. **Every time is rendered through the project's zone, and every wire value
 *    stays an instant.** `ScheduleView.timeZone` is the IANA zone the server
 *    says this project keeps; the API sends UTC timestamps and the date columns
 *    it already resolved (`startLocalDate`). Formatting here — never in the API —
 *    is what makes "周一开始" mean the same thing to a reader in Berlin and one
 *    in Shanghai. Without a zone nothing is rendered as a local time; the raw
 *    instant is shown instead of a guess.
 *
 * 4. **"Not scheduled" and "late" are different facts.** An order the forecast
 *    could not place has no dates at all — rendering it as "on time" or as a
 *    zero-day deviation would be a lie. It gets its own reason sentence, and the
 *    deviation column says 未排期 rather than 0.
 *
 * The owner filter is narrower than it looks: RP-P07 does not project an owner
 * onto a schedule entry, so `owner` narrows the rows *already loaded* and the
 * header says so. Silently dropping the parameter would be worse — the reader
 * would believe the plan only had three rows.
 */
import { useMemo, useState, type ReactElement } from "react";
import { Link } from "react-router-dom";
import { useInfiniteQuery } from "@tanstack/react-query";

import { ApiRequestError, DEFAULT_BASE_PREFIX, isApiRequestError, toDisplayMessage,
  toStaticMessage,
} from "../lib/http.ts";
import type { ShellRoute } from "../shell.tsx";

/** Reasons the scheduler can leave a work order unplaced. Mirrors 042/043. */
export const SCHEDULE_REASONS = [
  "scheduled",
  "completed",
  "in_progress",
  "dependency_unknown",
  "dependency_not_done",
  "missing_estimate",
  "missing_resource",
  "no_calendar",
  "resource_conflict",
  "no_capacity",
] as const;

export type ScheduleReason = (typeof SCHEDULE_REASONS)[number];

/** Reasons that mean "the plan could not place this order". */
export const UNPLACED_REASONS: readonly ScheduleReason[] = [
  "dependency_unknown",
  "dependency_not_done",
  "missing_estimate",
  "missing_resource",
  "no_calendar",
  "resource_conflict",
  "no_capacity",
];

export const REASON_LABELS: Readonly<Record<ScheduleReason, string>> = {
  scheduled: "已排上",
  completed: "已完成",
  in_progress: "进行中",
  dependency_unknown: "前置原因未知",
  dependency_not_done: "前置未完成",
  missing_estimate: "缺估算",
  missing_resource: "缺执行资源",
  no_calendar: "缺工作日历",
  resource_conflict: "资源冲突",
  no_capacity: "容量不足",
};

/** The four things this page can focus on, without inventing new server filters. */
export const SCHEDULE_FOCUSES = ["all", "unplaced", "late", "missing-estimate"] as const;
export type ScheduleFocus = (typeof SCHEDULE_FOCUSES)[number];

export const FOCUS_LABELS: Readonly<Record<ScheduleFocus, string>> = {
  all: "全部",
  unplaced: "未排期",
  late: "比基线晚",
  "missing-estimate": "缺估算",
};

export const SCHEDULE_PAGE_SIZE = 50;
export const MAX_SCHEDULE_PAGE_SIZE = 200;

export const SCHEDULE_QUERY_KEY = ["schedule", "list"] as const;

export interface ScheduleResource {
  kind: string;
  id: string;
}

export interface SchedulePlacement {
  startsAt: string | null;
  endsAt: string | null;
  startLocalDate: string | null;
  reason: ScheduleReason;
  placedHours: number;
  resource: ScheduleResource | null;
}

export interface ScheduleEntry {
  workOrderId: string;
  number: number;
  key: string;
  state: string;
  mode: string;
  featureId: string | null;
  baseline: (SchedulePlacement & {
    plannedStart: string | null;
    estimateHours: number | null;
    weight: number | null;
  }) | null;
  forecast: (SchedulePlacement & { conflictWith: string | null }) | null;
  actual: {
    startedAt: string | null;
    endedAt: string | null;
    source: "events" | "none";
    startEventSeq: string | null;
  };
  deviation: { deltaHours: number; deltaDays: number | null; late: boolean } | null;
  blockedBy: readonly { workOrderId: string; number: number; key: string; state: string }[];
  blockingIds: readonly string[];
}

export interface SchedulePage {
  projectId: string;
  timeZone: string;
  baselineId: string | null;
  baselineScheduleVersion: number | null;
  forecastId: string | null;
  forecastInputVersion: number | null;
  forecastStale: boolean;
  baselineStale: boolean;
  entries: readonly ScheduleEntry[];
  unscheduledIds: readonly string[];
  missingEstimateIds: readonly string[];
  eventWatermark: string;
  nextCursor: string | null;
  hasMore: boolean;
}

export interface ScheduleQuery {
  milestoneId: string | null;
  featureId: string | null;
  /** Narrows the rows already loaded; RP-P07 has no owner field (see the header note). */
  ownerId: string | null;
  states: readonly string[];
  focus: ScheduleFocus;
  cursor: string | null;
  limit: number;
}

export type ScheduleLoader = (query: ScheduleQuery) => Promise<SchedulePage>;

export interface ScheduleOption {
  id: string;
  label: string;
  /** Present on feature options so a milestone change can drop a stale feature. */
  milestoneId?: string | null;
  ownerId?: string | null;
}

/** Where a work order is opened. Stable id only. */
export function orderPath(workOrderId: string): string {
  return `/work-orders/${encodeURIComponent(workOrderId)}`;
}

/** The per-feature slice of this page. */
export function featureSchedulePath(featureId: string): string {
  return `/features/${encodeURIComponent(featureId)}/schedule`;
}

function emptyToNull(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

export function parseScheduleQuery(search: string): { query: ScheduleQuery; ignored: string[] } {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const ignored: string[] = [];

  const focusRaw = emptyToNull(params.get("focus"));
  let focus: ScheduleFocus = "all";
  if (focusRaw !== null) {
    if ((SCHEDULE_FOCUSES as readonly string[]).includes(focusRaw)) {
      focus = focusRaw as ScheduleFocus;
    } else {
      ignored.push("focus");
    }
  }

  const states = (emptyToNull(params.get("state")) ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value !== "");

  const parsedLimit = Number.parseInt(params.get("limit") ?? "", 10);
  const limit =
    Number.isInteger(parsedLimit) && parsedLimit > 0 && parsedLimit <= MAX_SCHEDULE_PAGE_SIZE
      ? parsedLimit
      : SCHEDULE_PAGE_SIZE;

  const cursor = emptyToNull(params.get("cursor"));

  for (const key of params.keys()) {
    if (!["milestone", "feature", "owner", "state", "focus", "cursor", "limit"].includes(key)) {
      if (!ignored.includes(key)) ignored.push(key);
    }
  }

  return {
    query: {
      milestoneId: emptyToNull(params.get("milestone")),
      featureId: emptyToNull(params.get("feature")),
      ownerId: emptyToNull(params.get("owner")),
      states,
      focus,
      cursor,
      limit,
    },
    ignored,
  };
}

export function scheduleSearch(query: ScheduleQuery): string {
  const params = new URLSearchParams();
  if (query.milestoneId !== null) params.set("milestone", query.milestoneId);
  if (query.featureId !== null) params.set("feature", query.featureId);
  if (query.ownerId !== null) params.set("owner", query.ownerId);
  if (query.states.length > 0) params.set("state", query.states.join(","));
  if (query.focus !== "all") params.set("focus", query.focus);
  if (query.cursor !== null) params.set("cursor", query.cursor);
  if (query.limit !== SCHEDULE_PAGE_SIZE) params.set("limit", String(query.limit));
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
}

/** Whether anything narrows the page. The cursor is not a narrowing. */
export function isScheduleFiltered(query: ScheduleQuery): boolean {
  return (
    query.milestoneId !== null ||
    query.featureId !== null ||
    query.ownerId !== null ||
    query.states.length > 0 ||
    query.focus !== "all"
  );
}

const EMPTY_QUERY: ScheduleQuery = {
  milestoneId: null,
  featureId: null,
  ownerId: null,
  states: [],
  focus: "all",
  cursor: null,
  limit: SCHEDULE_PAGE_SIZE,
};

/**
 * A filter change invalidates the cursor.
 *
 * Paging is not a filter change, so a patch that names a cursor keeps it; every
 * other patch — including an empty one — drops it.
 */
export function withSchedulePatch(query: ScheduleQuery, patch: Partial<ScheduleQuery>): ScheduleQuery {
  const next: ScheduleQuery = {
    ...query,
    ...patch,
    cursor: patch.cursor === undefined ? null : patch.cursor,
  };
  if (next.milestoneId === "") next.milestoneId = null;
  if (next.featureId === "") next.featureId = null;
  if (next.ownerId === "") next.ownerId = null;
  return next;
}

export function clearScheduleFilters(query: ScheduleQuery): ScheduleQuery {
  return { ...EMPTY_QUERY, limit: query.limit };
}

function toReason(raw: unknown): ScheduleReason {
  return typeof raw === "string" && (SCHEDULE_REASONS as readonly string[]).includes(raw)
    ? (raw as ScheduleReason)
    : "no_capacity";
}

function toIsoOrNull(raw: unknown): string | null {
  return typeof raw === "string" && raw !== "" ? raw : null;
}

function toNumberOrNull(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function toResource(raw: unknown): ScheduleResource | null {
  const record = asRecord(raw);
  const kind = typeof record.kind === "string" ? record.kind : null;
  const id = typeof record.id === "string" ? record.id : null;
  return kind === null || id === null ? null : { kind, id };
}

function toPlacement(raw: unknown): SchedulePlacement | null {
  if (raw === null || raw === undefined) return null;
  const record = asRecord(raw);
  return {
    startsAt: toIsoOrNull(record.startsAt),
    endsAt: toIsoOrNull(record.endsAt),
    startLocalDate: typeof record.startLocalDate === "string" ? record.startLocalDate : null,
    reason: toReason(record.reason),
    placedHours: typeof record.placedHours === "number" ? record.placedHours : 0,
    resource: toResource(record.resource),
  };
}

function toBlockedBy(raw: unknown): { workOrderId: string; number: number; key: string; state: string }[] {
  if (!Array.isArray(raw)) return [];
  const rows: { workOrderId: string; number: number; key: string; state: string }[] = [];
  for (const item of raw) {
    const record = asRecord(item);
    const workOrderId = typeof record.workOrderId === "string" ? record.workOrderId : "";
    if (workOrderId === "") continue;
    rows.push({
      workOrderId,
      number: typeof record.number === "number" ? record.number : 0,
      key: typeof record.key === "string" && record.key !== "" ? record.key : workOrderId,
      state: typeof record.state === "string" ? record.state : "",
    });
  }
  return rows;
}

/**
 * Normalises one page.
 *
 * An entry without a work order id is dropped rather than rendered as
 * `undefined`; a half-broken page should still tell the truth about the rows it
 * does have.
 */
export function normalizeSchedulePage(raw: unknown): SchedulePage {
  if (typeof raw !== "object" || raw === null) {
    throw new TypeError("schedule response must be an object");
  }
  const record = raw as Record<string, unknown>;
  const rows = Array.isArray(record.entries) ? record.entries : [];
  const entries: ScheduleEntry[] = [];
  for (const row of rows) {
    const entry = asRecord(row);
    const workOrderId = typeof entry.workOrderId === "string" ? entry.workOrderId : "";
    if (workOrderId === "") continue;
    const baselineRaw = entry.baseline;
    const forecastRaw = entry.forecast;
    const deviation = asRecord(entry.deviation);
    const actual = asRecord(entry.actual);
    const baseline = toPlacement(baselineRaw);
    const forecast = toPlacement(forecastRaw);
    entries.push({
      workOrderId,
      number: typeof entry.number === "number" ? entry.number : 0,
      key: typeof entry.key === "string" && entry.key !== "" ? entry.key : workOrderId,
      state: typeof entry.state === "string" ? entry.state : "",
      mode: typeof entry.mode === "string" ? entry.mode : "",
      featureId: typeof entry.featureId === "string" && entry.featureId !== "" ? entry.featureId : null,
      baseline:
        baseline === null
          ? null
          : {
              ...baseline,
              plannedStart: typeof asRecord(baselineRaw).plannedStart === "string" ? (asRecord(baselineRaw).plannedStart as string) : null,
              estimateHours: toNumberOrNull(asRecord(baselineRaw).estimateHours),
              weight: toNumberOrNull(asRecord(baselineRaw).weight),
            },
      forecast:
        forecast === null
          ? null
          : {
              ...forecast,
              conflictWith:
                typeof asRecord(forecastRaw).conflictWith === "string"
                  ? (asRecord(forecastRaw).conflictWith as string)
                  : null,
            },
      actual: {
        startedAt: toIsoOrNull(actual.startedAt),
        endedAt: toIsoOrNull(actual.endedAt),
        source: actual.source === "events" ? "events" : "none",
        startEventSeq: toIsoOrNull(actual.startEventSeq),
      },
      deviation:
        entry.deviation === null || entry.deviation === undefined
          ? null
          : {
              deltaHours: typeof deviation.deltaHours === "number" ? deviation.deltaHours : 0,
              deltaDays: toNumberOrNull(deviation.deltaDays),
              late: deviation.late === true,
            },
      blockedBy: toBlockedBy(entry.blockedBy),
      blockingIds: Array.isArray(entry.blockingIds)
        ? entry.blockingIds.filter((value): value is string => typeof value === "string")
        : [],
    });
  }
  const nextCursor = emptyToNull(typeof record.nextCursor === "string" ? record.nextCursor : null);
  return {
    projectId: typeof record.projectId === "string" ? record.projectId : "",
    timeZone: typeof record.timeZone === "string" && record.timeZone !== "" ? record.timeZone : "UTC",
    baselineId: typeof record.baselineId === "string" && record.baselineId !== "" ? record.baselineId : null,
    baselineScheduleVersion: toNumberOrNull(record.baselineScheduleVersion),
    forecastId: typeof record.forecastId === "string" && record.forecastId !== "" ? record.forecastId : null,
    forecastInputVersion: toNumberOrNull(record.forecastInputVersion),
    forecastStale: record.forecastStale === true,
    baselineStale: record.baselineStale === true,
    entries,
    unscheduledIds: Array.isArray(record.unscheduledIds)
      ? record.unscheduledIds.filter((value): value is string => typeof value === "string")
      : [],
    missingEstimateIds: Array.isArray(record.missingEstimateIds)
      ? record.missingEstimateIds.filter((value): value is string => typeof value === "string")
      : [],
    eventWatermark: typeof record.eventWatermark === "string" ? record.eventWatermark : "0",
    nextCursor,
    hasMore: record.hasMore === true && nextCursor !== null,
  };
}

/**
 * Formats an instant in an IANA zone as `YYYY-MM-DD HH:mm`.
 *
 * Returns null for a missing instant, and the raw string when the zone or the
 * instant cannot be parsed — a wrong local time is worse than an obvious one.
 */
export function formatInZone(instant: string | null, timeZone: string): string | null {
  if (instant === null) return null;
  const parsed = new Date(instant);
  if (Number.isNaN(parsed.getTime())) return instant;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(parsed);
  } catch {
    return instant;
  }
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  const year = pick("year");
  const month = pick("month");
  const day = pick("day");
  const hour = pick("hour") === "24" ? "00" : pick("hour");
  const minute = pick("minute");
  if (year === "" || month === "" || day === "") return instant;
  return `${year}-${month}-${day} ${hour}:${minute}`;
}

/** Formats the local date of a placement; never falls back to the instant. */
export function formatPlacementDate(
  placement: { startLocalDate: string | null; startsAt: string | null } | null,
  timeZone: string,
): string | null {
  if (placement === null) return null;
  if (placement.startLocalDate !== null) return placement.startLocalDate;
  const formatted = formatInZone(placement.startsAt, timeZone);
  return formatted === null ? null : formatted.slice(0, 10);
}

export function reasonLabel(reason: ScheduleReason): string {
  return REASON_LABELS[reason] ?? reason;
}

export function isUnplaced(entry: ScheduleEntry): boolean {
  if (entry.forecast === null) return false;
  return (UNPLACED_REASONS as readonly string[]).includes(entry.forecast.reason);
}

export function isMissingEstimate(entry: ScheduleEntry): boolean {
  const estimate = entry.baseline?.estimateHours ?? null;
  return estimate === null || estimate <= 0;
}

export function isLate(entry: ScheduleEntry): boolean {
  return entry.deviation !== null && entry.deviation.late;
}

/** Whether a row belongs to the current focus. Pure, so the loader can reuse it. */
export function matchesFocus(entry: ScheduleEntry, focus: ScheduleFocus): boolean {
  switch (focus) {
    case "unplaced":
      return isUnplaced(entry);
    case "late":
      return isLate(entry);
    case "missing-estimate":
      return isMissingEstimate(entry);
    default:
      return true;
  }
}

/**
 * What the deviation column says.
 *
 * Three distinct outcomes, never collapsed: no baseline ("没有基线"),
 * no current placement ("未排期"), and a number of days. A zero-day deviation is
 * only shown when there really is a zero-day difference.
 */
export function deviationText(
  entry: ScheduleEntry,
): { text: string; tone: "none" | "unplaced" | "late" | "ontime"; days: number | null } {
  if (entry.baseline === null) return { text: "没有基线", tone: "none", days: null };
  if (entry.forecast === null) return { text: "没有预计", tone: "none", days: null };
  if (isUnplaced(entry)) return { text: "未排期", tone: "unplaced", days: null };
  if (entry.deviation === null) return { text: "无法比较", tone: "none", days: null };
  const days = entry.deviation.deltaDays;
  if (days === null) {
    const hours = entry.deviation.deltaHours;
    const rounded = Math.round(hours);
    return { text: `${rounded === 0 ? "无偏差" : `${rounded > 0 ? "+" : ""}${rounded} 小时`}`, tone: entry.deviation.late ? "late" : "ontime", days: null };
  }
  if (days === 0) return { text: "无偏差", tone: "ontime", days: 0 };
  return {
    text: days > 0 ? `晚 ${days} 天` : `早 ${Math.abs(days)} 天`,
    tone: entry.deviation.late ? "late" : "ontime",
    days,
  };
}

/** One sentence for a row: why it has no dates, or what it will take. */
export function entryExplanation(entry: ScheduleEntry): string | null {
  if (entry.forecast === null) {
    return entry.baseline === null
      ? "这张工单既不在已发布基线里，也没有当前预计。"
      : "当前没有预计快照；下面显示的是上一次发布的基线。";
  }
  if (isUnplaced(entry)) {
    const reason = reasonLabel(entry.forecast.reason);
    const upstream = entry.blockedBy.map((row) => row.key).join("、");
    return upstream === ""
      ? `当前预计没能排上：${reason}。`
      : `当前预计没能排上：${reason}（取决于 ${upstream}）。`;
  }
  return null;
}

export interface ScheduleLoaderOptions {
  projectId: string;
  basePrefix?: string;
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  getAccessToken?: () => string | null | undefined;
  limit?: number;
}

/**
 * `GET /api/v1/projects/{projectId}/schedule?…`
 *
 * The owner parameter is deliberately **not** sent: RP-P07 does not accept it,
 * and a parameter the server ignores would make the screen claim a filter it
 * never applied. Owner narrowing happens over loaded rows and says so.
 */
export function createScheduleLoader(options: ScheduleLoaderOptions): ScheduleLoader {
  const projectId = typeof options.projectId === "string" ? options.projectId.trim() : "";
  if (projectId === "") throw new TypeError("schedule loader needs a projectId");
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const defaultLimit = options.limit ?? SCHEDULE_PAGE_SIZE;

  return async (query) => {
    const size = Number.isInteger(query.limit) && query.limit > 0 ? query.limit : defaultLimit;
    const search = new URLSearchParams({ limit: String(size) });
    if (query.milestoneId !== null) search.set("milestoneId", query.milestoneId);
    if (query.featureId !== null) search.set("featureId", query.featureId);
    if (query.states.length > 0) search.set("states", query.states.join(","));
    if (query.cursor !== null) search.set("cursor", query.cursor);

    const headers: Record<string, string> = { accept: "application/json" };
    const token = options.getAccessToken?.();
    if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;

    const response = await fetchImpl(
      `${basePrefix}/projects/${encodeURIComponent(projectId)}/schedule?${search.toString()}`,
      { method: "GET", headers, credentials: "same-origin" },
    );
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
      const kind =
        response.status === 401
          ? "unauthenticated"
          : response.status === 403
            ? "forbidden"
            : response.status === 422
              ? "invalid"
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
            : toStaticMessage(kind),
        requestId: typeof record.requestId === "string" ? record.requestId : headerRequestId,
        retryable: response.status >= 500,
      });
    }
    return normalizeSchedulePage(body);
  };
}

export interface ScheduleFailure {
  message: string;
  kind: "signed-out" | "forbidden" | "offline" | "server" | "invalid" | "unknown";
  retryable: boolean;
}

export function classifyScheduleFailure(error: unknown): ScheduleFailure {
  if (!isApiRequestError(error)) {
    return { message: toDisplayMessage(error), kind: "unknown", retryable: false };
  }
  if (error.kind === "unauthenticated") {
    return { message: "登录状态已失效，请重新登录。", kind: "signed-out", retryable: false };
  }
  if (error.kind === "forbidden") {
    return { message: "你的项目角色看不到这个项目的排期。", kind: "forbidden", retryable: false };
  }
  if (error.kind === "network" || error.kind === "timeout") {
    return {
      message:
        error.kind === "timeout"
          ? "请求超时，排期没取到。请检查网络后重试。"
          : "网络不可达，排期没取到。请检查网络后重试。",
      kind: "offline",
      retryable: true,
    };
  }
  if (error.kind === "invalid") {
    // A 422 means the filter itself was refused; the server's sentence is what
    // tells the reader to fix the link.
    return { message: error.message, kind: "invalid", retryable: false };
  }
  if (error.kind === "server" || error.status >= 500) {
    return { message: "服务暂时不可用，排期没取到。稍后重试。", kind: "server", retryable: true };
  }
  return { message: toDisplayMessage(error), kind: "unknown", retryable: error.retryable };
}

/** The header line about which plan the page is showing. */
export function planSummary(page: SchedulePage): string {
  if (page.baselineId === null && page.forecastId === null) {
    return "这个项目还没有发布过基线或预计；排期页只能显示工单本身。";
  }
  const parts: string[] = [];
  if (page.baselineId === null) {
    parts.push("还没有发布基线，偏差无从比较");
  } else {
    parts.push(`基线第 ${page.baselineScheduleVersion ?? "?"} 版`);
  }
  if (page.forecastId === null) {
    parts.push("还没有当前预计");
  } else {
    parts.push(`预计基于输入第 ${page.forecastInputVersion ?? "?"} 版`);
  }
  if (page.forecastStale) parts.push("输入已经变化，预计需要重算");
  if (page.baselineStale) parts.push("基线落后于当前输入");
  return `${parts.join("；")}。`;
}

export interface SchedulePageProps {
  query: ScheduleQuery;
  loader: ScheduleLoader;
  onQueryChange?: (query: ScheduleQuery) => void;
  milestones?: readonly ScheduleOption[];
  features?: readonly ScheduleOption[];
  owners?: readonly ScheduleOption[];
  enabled?: boolean;
  ignoredParams?: readonly string[];
  /** Override where a row opens; defaults to `orderPath`. */
  toOrderPath?: (entry: ScheduleEntry) => string;
}

type Panel = "loading" | "error" | "empty" | "filtered-empty" | "list";

export function SchedulePageRoute({
  query,
  loader,
  onQueryChange,
  milestones = [],
  features = [],
  owners = [],
  enabled = true,
  ignoredParams = [],
  toOrderPath = (entry) => orderPath(entry.workOrderId),
}: SchedulePageProps): ReactElement {
  const data = useInfiniteQuery({
    queryKey: [...SCHEDULE_QUERY_KEY, query],
    queryFn: ({ pageParam }) => loader({ ...query, cursor: pageParam as string | null }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => (last.hasMore && last.nextCursor !== null ? last.nextCursor : undefined),
    enabled,
    retry: false,
  });

  const pages = data.data?.pages ?? [];
  const loaded = useMemo(() => pages.flatMap((page) => page.entries), [pages]);
  const first = pages[0];

  // Owner narrowing is over what is loaded, because the API has no owner field
  // for a schedule entry. The header states the coverage instead of implying it.
  const visible = useMemo(() => {
    const byOwner =
      query.ownerId === null
        ? loaded
        : loaded.filter((entry) => entry.featureId !== null && ownerFeatureIds(entry, features, query.ownerId as string));
    return byOwner.filter((entry) => matchesFocus(entry, query.focus));
  }, [loaded, query.ownerId, query.focus, features]);

  const change = (patch: Partial<ScheduleQuery>) => {
    onQueryChange?.(withSchedulePatch(query, patch));
  };

  const filtered = isScheduleFiltered(query);
  let panel: Panel = "list";
  if (data.isPending) panel = "loading";
  else if (data.error !== null && data.error !== undefined) panel = "error";
  else if (visible.length === 0) panel = filtered ? "filtered-empty" : "empty";

  const failure = data.error === null || data.error === undefined ? null : classifyScheduleFailure(data.error);
  const milestoneLabel = (id: string | null) =>
    id === null ? "全部里程碑" : (milestones.find((option) => option.id === id)?.label ?? id);
  // A feature that belongs to another milestone would silently narrow to nothing,
  // so the picker only offers features of the selected milestone.
  const featureChoices =
    query.milestoneId === null
      ? features
      : features.filter((option) => option.milestoneId === undefined || option.milestoneId === query.milestoneId);

  return (
    <section className="schedule-page" aria-labelledby="schedule-heading" data-testid="schedule-page">
      <header className="schedule-header">
        <h2 id="schedule-heading">排期</h2>
        <p className="schedule-zone" data-testid="schedule-zone">
          {first === undefined ? null : `按项目时区显示：${first.timeZone}`}
        </p>
        <p className="schedule-counts" data-testid="schedule-counts">
          {panel === "list" ? `已加载 ${visible.length} 张工单` : null}
          {panel === "list" && query.ownerId !== null ? `（仅已加载的 ${loaded.length} 条中按负责人筛选）` : null}
        </p>
        {first === undefined ? null : (
          <p className="schedule-plan" data-testid="schedule-plan">
            {planSummary(first)}
          </p>
        )}
        {first !== undefined && first.forecastStale ? (
          <p className="schedule-warning" data-testid="schedule-forecast-stale" role="status">
            排期输入在这次预计之后又有改动，下面的预计可能已经过期。
          </p>
        ) : null}
      </header>

      {ignoredParams.length === 0 && query.ownerId === null ? null : (
        <p className="schedule-ignored" data-testid="schedule-ignored">
          {ignoredParams.length === 0 ? null : `已忽略这些筛选参数：${ignoredParams.join("、")}。`}
          {query.ownerId === null ? null : " 负责人筛选只作用于已加载的行；服务端排期接口暂不返回负责人。"}
        </p>
      )}

      <div className="schedule-filters" data-testid="schedule-filters" role="search">
        {milestones.length === 0 ? null : (
          <label className="schedule-field">
            <span>里程碑</span>
            <select
              name="milestone"
              value={query.milestoneId ?? ""}
              data-testid="schedule-milestone"
              onChange={(event) =>
                // Changing milestone drops the feature as well: a feature of the
                // previous milestone would otherwise narrow the new one to nothing.
                change({ milestoneId: event.target.value === "" ? null : event.target.value, featureId: null })
              }
            >
              <option value="">全部</option>
              {milestones.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        )}

        {featureChoices.length === 0 ? null : (
          <label className="schedule-field">
            <span>功能</span>
            <select
              name="feature"
              value={query.featureId ?? ""}
              data-testid="schedule-feature"
              onChange={(event) => change({ featureId: event.target.value === "" ? null : event.target.value })}
            >
              <option value="">全部</option>
              {featureChoices.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        )}

        {owners.length === 0 ? null : (
          <label className="schedule-field">
            <span>负责人</span>
            <select
              name="owner"
              value={query.ownerId ?? ""}
              data-testid="schedule-owner"
              onChange={(event) => {
                const value = event.target.value === "" ? null : event.target.value;
                change({ ownerId: value });
              }}
            >
              <option value="">全部</option>
              {owners.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        )}

        <div className="schedule-focus" role="tablist" aria-label="排期关注点" data-testid="schedule-focus">
          {SCHEDULE_FOCUSES.map((focus) => (
            <button
              key={focus}
              type="button"
              role="tab"
              aria-selected={query.focus === focus}
              data-testid={`schedule-focus-${focus}`}
              data-active={query.focus === focus}
              onClick={() => change({ focus })}
            >
              {FOCUS_LABELS[focus]}
            </button>
          ))}
        </div>

        {filtered ? (
          <button
            type="button"
            data-testid="schedule-clear-filters"
            onClick={() => onQueryChange?.(clearScheduleFilters(query))}
          >
            清除筛选
          </button>
        ) : null}
      </div>

      {panel === "loading" ? (
        <p data-testid="schedule-loading">正在读取排期…</p>
      ) : panel === "error" && failure !== null ? (
        <div className="schedule-error" data-testid="schedule-error" role="alert">
          <p>{failure.message}</p>
          {failure.retryable ? (
            <button type="button" data-testid="schedule-retry" onClick={() => void data.refetch()}>
              重试
            </button>
          ) : null}
        </div>
      ) : panel === "empty" ? (
        <div className="schedule-empty" data-testid="schedule-empty">
          <p>这个项目还没有任何排期条目。</p>
          <p>先在功能里给出估算，再发布一次预计，排期页才会出现日期。</p>
        </div>
      ) : panel === "filtered-empty" ? (
        <div className="schedule-filtered-empty" data-testid="schedule-filtered-empty">
          <p>当前条件下没有工单。</p>
          <p>
            条件：{milestoneLabel(query.milestoneId)}
            {query.featureId === null
              ? ""
              : ` / ${features.find((option) => option.id === query.featureId)?.label ?? query.featureId}`}
            {query.ownerId === null ? "" : ` / 负责人 ${query.ownerId}`}
            {query.focus === "all" ? "" : ` / ${FOCUS_LABELS[query.focus]}`}
          </p>
          <button type="button" data-testid="schedule-filtered-clear" onClick={() => onQueryChange?.(clearScheduleFilters(query))}>
            清除筛选
          </button>
        </div>
      ) : (
        <div className="schedule-table-wrap">
          <table className="schedule-table" data-testid="schedule-table">
            <thead>
              <tr>
                <th scope="col">工单</th>
                <th scope="col">状态</th>
                <th scope="col">基线</th>
                <th scope="col">预计</th>
                <th scope="col">实际开始</th>
                <th scope="col">偏差</th>
                <th scope="col">原因</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((entry) => {
                const deviation = deviationText(entry);
                const explanation = entryExplanation(entry);
                return (
                  <tr key={entry.workOrderId} data-testid={`schedule-row-${entry.workOrderId}`} data-tone={deviation.tone}>
                    <td>
                      <Link to={toOrderPath(entry)} data-testid={`schedule-order-${entry.workOrderId}`}>
                        {entry.key}
                      </Link>
                      <span className="schedule-number">{entry.number === 0 ? "" : ` #${entry.number}`}</span>
                    </td>
                    <td data-testid={`schedule-state-${entry.workOrderId}`}>{entry.state}</td>
                    <td data-testid={`schedule-baseline-${entry.workOrderId}`}>
                      {formatPlacementDate(entry.baseline, first?.timeZone ?? "UTC") ?? "—"}
                    </td>
                    <td data-testid={`schedule-forecast-${entry.workOrderId}`}>
                      {formatPlacementDate(entry.forecast, first?.timeZone ?? "UTC") ?? "—"}
                    </td>
                    <td data-testid={`schedule-actual-${entry.workOrderId}`}>
                      {formatInZone(entry.actual.startedAt, first?.timeZone ?? "UTC") ?? "—"}
                    </td>
                    <td data-testid={`schedule-deviation-${entry.workOrderId}`} data-tone={deviation.tone}>
                      {deviation.text}
                    </td>
                    <td data-testid={`schedule-reason-${entry.workOrderId}`}>
                      {entry.forecast === null ? "—" : reasonLabel(entry.forecast.reason)}
                      {explanation === null ? null : (
                        <span className="schedule-explanation" data-testid={`schedule-explanation-${entry.workOrderId}`}>
                          {explanation}
                        </span>
                      )}
                      {entry.blockedBy.length === 0 ? null : (
                        <span className="schedule-blocked-by" data-testid={`schedule-blocked-by-${entry.workOrderId}`}>
                          {entry.blockedBy.map((row) => (
                            <Link key={row.workOrderId} to={orderPath(row.workOrderId)}>
                              {row.key}
                            </Link>
                          ))}
                        </span>
                      )}
                      {entry.forecast !== null && entry.forecast.conflictWith !== null ? (
                        <span className="schedule-conflict" data-testid={`schedule-conflict-${entry.workOrderId}`}>
                          与{" "}
                          <Link to={orderPath(entry.forecast.conflictWith)}>{entry.forecast.conflictWith}</Link> 争同一资源
                        </span>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {first !== undefined && first.unscheduledIds.length > 0 ? (
        <p className="schedule-unscheduled" data-testid="schedule-unscheduled">
          当前预计有 {first.unscheduledIds.length} 张工单没能排上。
        </p>
      ) : null}
      {first !== undefined && first.missingEstimateIds.length > 0 ? (
        <p className="schedule-missing" data-testid="schedule-missing-estimates">
          还有 {first.missingEstimateIds.length} 张工单没有估算，排期时会直接跳过。
        </p>
      ) : null}

      {data.hasNextPage ? (
        <button
          type="button"
          data-testid="schedule-more"
          disabled={data.isFetchingNextPage}
          onClick={() => void data.fetchNextPage()}
        >
          {data.isFetchingNextPage ? "加载中…" : "加载更多"}
        </button>
      ) : null}
    </section>
  );
}

/**
 * Whether a row's feature belongs to the selected owner.
 *
 * Kept separate so the component stays readable: an entry with no feature cannot
 * match an owner, because the owner lives on the feature (RP-W02 did not put an
 * assignee on a work order).
 */
function ownerFeatureIds(
  entry: ScheduleEntry,
  features: readonly ScheduleOption[],
  ownerId: string,
): boolean {
  if (entry.featureId === null) return false;
  const feature = features.find((option) => option.id === entry.featureId);
  return feature !== undefined && feature.ownerId === ownerId;
}

export interface ScheduleRouteOptions {
  path?: string;
  label?: string;
  order?: number;
  loader: ScheduleLoader;
  milestones?: readonly ScheduleOption[];
  features?: readonly ScheduleOption[];
  owners?: readonly ScheduleOption[];
  enabled?: boolean;
}

/** The route the shell mounts. The caller's `query` (from the URL) wins. */
export function createScheduleRoute(options: ScheduleRouteOptions): ShellRoute {
  return {
    path: options.path ?? "/schedule",
    label: options.label ?? "排期",
    ...(options.order === undefined ? {} : { order: options.order }),
    element: <SchedulePageConnected options={options} />,
  };
}

function SchedulePageConnected({ options }: { options: ScheduleRouteOptions }): ReactElement {
  // The shell owns the URL; a route created without it still works for a first
  // render, which is what the tests and the storybook-ish pages need.
  const [query, setQuery] = useState<ScheduleQuery>(EMPTY_QUERY);
  return (
    <SchedulePageRoute
      query={query}
      loader={options.loader}
      onQueryChange={setQuery}
      {...(options.milestones === undefined ? {} : { milestones: options.milestones })}
      {...(options.features === undefined ? {} : { features: options.features })}
      {...(options.owners === undefined ? {} : { owners: options.owners })}
      {...(options.enabled === undefined ? {} : { enabled: options.enabled })}
    />
  );
}
