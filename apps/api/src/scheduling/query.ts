/**
 * Reading a plan back: baseline, forecast and actual, side by side.
 *
 * ## Why one endpoint answers three questions
 *
 * "When did we say this would be done", "when does the current plan think it
 * will be done" and "when did it actually happen" are three different facts
 * from three different tables, and the useful question is always the
 * difference between them. Returning them together is what makes a deviation
 * explainable: the reader sees the committed date, the current estimate, and
 * the reason the two drifted, in one consistent read.
 *
 * ## Why a single snapshot
 *
 * The three sources are read inside one `REPEATABLE READ` transaction. A
 * baseline published mid-read, or a forecast recomputed between two queries,
 * would otherwise produce a view where a work order appears in one table and
 * not the other — and every such view invents a deviation that never existed.
 *
 * ## What this module does not do
 *
 * - It does not compute a forecast. RP-P04 owns that; this module only reads
 *   the head a human last published.
 * - It does not compute progress. RP-P06 owns the weighting formula; the
 *   feature view calls it with the weights the baseline froze.
 * - It does not invent an actual start. The database records a human start as
 *   an event (RP-W10) and has no `started_at` column by design, so the actual
 *   timeline is derived from events and is honestly empty when no such event
 *   exists.
 */

import type { Pool, PoolClient } from "pg";

import { requireProjectRole } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { apiError } from "../http/errors.ts";
import { daysBetween } from "@rotaryphone/domain";
import {
  type FeatureProgress,
  featureProgress,
  type ProgressItem,
} from "@rotaryphone/domain";
import {
  SCHEDULE_INPUT_READ_PERMISSION,
} from "./inputs.ts";
import type { ProjectGuardDeps } from "../auth/project-guard.ts";

export const SCHEDULE_QUERY_PERMISSION = SCHEDULE_INPUT_READ_PERMISSION;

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

/**
 * Reasons that mean "the plan could not place this order", as opposed to
 * "it is placed" (`scheduled`) or "it is already under way" (`completed`,
 * `in_progress`).
 */
export const UNPLACED_REASONS: readonly ScheduleReason[] = [
  "dependency_unknown",
  "dependency_not_done",
  "missing_estimate",
  "missing_resource",
  "no_calendar",
  "resource_conflict",
  "no_capacity",
];

export const DEFAULT_SCHEDULE_PAGE_SIZE = 50;
export const MAX_SCHEDULE_PAGE_SIZE = 200;
export const MAX_SCHEDULE_REASON_TEXT = 500;

export type ActualSource = "events" | "none";

/** What actually happened, as far as the ledger knows. */
export interface ScheduleActual {
  /** When a human started the order, or null when nothing records a start. */
  startedAt: string | null;
  /**
   * When the order reached `done`. Always null today: no closure event exists
   * yet (RP-R05 adds the closure report), and a fabricated end time would be
   * indistinguishable from a real one.
   */
  endedAt: string | null;
  /** Where the start came from. `none` means the ledger has no such event. */
  source: ActualSource;
  /** Event seq of the start record, so a reader can cite it. */
  startEventSeq: string | null;
}

