/**
 * The feature schedule card: how far along this feature is, when the plan says
 * it lands, and what is in the way.
 *
 * Four rules shape this card, and they are all about not lying with a number.
 *
 * 1. **No denominator, no percentage.** `progress.percent` is `null` until an
 *    approved plan has contributed at least one countable required order. A card
 *    that prints "0%" for that state says "nothing is done", which is a
 *    different — and false — statement. Null gets its own sentence and its own
 *    element, and the counts are still shown so the reader learns *why* there is
 *    no percentage.
 *
 * 2. **The percentage and the stage are separate answers.** `phase` comes from
 *    the states of the required orders, not from the weight. A feature whose
 *    only remaining order is blocked is "blocked" at 80%, and both halves of
 *    that sentence are needed. This card prints them in separate slots so one
 *    can never be mistaken for the other.
 *
 * 3. **A blocked order can still have a forecast date.** The plan places work it
 *    expects to unblock; the reason it is not moving and the date it is expected
 *    on are two different columns. Collapsing them — hiding the date because the
 *    order is blocked, or hiding the blocker because a date exists — is the
 *    failure mode this card exists to avoid.
 *
 * 4. **Every row links to its source work order.** The card never becomes the
 *    only place a fact lives: the reason, the dates and the run all belong to
 *    the order, and the reader must be able to click through to them.
 *
 * The card is a pure function of one `FeatureScheduleView` payload (RP-P07 plus
 * RP-P06's progress). It fetches nothing itself in pure form — `describeCard`
 * takes the payload — and the exported React component does the one GET. That
 * split is what makes the acceptance line "4/16 渲染为 25%" testable without a
 * browser.
 */
import { useQuery } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { Link } from "react-router-dom";

import { ApiRequestError, DEFAULT_BASE_PREFIX, isApiRequestError, toDisplayMessage } from "../lib/http.ts";
import {
  formatPlacementDate,
  isUnplaced,
  reasonLabel,
  type ScheduleEntry,
  type ScheduleReason,
} from "../scheduling/schedule-page.tsx";

/** Feature phases, mirroring `packages/domain/src/features/progress.ts`. */
export const FEATURE_PHASES = ["not_started", "in_progress", "in_review", "blocked", "complete"] as const;

export type FeaturePhase = (typeof FEATURE_PHASES)[number];

export const FEATURE_PHASE_LABELS: Readonly<Record<FeaturePhase, string>> = {
  not_started: "尚未开始",
  in_progress: "进行中",
  in_review: "评审中",
  blocked: "受阻",
  complete: "已完成",
};

/** Item stages, mirroring the domain module. */
export const ITEM_STAGES = ["pending", "active", "waiting", "review", "blocked", "done", "canceled"] as const;

export type ItemStage = (typeof ITEM_STAGES)[number];

export const STAGE_LABELS: Readonly<Record<ItemStage, string>> = {
  pending: "待开始",
  active: "运行中",
  waiting: "等待输入",
  review: "待评审",
  blocked: "受阻",
  done: "已完成",
  canceled: "已取消",
};

export const SCHEDULE_CARD_QUERY_KEY = ["features", "schedule"] as const;

/** A required order that could not enter the fraction, and why. */
export interface CardExcludedItem {
  workOrderId: string;
  reason: string;
}

/** The progress payload as the API sends it. */
export interface CardProgress {
  doneWeight: number;
  totalWeight: number;
  requiredCount: number;
  finishedCount: number;
  phase: FeaturePhase;
  percent: number | null;
  hasBaseline: boolean;
  excluded: readonly CardExcludedItem[];
  stages: Readonly<Record<string, number>>;
}

/** One row of the card. */
export interface ScheduleCardRow {
  workOrderId: string;
  number: number;
  key: string;
  state: string;
  /** Committed start date, in the project's zone. */
  baselineDate: string | null;
  /** Current expected start date, in the project's zone. */
  forecastDate: string | null;
  /** When work actually started, if it has. */
  actualDate: string | null;
  /** Free-text deviation, already reduced to what the reader needs. */
  deviation: string;
  /** Why the plan could not place it, or why it is not moving. */
  reason: string | null;
  /** True when the plan says this row has no date at all. */
  unplaced: boolean;
  href: string;
}

/** The whole card, computed in one place. */
export interface ScheduleCardModel {
  /** `25%`, or `null` when there is no denominator. */
  percentText: string | null;
  /** `4 / 16` — always shown, percentage or not. */
  countsText: string;
  /** `已完成 4 / 必选 16`. */
  weightText: string;
  phaseText: string;
  phase: FeaturePhase;
  /** Sentence explaining a missing percentage; null when one exists. */
  emptyReason: string | null;
  /** Plan version this card is drawn from, e.g. `计划版本 7`. */
  planText: string | null;
  /** Notices that sit above the table; never blank strings. */
  notices: readonly string[];
  rows: readonly ScheduleCardRow[];
  /** `1 运行中、2 待评审`, or null when nothing is open. */
  stageText: string | null;
}

/**
 * Formats a percentage without inventing precision.
 *
 * The domain already rounds to four places, so the only job here is to drop
 * meaningless trailing zeros: `25` prints as `25%`, `33.3333` as `33.33%`.
 */
export function formatPercent(percent: number | null): string | null {
  if (percent === null || !Number.isFinite(percent)) return null;
  const rounded = Math.round(percent * 100) / 100;
  const text = Number.isInteger(rounded) ? String(rounded) : String(rounded);
  return `${text}%`;
}

export function phaseLabel(phase: FeaturePhase): string {
  return FEATURE_PHASE_LABELS[phase] ?? phase;
}

export function stageLabel(stage: string): string {
  return (STAGE_LABELS as Readonly<Record<string, string>>)[stage] ?? stage;
}

/** The sentence a reader gets when a percentage is not available. */
export function missingPercentReason(progress: CardProgress): string | null {
  if (progress.hasBaseline) return null;
  if (progress.requiredCount === 0) {
    return "这个功能还没有已发布的必选工单，因此没有进度基线。";
  }
  return "这个功能的必选工单都还没有可计入的权重，因此没有进度基线。";
}

/**
 * `doneWeight` and `totalWeight` as one line.
 *
 * Weights are hours by default, so the line must not claim to be hours — an
 * explicit weight set before publishing need not be. It prints the numbers and
 * lets the tooltip say where they came from.
 */