/** One work order as the plan sees it. */
export interface ScheduleEntryView {
  workOrderId: string;
  number: number;
  key: string;
  state: string;
  mode: string;
  featureId: string | null;
  /** The committed entry, or null when this order was not in the baseline. */
  baseline: {
    startsAt: string | null;
    endsAt: string | null;
    startLocalDate: string | null;
    plannedStart: string | null;
    estimateHours: number | null;
    weight: number | null;
    reason: ScheduleReason;
    placedHours: number;
    resource: { kind: string; id: string } | null;
  } | null;
  /** The current estimate, or null when no forecast has been published. */
  forecast: {
    startsAt: string | null;
    endsAt: string | null;
    startLocalDate: string | null;
    reason: ScheduleReason;
    placedHours: number;
    resource: { kind: string; id: string } | null;
    /** Work order the forecast says conflicts for the same resource. */
    conflictWith: string | null;
  } | null;
  actual: ScheduleActual;
  /**
   * How the current estimate differs from the commitment.
   *
   * Null when either side is missing or the estimate has no placement — a
   * deviation is a difference between two dates, and "unscheduled now" is not
   * a number of days later.
   */
  deviation: {
    deltaHours: number;
    deltaDays: number | null;
    /** True when the forecast moved later than the commitment. */
    late: boolean;
  } | null;
  /**
   * Work orders the forecast names as the cause, resolved to rows so the reader
   * can click through instead of holding a bare uuid.
   *
   * Empty for reasons that are not about a specific upstream order.
   */
  blockedBy: readonly {
    workOrderId: string;
    number: number;
    key: string;
    state: string;
  }[];
  /** The blocking ids the forecast recorded, whether or not they resolved. */
  blockingIds: readonly string[];
}

export interface ScheduleView {
  projectId: string;
  /** The project's IANA zone. Wire values are timestamps; display uses this. */
  timeZone: string;
  /** Which baseline this view describes, or null when none was published. */
  baselineId: string | null;
  baselineScheduleVersion: number | null;
  forecastId: string | null;
  forecastInputVersion: number | null;
  /** True when the inputs have moved past the forecast this view shows. */
  forecastStale: boolean;
  baselineStale: boolean;
  entries: readonly ScheduleEntryView[];
  /** Work orders in the plan that have no placement in the current forecast. */
  unscheduledIds: readonly string[];
  /** Orders with no estimate at all, live from the schedule inputs. */
  missingEstimateIds: readonly string[];
  /** Highest committed event seq, so a client can subscribe from here. */
  eventWatermark: string;
  /** Opaque cursor; null when the page is the last one. */
  nextCursor: string | null;
  hasMore: boolean;
}

export interface FeatureScheduleView {
  projectId: string;
  featureId: string;
  timeZone: string;
  /** Null when the feature has no committed plan. */
  baseline: {
    id: string;
    scheduleVersion: number;
    publishedAt: string;
    reason: string;
    weightsHash: string;
  } | null;
  forecastId: string | null;
  forecastInputVersion: number | null;
  /** Frozen from the baseline so the percentage has a stable denominator. */
  progress: FeatureProgress;
  entries: readonly ScheduleEntryView[];
  unscheduledIds: readonly string[];
  missingEstimateIds: readonly string[];
  eventWatermark: string;
}

export interface ScheduleQuery {
  featureId?: string;
  milestoneId?: string;
  /** Limit to these states, e.g. `ready,running`. */
  states?: readonly string[];
  limit?: number;
  /** Keyset cursor: the last work order number of the previous page. */
  cursor?: number | string | null;
}

export interface ScheduleQueryDeps extends ProjectGuardDeps {
  now?: () => Date;
}

interface OrderRow {
  id: string;
  number: number;
  work_order_key: string;
  state: string;
  mode: string;
  feature_id: string | null;
}

interface EntryRow {
  work_order_id: string;
  starts_at: Date | null;
  ends_at: Date | null;
  start_local_date: string | null;
  reason: string;
  blocking: unknown;
  conflict_with: string | null;
  resource_kind: string | null;
  resource_id: string | null;
  placed_hours: string;
}

interface BaselineEntryRow extends EntryRow {
  planned_start: string | null;
  estimate_hours: string | null;
  weight: string | null;
}

interface HeadRow {
  id: string;
  version: number;
}

function toIso(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

function toReason(raw: string): ScheduleReason {
  return (SCHEDULE_REASONS as readonly string[]).includes(raw)
    ? (raw as ScheduleReason)
    : "no_capacity";
}

/** Turning the stored jsonb array into ids without trusting its shape. */
function toIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((value): value is string => typeof value === "string");
}

function toResource(kind: string | null, id: string | null): { kind: string; id: string } | null {
  if (kind === null || id === null) return null;
  return { kind, id };
}

function normaliseLimit(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_SCHEDULE_PAGE_SIZE;
  if (!Number.isInteger(raw) || raw < 1 || raw > MAX_SCHEDULE_PAGE_SIZE) {
    throw apiError.validation(`limit 必须是 1 到 ${MAX_SCHEDULE_PAGE_SIZE} 之间的整数`, {
      field: "limit",
    });
  }
  return raw;
}

function normaliseCursor(raw: number | string | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const value = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw apiError.validation("游标格式不正确", { field: "cursor" });
  }
  return value;
}

async function withSnapshot<T>(
  pool: Pick<Pool, "connect">,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function readProjectMeta(
  reader: Pick<PoolClient, "query">,
  projectId: string,
): Promise<{ timeZone: string }> {
  const { rows } = await reader.query<{ time_zone: string }>(
    "SELECT time_zone FROM projects WHERE id = $1",
    [projectId],
  );
  const row = rows[0];
  if (row === undefined) throw apiError.notFound("项目不存在或无权访问");
  return { timeZone: row.time_zone };
}

async function readWatermark(
  reader: Pick<PoolClient, "query">,
  projectId: string,
): Promise<string> {
  const { rows } = await reader.query<{ seq: string | null }>(
    "SELECT MAX(seq)::text AS seq FROM project_events WHERE project_id = $1",
    [projectId],
  );
  return rows[0]?.seq ?? "0";
}

async function readBaselineHead(
  reader: Pick<PoolClient, "query">,
  projectId: string,
): Promise<HeadRow | null> {
  const { rows } = await reader.query<{ id: string; schedule_version: number }>(
    `SELECT b.id, b.schedule_version
       FROM plan_baseline_heads h
       JOIN plan_baselines b ON b.id = h.baseline_id AND b.project_id = h.project_id
      WHERE h.project_id = $1`,
    [projectId],
  );
  const row = rows[0];
  return row === undefined ? null : { id: row.id, version: row.schedule_version };
}

async function readForecastHead(
  reader: Pick<PoolClient, "query">,
  projectId: string,
): Promise<HeadRow | null> {
  const { rows } = await reader.query<{ id: string; input_version: number }>(
    `SELECT f.id, f.input_version
       FROM plan_forecast_heads h
       JOIN plan_forecasts f ON f.id = h.forecast_id AND f.project_id = h.project_id
      WHERE h.project_id = $1`,
    [projectId],
  );
  const row = rows[0];
  return row === undefined ? null : { id: row.id, version: row.input_version };
}

async function readInputVersion(
  reader: Pick<PoolClient, "query">,
  projectId: string,
): Promise<number> {
  const { rows } = await reader.query<{ version: number }>(
    "SELECT version FROM schedule_input_state WHERE project_id = $1",
    [projectId],
  );
  return rows[0]?.version ?? 0;
}

async function readBaselineEntries(
  reader: Pick<PoolClient, "query">,
  projectId: string,
  baselineId: string,
): Promise<Map<string, BaselineEntryRow>> {
  const { rows } = await reader.query<BaselineEntryRow>(
    `SELECT work_order_id,
            starts_at, ends_at,
            to_char(start_local_date, 'YYYY-MM-DD') AS start_local_date,
            to_char(planned_start, 'YYYY-MM-DD') AS planned_start,
            reason, blocking, NULL::uuid AS conflict_with,
            resource_kind, resource_id,
            placed_hours::text AS placed_hours,
            estimate_hours::text AS estimate_hours,
            weight::text AS weight
       FROM plan_baseline_entries
      WHERE project_id = $1 AND baseline_id = $2`,
    [projectId, baselineId],
  );
  const map = new Map<string, BaselineEntryRow>();
  for (const row of rows) map.set(row.work_order_id, row);
  return map;
}

async function readForecastEntries(
  reader: Pick<PoolClient, "query">,
  projectId: string,
  forecastId: string,
): Promise<Map<string, EntryRow>> {
  const { rows } = await reader.query<EntryRow>(
    `SELECT work_order_id,
            starts_at, ends_at,
            to_char(start_local_date, 'YYYY-MM-DD') AS start_local_date,
            reason, blocking, conflict_with,
            resource_kind, resource_id,
            placed_hours::text AS placed_hours
       FROM plan_forecast_entries
      WHERE project_id = $1 AND forecast_id = $2`,
    [projectId, forecastId],
  );
  const map = new Map<string, EntryRow>();
  for (const row of rows) map.set(row.work_order_id, row);
  return map;
}

/**
 * Actual starts, derived from the ledger.
 *
 * A human start is recorded as an event (RP-W10) rather than as a column, so
 * this is the only truthful source. A work order with no such event reports
 * `source: "none"` instead of pretending it started when the plan said it
 * would.
 */
/**
 * Loads work orders named as blockers that the page itself did not return.
 *
 * A reason such as `dependency_not_done` points at an upstream order that may
 * sort before the current page. Resolving it here is what makes "why is this
 * late" answerable with a click instead of a uuid the reader has to paste
 * somewhere else.
 */
async function readMissingOrders(
  reader: Pick<PoolClient, "query">,
  projectId: string,
  ids: readonly string[],
  known: ReadonlyMap<string, OrderRow>,
): Promise<Map<string, OrderRow>> {
  const missing = [...new Set(ids)].filter((id) => !known.has(id));
  if (missing.length === 0) return new Map();
  const { rows } = await reader.query<OrderRow>(
    `SELECT id, number, work_order_key, state, mode, feature_id
       FROM work_orders
      WHERE project_id = $1 AND id = ANY($2::uuid[])`,
    [projectId, missing],
  );
  return new Map(rows.map((row) => [row.id, row]));
}

/** Live "nobody estimated this yet", for the orders in this view. */
async function readMissingEstimates(
  reader: Pick<PoolClient, "query">,
  projectId: string,
  ids: readonly string[],
): Promise<string[]> {
  if (ids.length === 0) return [];
  const { rows } = await reader.query<{ id: string }>(
    `SELECT o.id
       FROM work_orders o
       LEFT JOIN schedule_inputs i
         ON i.project_id = o.project_id AND i.work_order_id = o.id
      WHERE o.project_id = $1
        AND o.id = ANY($2::uuid[])
        AND o.state <> 'canceled'
        AND i.estimate_hours IS NULL
      ORDER BY o.number`,
    [projectId, [...ids]],
  );
  return rows.map((row) => row.id);
}

async function readActuals(
  reader: Pick<PoolClient, "query">,
  projectId: string,
  workOrderIds: readonly string[],
): Promise<Map<string, ScheduleActual>> {
  const map = new Map<string, ScheduleActual>();
  if (workOrderIds.length === 0) return map;
  const { rows } = await reader.query<{ resource_id: string; seq: string; recorded_at: Date }>(
    `SELECT resource_id, seq::text AS seq, recorded_at
       FROM project_events
      WHERE project_id = $1
        AND type IN ('work_order.human_started', 'work_order.started')
        AND resource_id = ANY($2::text[])
      ORDER BY seq ASC`,
    [projectId, [...workOrderIds]],
  );
  for (const row of rows) {
    // The first start wins: a replayed start is a retry, not a second start.
    if (map.has(row.resource_id)) continue;
    map.set(row.resource_id, {
      startedAt: row.recorded_at.toISOString(),
      endedAt: null,
      source: "events",
      startEventSeq: row.seq,
    });
  }
  return map;
}

const NO_ACTUAL: ScheduleActual = {
  startedAt: null,
  endedAt: null,
  source: "none",
  startEventSeq: null,
};

async function readOrders(
  reader: Pick<PoolClient, "query">,
  projectId: string,
  filter: { featureId?: string; milestoneId?: string; states?: readonly string[] },
  page: { limit: number; cursor: number | null },
): Promise<OrderRow[]> {
  const params: unknown[] = [projectId];
  const clauses = ["w.project_id = $1"];

  if (filter.featureId !== undefined) {
    params.push(filter.featureId);
    clauses.push(`w.feature_id = $${params.length}::uuid`);
  }
  if (filter.milestoneId !== undefined) {
    params.push(filter.milestoneId);
    clauses.push(`f.milestone_id = $${params.length}::uuid`);
  }
  if (filter.states !== undefined && filter.states.length > 0) {
    params.push([...filter.states]);
    clauses.push(`w.state = ANY($${params.length}::text[])`);
  }
  if (page.cursor !== null) {
    params.push(page.cursor);
    clauses.push(`w.number > $${params.length}::int`);
  }
  params.push(page.limit + 1);

  const { rows } = await reader.query<OrderRow>(
    `SELECT w.id, w.number, w.work_order_key, w.state, w.mode, w.feature_id
       FROM work_orders w
       LEFT JOIN features f ON f.project_id = w.project_id AND f.id = w.feature_id
      WHERE ${clauses.join(" AND ")}
      ORDER BY w.number ASC
      LIMIT $${params.length}`,
    params,
  );
  return rows;
}

function buildView(
  row: OrderRow,
  baseline: BaselineEntryRow | undefined,
  forecast: EntryRow | undefined,
  actual: ScheduleActual,
  byId: ReadonlyMap<string, OrderRow>,
): ScheduleEntryView {
  const baselineView =
    baseline === undefined
      ? null
      : {
          startsAt: toIso(baseline.starts_at),
          endsAt: toIso(baseline.ends_at),
          startLocalDate: baseline.start_local_date,
          plannedStart: baseline.planned_start,
          estimateHours: baseline.estimate_hours === null ? null : Number(baseline.estimate_hours),
          weight: baseline.weight === null ? null : Number(baseline.weight),
          reason: toReason(baseline.reason),
          placedHours: Number(baseline.placed_hours),
          resource: toResource(baseline.resource_kind, baseline.resource_id),
        };

  const forecastView =
    forecast === undefined
      ? null
      : {
          startsAt: toIso(forecast.starts_at),
          endsAt: toIso(forecast.ends_at),
          startLocalDate: forecast.start_local_date,
          reason: toReason(forecast.reason),
          placedHours: Number(forecast.placed_hours),
          resource: toResource(forecast.resource_kind, forecast.resource_id),
          conflictWith: forecast.conflict_with,
        };

  const blockingIds = forecast === undefined ? [] : toIds(forecast.blocking);
  const blockedBy = blockingIds.flatMap((id) => {
    const target = byId.get(id);
    if (target === undefined) return [];
    return [
      {
        workOrderId: target.id,
        number: target.number,
        key: target.work_order_key,
        state: target.state,
      },
    ];
  });

  let deviation: ScheduleEntryView["deviation"] = null;
  const baselineEnd = baseline?.ends_at ?? null;
  const forecastEnd = forecast?.ends_at ?? null;
  if (baselineEnd !== null && forecastEnd !== null) {
    const deltaHours = Math.round(((forecastEnd.getTime() - baselineEnd.getTime()) / 3_600_000) * 100) / 100;
    const baselineDate = baseline?.start_local_date ?? null;
    const forecastDate = forecast?.start_local_date ?? null;
    const deltaDays =
      baselineDate !== null && forecastDate !== null ? daysBetween(baselineDate, forecastDate) : null;
    deviation = { deltaHours, deltaDays, late: deltaHours > 0 };
  }

  return {
    workOrderId: row.id,
    number: row.number,
    key: row.work_order_key,
    state: row.state,
    mode: row.mode,
    featureId: row.feature_id,
    baseline: baselineView,
    forecast: forecastView,
    actual,
    deviation,
    blockedBy,
    blockingIds,
  };
}

/**
 * The project's plan, work order by work order.
 *
 * `baselineId` is null when the project has never frozen a plan, which is a
 * distinct answer from "the plan is empty": a project that committed to nothing
 * has no baseline, and callers must be able to say so.
 */
export async function readProjectSchedule(
  deps: ScheduleQueryDeps,
  principal: Principal,
  projectId: string,
  query: ScheduleQuery = {},
): Promise<ScheduleView> {
  await requireProjectRole(deps, principal, projectId, SCHEDULE_QUERY_PERMISSION);
  const limit = normaliseLimit(query.limit);
  const cursor = normaliseCursor(query.cursor);
  const featureId = query.featureId;
  const milestoneId = query.milestoneId;
  const states = query.states;

  return withSnapshot(deps.pool, async (client) => {
    const { timeZone } = await readProjectMeta(client, projectId);
    const baselineHead = await readBaselineHead(client, projectId);
    const forecastHead = await readForecastHead(client, projectId);
    const inputVersion = await readInputVersion(client, projectId);
    const watermark = await readWatermark(client, projectId);

    const baselineEntries =
      baselineHead === null
        ? new Map<string, BaselineEntryRow>()
        : await readBaselineEntries(client, projectId, baselineHead.id);
    const forecastEntries =
      forecastHead === null
        ? new Map<string, EntryRow>()
        : await readForecastEntries(client, projectId, forecastHead.id);

    const rows = await readOrders(
      client,
      projectId,
      {
        featureId,
        milestoneId,
        states,
      },
      { limit, cursor },
    );
    const pageRows = rows.slice(0, limit);
    const hasMore = rows.length > limit;

    const pageIds = pageRows.map((row) => row.id);
    const byId = new Map(pageRows.map((row) => [row.id, row]));
    const blockingIds = pageRows.flatMap((row) => toIds(forecastEntries.get(row.id)?.blocking));
    const extra = await readMissingOrders(client, projectId, blockingIds, byId);
    const resolved = new Map([...byId, ...extra]);
    const actuals = await readActuals(client, projectId, pageIds);

    const entries = pageRows.map((row) =>
      buildView(
        row,
        baselineEntries.get(row.id),
        forecastEntries.get(row.id),
        actuals.get(row.id) ?? NO_ACTUAL,
        resolved,
      ),
    );

    const unscheduledIds = entries
      .filter((entry) => entry.forecast !== null && entry.forecast.startsAt === null)
      .map((entry) => entry.workOrderId);
    const missingEstimateIds = await readMissingEstimates(client, projectId, pageIds);

    return {
      projectId,
      timeZone,
      baselineId: baselineHead?.id ?? null,
      baselineScheduleVersion: baselineHead?.version ?? null,
      forecastId: forecastHead?.id ?? null,
      forecastInputVersion: forecastHead?.version ?? null,
      forecastStale: forecastHead === null ? true : forecastHead.version !== inputVersion,
      baselineStale: baselineHead === null ? true : baselineHead.version !== inputVersion,
      entries,
      unscheduledIds,
      missingEstimateIds,
      eventWatermark: watermark,
      nextCursor: hasMore ? String(pageRows[pageRows.length - 1]?.number ?? "") : null,
      hasMore,
    };
  });
}

/**
 * One feature's slice of the plan, plus the progress its baseline implies.
 *
 * The weights come from the frozen baseline rather than from the live
 * estimates, so the percentage does not move when somebody edits an estimate
 * after the plan was committed to. That is the whole point of freezing them.
 */
export async function readFeatureSchedule(
  deps: ScheduleQueryDeps,
  principal: Principal,
  projectId: string,
  featureId: string,
  query: ScheduleQuery = {},
): Promise<FeatureScheduleView> {
  await requireProjectRole(deps, principal, projectId, SCHEDULE_QUERY_PERMISSION);
  const limit = normaliseLimit(query.limit);

  return withSnapshot(deps.pool, async (client) => {
    const { timeZone } = await readProjectMeta(client, projectId);

    const feature = await client.query<{ id: string }>(
      "SELECT id FROM features WHERE project_id = $1 AND id = $2::uuid",
      [projectId, featureId],
    );
    if (feature.rows[0] === undefined) throw apiError.notFound("功能不存在或无权访问");

    const baselineHead = await readBaselineHead(client, projectId);
    const forecastHead = await readForecastHead(client, projectId);
    const inputVersion = await readInputVersion(client, projectId);
    const watermark = await readWatermark(client, projectId);

    const baselineRow =
      baselineHead === null
        ? undefined
        : (
            await client.query<{
              schedule_version: number;
              published_at: Date;
              reason: string;
              weights_hash: string;
            }>(
              `SELECT schedule_version, published_at, reason, weights_hash
                 FROM plan_baselines
                WHERE project_id = $1 AND id = $2`,
              [projectId, baselineHead.id],
            )
          ).rows[0];

    const baselineEntries =
      baselineHead === null
        ? new Map<string, BaselineEntryRow>()
        : await readBaselineEntries(client, projectId, baselineHead.id);
    const forecastEntries =
      forecastHead === null
        ? new Map<string, EntryRow>()
        : await readForecastEntries(client, projectId, forecastHead.id);

    // `readOrders` 总是多取一条用来判断 `hasMore`，调用方必须自己截断。
    // 这里不截不是「多渲染一条」那么简单：`featureProgress` 是按这一页的行算的，
    // 多出来的那条会改变分母，进度数字跟着错。
    const rows = (
      await readOrders(client, projectId, { featureId }, { limit, cursor: null })
    ).slice(0, limit);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const blockingIds = rows.flatMap((row) => toIds(forecastEntries.get(row.id)?.blocking));
    const resolved = new Map([
      ...byId,
      ...(await readMissingOrders(client, projectId, blockingIds, byId)),
    ]);
    const actuals = await readActuals(
      client,
      projectId,
      rows.map((row) => row.id),
    );

    const entries = rows.map((row) =>
      buildView(
        row,
        baselineEntries.get(row.id),
        forecastEntries.get(row.id),
        actuals.get(row.id) ?? NO_ACTUAL,
        resolved,
      ),
    );

    const items: ProgressItem[] = entries.map((entry) => ({
      workOrderId: entry.workOrderId,
      // Every work order in the feature is required: the approved scope is the
      // baseline's entry set, so an order not in it contributes nothing.
      required: entry.baseline !== null,
      state: entry.state as ProgressItem["state"],
      estimateHours: entry.baseline?.estimateHours ?? null,
    }));
    const baselineWeights: Record<string, number | null> = {};
    for (const entry of entries) {
      if (entry.baseline === null) continue;
      baselineWeights[entry.workOrderId] = entry.baseline.weight;
    }

    const unscheduledIds = entries
      .filter((entry) => entry.forecast !== null && entry.forecast.startsAt === null)
      .map((entry) => entry.workOrderId);
    const missingEstimateIds = await readMissingEstimates(
      client,
      projectId,
      rows.map((row) => row.id),
    );

    return {
      projectId,
      featureId,
      timeZone,
      baseline:
        baselineRow === undefined || baselineHead === null
          ? null
          : {
              id: baselineHead.id,
              scheduleVersion: baselineRow.schedule_version,
              publishedAt: baselineRow.published_at.toISOString(),
              reason: baselineRow.reason,
              weightsHash: baselineRow.weights_hash,
            },
      forecastId: forecastHead?.id ?? null,
      forecastInputVersion: forecastHead?.version ?? null,
      progress: featureProgress(items, { baselineWeights }),
      entries,
      unscheduledIds,
      missingEstimateIds,
      eventWatermark: watermark,
    };
  });
}