export function weightLine(progress: CardProgress): string {
  const done = round2(progress.doneWeight);
  const total = round2(progress.totalWeight);
  return `已完成权重 ${done} / 总权重 ${total}`;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** `1 运行中、2 待评审`, or null when every required order is closed. */
export function stageSummary(stages: Readonly<Record<string, number>>): string | null {
  const open = ITEM_STAGES.filter((stage) => stage !== "done" && stage !== "canceled")
    .map((stage) => ({ stage, count: stages[stage] ?? 0 }))
    .filter((row) => row.count > 0);
  if (open.length === 0) return null;
  return open.map((row) => `${row.count} ${stageLabel(row.stage)}`).join("、");
}

/** Where a work order is opened. */
export function orderHref(workOrderId: string): string {
  return `/work-orders/${encodeURIComponent(workOrderId)}`;
}

/** Why one row is not where the baseline said it would be, or null. */
export function rowReason(entry: ScheduleEntry): string | null {
  if (entry.forecast === null) {
    return entry.baseline === null ? null : "当前没有预计，显示的是已发布基线。";
  }
  if (isUnplaced(entry)) {
    const upstream = entry.blockedBy.map((row) => row.key).join("、");
    const reason = reasonLabel(entry.forecast.reason);
    return upstream === "" ? `未能排期：${reason}` : `未能排期：${reason}（取决于 ${upstream}）`;
  }
  return null;
}

function deviationText(entry: ScheduleEntry): string {
  if (entry.baseline === null) return "没有基线";
  if (entry.forecast === null) return "没有预计";
  if (isUnplaced(entry)) return "未排期";
  if (entry.deviation === null) return "无法比较";
  const days = entry.deviation.deltaDays;
  if (days === null) {
    const hours = Math.round(entry.deviation.deltaHours);
    if (hours === 0) return "无偏差";
    return `${hours > 0 ? "+" : ""}${hours} 小时`;
  }
  if (days === 0) return "无偏差";
  return `${days > 0 ? "+" : ""}${days} 天`;
}

/** One entry as one row. */
export function buildRow(entry: ScheduleEntry, timeZone: string): ScheduleCardRow {
  return {
    workOrderId: entry.workOrderId,
    number: entry.number,
    key: entry.key,
    state: entry.state,
    baselineDate: formatPlacementDate(entry.baseline, timeZone),
    forecastDate: formatPlacementDate(entry.forecast, timeZone),
    actualDate: entry.actual.startedAt === null ? null : formatPlacementDate({ startLocalDate: null, startsAt: entry.actual.startedAt }, timeZone),
    deviation: deviationText(entry),
    reason: rowReason(entry),
    unplaced: isUnplaced(entry),
    href: orderHref(entry.workOrderId),
  };
}

/** A payload shaped like `FeatureScheduleView`. */
export interface FeatureSchedulePayload {
  projectId: string;
  featureId: string;
  timeZone: string;
  baseline: { id: string; scheduleVersion: number; publishedAt: string; reason: string; weightsHash: string } | null;
  forecastId: string | null;
  forecastInputVersion: number | null;
  progress: CardProgress;
  entries: readonly ScheduleEntry[];
  unscheduledIds: readonly string[];
  missingEstimateIds: readonly string[];
  eventWatermark: string;
}

/** The notices that explain to a reader why the card looks the way it does. */
export function cardNotices(view: FeatureSchedulePayload): string[] {
  const notices: string[] = [];
  if (view.baseline === null) {
    notices.push("这个功能还没有发布过的排期基线，下面的日期来自当前预计。");
  }
  if (view.forecastId === null) {
    notices.push("项目还没有发布过当前预计，日期只能取自基线。");
  }
  if (view.missingEstimateIds.length > 0) {
    notices.push(`有 ${view.missingEstimateIds.length} 张必选工单缺少估算，排期会一直把它们留在未排期。`);
  }
  const unplaced = view.entries.filter(isUnplaced).length;
  if (unplaced > 0) {
    notices.push(`当前预计有 ${unplaced} 张工单排不进去，原因写在各行里。`);
  }
  return notices;
}

/** The whole card, from one payload. Pure. */
export function describeCard(view: FeatureSchedulePayload): ScheduleCardModel {
  const progress = view.progress;
  const percentText = formatPercent(progress.percent);
  return {
    percentText,
    countsText: `${progress.finishedCount} / ${progress.requiredCount}`,
    weightText: weightLine(progress),
    phaseText: phaseLabel(progress.phase),
    phase: progress.phase,
    emptyReason: missingPercentReason(progress),
    planText: view.baseline === null ? null : `计划版本 ${view.baseline.scheduleVersion}`,
    notices: cardNotices(view),
    rows: view.entries.map((entry) => buildRow(entry, view.timeZone)),
    stageText: stageSummary(progress.stages),
  };
}

/* ------------------------------------------------------------------ reading */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isPhase(value: unknown): value is FeaturePhase {
  return typeof value === "string" && (FEATURE_PHASES as readonly string[]).includes(value);
}

function normaliseProgress(raw: unknown): CardProgress {
  const record = isRecord(raw) ? raw : {};
  const stages: Record<string, number> = {};
  if (isRecord(record.stages)) {
    for (const [stage, count] of Object.entries(record.stages)) {
      if (typeof count === "number" && Number.isFinite(count)) stages[stage] = count;
    }
  }
  const excluded: CardExcludedItem[] = Array.isArray(record.excluded)
    ? record.excluded
        .filter(isRecord)
        .map((row) => ({ workOrderId: asString(row.workOrderId), reason: asString(row.reason, "uncountable") }))
        .filter((row) => row.workOrderId !== "")
    : [];

  const requiredCount = asNumberOrNull(record.requiredCount) ?? 0;
  const totalWeight = asNumberOrNull(record.totalWeight) ?? 0;
  return {
    doneWeight: asNumberOrNull(record.doneWeight) ?? 0,
    totalWeight,
    requiredCount,
    finishedCount: asNumberOrNull(record.finishedCount) ?? 0,
    phase: isPhase(record.phase) ? record.phase : "not_started",
    percent: asNumberOrNull(record.percent),
    // `hasBaseline` is derived rather than trusted: a payload claiming a baseline
    // with nothing to divide by cannot produce a percentage, and rendering one
    // would divide by zero.
    hasBaseline: record.hasBaseline === true && requiredCount > 0 && totalWeight > 0,
    excluded,
    stages,
  };
}

/** Reduces one wire entry to the shape the card renders. Bad rows are dropped. */
export function normaliseEntry(raw: unknown): ScheduleEntry | null {
  if (!isRecord(raw)) return null;
  const workOrderId = asString(raw.workOrderId);
  if (workOrderId === "") return null;
  const reason: ScheduleReason = (typeof (raw as { forecast?: { reason?: unknown } }).forecast === "object"
    ? asString((raw as { forecast: { reason?: unknown } }).forecast.reason, "scheduled")
    : "scheduled") as ScheduleReason;

  const placement = (value: unknown): { startsAt: string | null; startLocalDate: string | null } | null => {
    if (!isRecord(value)) return null;
    return {
      startsAt: typeof value.startsAt === "string" ? value.startsAt : null,
      startLocalDate: typeof value.startLocalDate === "string" ? value.startLocalDate : null,
    };
  };

  const baseline = isRecord(raw.baseline)
    ? {
        ...(placement(raw.baseline) as { startsAt: string | null; startLocalDate: string | null }),
        endsAt: typeof raw.baseline.endsAt === "string" ? raw.baseline.endsAt : null,
        plannedStart: typeof raw.baseline.plannedStart === "string" ? raw.baseline.plannedStart : null,
        estimateHours: asNumberOrNull(raw.baseline.estimateHours),
        weight: asNumberOrNull(raw.baseline.weight),
        reason: asString(raw.baseline.reason, "scheduled") as ScheduleReason,
        placedHours: asNumberOrNull(raw.baseline.placedHours) ?? 0,
        resource: null,
      }
    : null;

  const forecast = isRecord(raw.forecast)
    ? {
        ...(placement(raw.forecast) as { startsAt: string | null; startLocalDate: string | null }),
        endsAt: typeof raw.forecast.endsAt === "string" ? raw.forecast.endsAt : null,
        reason,
        placedHours: asNumberOrNull(raw.forecast.placedHours) ?? 0,
        resource: null,
        conflictWith: typeof raw.forecast.conflictWith === "string" ? raw.forecast.conflictWith : null,
      }
    : null;

  const actual = isRecord(raw.actual)
    ? {
        startedAt: typeof raw.actual.startedAt === "string" ? raw.actual.startedAt : null,
        endedAt: typeof raw.actual.endedAt === "string" ? raw.actual.endedAt : null,
        source: "events" as const,
        startEventSeq: typeof raw.actual.startEventSeq === "string" ? raw.actual.startEventSeq : null,
      }
    : { startedAt: null, endedAt: null, source: "none" as const, startEventSeq: null };

  const deviation = isRecord(raw.deviation) && asNumberOrNull(raw.deviation.deltaHours) !== null
    ? {
        deltaHours: asNumberOrNull(raw.deviation.deltaHours) ?? 0,
        deltaDays: asNumberOrNull(raw.deviation.deltaDays),
        late: raw.deviation.late === true,
      }
    : null;

  const blockedBy = Array.isArray(raw.blockedBy)
    ? raw.blockedBy
        .filter(isRecord)
        .map((row) => ({
          workOrderId: asString(row.workOrderId),
          number: asNumberOrNull(row.number) ?? 0,
          key: asString(row.key),
          state: asString(row.state, "draft"),
        }))
        .filter((row) => row.workOrderId !== "")
    : [];

  return {
    workOrderId,
    number: asNumberOrNull(raw.number) ?? 0,
    key: asString(raw.key),
    state: asString(raw.state, "draft"),
    mode: asString(raw.mode, "agent"),
    featureId: typeof raw.featureId === "string" ? raw.featureId : null,
    baseline,
    forecast,
    actual,
    deviation,
    blockedBy,
    blockingIds: Array.isArray(raw.blockingIds) ? raw.blockingIds.filter((id): id is string => typeof id === "string") : [],
  };
}

/** Normalises the whole payload. Throws nothing: a missing feature reads as empty. */
export function normalizeFeatureSchedule(raw: unknown): FeatureSchedulePayload {
  const record = isRecord(raw) ? raw : {};
  const entries = Array.isArray(record.entries)
    ? record.entries.map(normaliseEntry).filter((entry): entry is ScheduleEntry => entry !== null)
    : [];
  const baseline = isRecord(record.baseline)
    ? {
        id: asString(record.baseline.id),
        scheduleVersion: asNumberOrNull(record.baseline.scheduleVersion) ?? 0,
        publishedAt: asString(record.baseline.publishedAt),
        reason: asString(record.baseline.reason),
        weightsHash: asString(record.baseline.weightsHash),
      }
    : null;

  return {
    projectId: asString(record.projectId),
    featureId: asString(record.featureId),
    timeZone: asString(record.timeZone, "UTC"),
    baseline,
    forecastId: typeof record.forecastId === "string" ? record.forecastId : null,
    forecastInputVersion: asNumberOrNull(record.forecastInputVersion),
    progress: normaliseProgress(record.progress),
    entries,
    unscheduledIds: Array.isArray(record.unscheduledIds)
      ? record.unscheduledIds.filter((id): id is string => typeof id === "string")
      : [],
    missingEstimateIds: Array.isArray(record.missingEstimateIds)
      ? record.missingEstimateIds.filter((id): id is string => typeof id === "string")
      : [],
    eventWatermark: asString(record.eventWatermark, "0"),
  };
}

/* ------------------------------------------------------------------ loading */

export type ScheduleCardLoader = (signal?: AbortSignal) => Promise<FeatureSchedulePayload>;

export interface ScheduleCardLoaderOptions {
  projectId: string;
  featureId: string;
  basePrefix?: string;
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  getAccessToken?: () => string | null | undefined;
  timeoutMs?: number;
}

/**
 * Builds the one read this card does.
 *
 * Both ids are captured at construction so a re-render cannot retarget the
 * request at a different feature, and the query string is left empty: the
 * feature slice has no filters, so a caller cannot accidentally narrow it.
 */
export function createScheduleCardLoader(options: ScheduleCardLoaderOptions): ScheduleCardLoader {
  const prefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "");
  const doFetch = options.fetch ?? ((input: string, init: RequestInit) => fetch(input, init));

  return async (signal) => {
    const headers: Record<string, string> = { accept: "application/json" };
    const token = options.getAccessToken?.();
    if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;

    const controller = new AbortController();
    const timer =
      options.timeoutMs === undefined ? null : setTimeout(() => controller.abort(), options.timeoutMs);
    if (signal !== undefined) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", () => controller.abort(), { once: true });
    }

    let response: Response;
    try {
      response = await doFetch(
        `${prefix}/projects/${encodeURIComponent(options.projectId)}/features/${encodeURIComponent(options.featureId)}/schedule`,
        { method: "GET", headers, signal: controller.signal },
      );
    } catch (error) {
      if (error instanceof ApiRequestError) throw error;
      throw new ApiRequestError({
        code: "NETWORK",
        status: 0,
        kind: "network",
        message: "读取功能排期失败：网络不可用。",
        retryable: true,
        cause: error,
      });
    } finally {
      if (timer !== null) clearTimeout(timer);
    }

    if (!response.ok) {
      let body: unknown = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      const record = isRecord(body) ? body : {};
      const code = asString(record.code, "INTERNAL");
      throw new ApiRequestError({
        code: code as never,
        status: response.status,
        kind: response.status === 404 ? "not-found" : response.status === 403 ? "forbidden" : "server",
        message: asString(record.message, `读取功能排期失败（HTTP ${response.status}）。`),
        details: record.details,
        retryable: response.status >= 500,
      });
    }

    try {
      return normalizeFeatureSchedule(await response.json());
    } catch (error) {
      throw new ApiRequestError({
        code: "UNPARSEABLE_RESPONSE",
        status: response.status,
        kind: "server",
        message: "读取功能排期失败：返回内容不是有效 JSON。",
        retryable: true,
        cause: error,
      });
    }
  };
}

export interface ScheduleCardFailure {
  message: string;
  kind: string;
  retryable: boolean;
}

export function classifyCardFailure(error: unknown): ScheduleCardFailure {
  if (isApiRequestError(error)) {
    return {
      message: toDisplayMessage(error),
      kind: error.kind,
      retryable: error.retryable,
    };
  }
  return { message: "读取功能排期失败：未知错误。", kind: "unknown", retryable: true };
}

/* ----------------------------------------------------------------- the card */

export interface FeatureScheduleCardProps {
  view: FeatureSchedulePayload;
  /** Called when the reader asks to reload after a failure or a stale read. */
  onReload?: () => void;
}

/**
 * Renders one feature's progress and plan.
 *
 * The percentage, the counts and the phase live in three separate elements so a
 * reader never has to guess which one a number came from; when there is no
 * denominator the percentage element is not rendered at all and the reason is,
 * because an empty slot reads as zero.
 */
export function FeatureScheduleCard({ view, onReload }: FeatureScheduleCardProps): ReactElement {
  const card = describeCard(view);

  return (
    <section className="schedule-card" data-testid="schedule-card" aria-label="功能进度与排期">
      <header className="schedule-card-head">
        <div className="schedule-card-progress">
          {card.percentText === null ? (
            <p className="schedule-card-empty" data-testid="schedule-card-empty">
              {card.emptyReason ?? "这个功能还没有进度基线。"}
            </p>
          ) : (
            <p className="schedule-card-percent" data-testid="schedule-card-percent">
              {card.percentText}
            </p>
          )}
          <p className="schedule-card-counts" data-testid="schedule-card-counts">
            已完成 {card.countsText}
          </p>
          <p className="schedule-card-weights" data-testid="schedule-card-weights">
            {card.weightText}
          </p>
        </div>
        <div className="schedule-card-phase">
          <span className="schedule-card-label">阶段</span>
          <p data-testid="schedule-card-phase">{card.phaseText}</p>
          {card.stageText === null ? null : (
            <p className="schedule-card-stages" data-testid="schedule-card-stages">
              {card.stageText}
            </p>
          )}
        </div>
        <div className="schedule-card-plan">
          <span className="schedule-card-label">计划</span>
          <p data-testid="schedule-card-plan">{card.planText ?? "还没有已发布的计划"}</p>
          <p className="schedule-card-zone" data-testid="schedule-card-zone">
            时区 {view.timeZone}
          </p>
        </div>
      </header>

      {card.notices.length === 0 ? null : (
        <ul className="schedule-card-notices" data-testid="schedule-card-notices">
          {card.notices.map((notice) => (
            <li key={notice}>{notice}</li>
          ))}
        </ul>
      )}

      {card.rows.length === 0 ? (
        <p className="schedule-card-rows-empty" data-testid="schedule-card-rows-empty">
          这个功能还没有计入计划的工单。
        </p>
      ) : (
        <table className="schedule-card-table" data-testid="schedule-card-table">
          <thead>
            <tr>
              <th scope="col">工单</th>
              <th scope="col">状态</th>
              <th scope="col">基线开始</th>
              <th scope="col">预计开始</th>
              <th scope="col">偏差</th>
              <th scope="col">原因</th>
            </tr>
          </thead>
          <tbody>
            {card.rows.map((row) => (
              <tr key={row.workOrderId} data-testid={`schedule-card-row-${row.number}`} data-unplaced={row.unplaced}>
                <td>
                  <Link to={row.href}>{row.key === "" ? `#${row.number}` : row.key}</Link>
                </td>
                <td>{row.state}</td>
                <td>{row.baselineDate ?? "—"}</td>
                <td>{row.forecastDate ?? (row.unplaced ? "未排期" : "—")}</td>
                <td data-tone={row.unplaced ? "unplaced" : undefined}>{row.deviation}</td>
                <td>{row.reason ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {onReload === undefined ? null : (
        <button type="button" className="schedule-card-reload" onClick={onReload}>
          重新读取
        </button>
      )}
    </section>
  );
}

/** The connected card: does the one GET and hands the payload to the pure view. */
export interface FeatureScheduleCardViewProps {
  projectId: string;
  featureId: string;
  loader?: ScheduleCardLoader;
  onReload?: () => void;
}

export function FeatureScheduleCardLive({
  projectId,
  featureId,
  loader,
  onReload,
}: FeatureScheduleCardViewProps): ReactElement {
  const read = loader ?? createScheduleCardLoader({ projectId, featureId });
  const query = useQuery({
    queryKey: [...SCHEDULE_CARD_QUERY_KEY, projectId, featureId],
    queryFn: ({ signal }) => read(signal),
    staleTime: 30_000,
  });

  if (query.isPending) {
    return (
      <section className="schedule-card" data-testid="schedule-card-loading" aria-busy="true">
        正在读取功能排期…
      </section>
    );
  }

  if (query.isError) {
    const failure = classifyCardFailure(query.error);
    return (
      <section className="schedule-card" data-testid="schedule-card-error" role="alert">
        <p>{failure.message}</p>
        {failure.retryable ? (
          <button type="button" onClick={() => void query.refetch()}>
            重试
          </button>
        ) : null}
      </section>
    );
  }

  return (
    <FeatureScheduleCard
      view={query.data}
      onReload={onReload ?? (() => void query.refetch())}
    />
  );
}
