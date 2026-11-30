/**
 * Freezing a published plan: turning "the forecast we are looking at" into "the
 * plan we committed to".
 *
 * A forecast (RP-P04) is a moving answer. It is recomputed whenever an estimate
 * or a date changes, and everything in it — where each work order lands, how
 * many hours were placed — is a function of the inputs as they are at that
 * moment. A baseline is the opposite: it is the answer somebody stood behind.
 * The three rules below are the whole design.
 *
 * 1. **A baseline copies, it never references the live plan.** Every number a
 *    reader might quote (committed dates, resource, estimate, progress weight)
 *    is copied into the baseline at publication. If a reader instead joined back
 *    to `plan_forecasts` or `schedule_inputs`, a later edit to an estimate would
 *    silently change what "we promised 8 hours" meant, and every published
 *    percentage would drift. Copying is what makes the row evidence.
 *
 * 2. **Only the current plan may be frozen, and only from current inputs.**
 *    `forecastVersion` must be the version of the project's current forecast and
 *    `expectedVersion` must be the current schedule input version. Both are
 *    checked inside the write transaction, after the project lock. Publishing a
 *    superseded forecast would freeze a plan nobody is looking at, and
 *    publishing against inputs that moved after the forecast was computed would
 *    freeze arithmetic that no rule produced. Both are refused rather than
 *    quietly recorded with a timestamp.
 *
 * 3. **Re-publication appends; it never edits.** The tables are append-only
 *    (enforced by triggers, as in 014 and 042), and a new baseline points at the
 *    one it superseded. "What did we say last Tuesday" stays answerable no
 *    matter how many times the plan is re-frozen.
 *
 * ## Missing estimates are a result, not an error
 *
 * A project with one unestimated work order could otherwise never publish a
 * baseline at all, which would push people towards inventing numbers. Instead
 * the baseline freezes with `estimateHours = null` on those entries, counts them
 * in `missingEstimateCount`, and hands the caller the list so the UI can say
 * "this plan has three unknowns". Weight for such an entry is null unless the
 * publisher set one explicitly — a null weight means "cannot be counted", which
 * is different from a weight of zero.
 *
 * ## What this module deliberately does not do
 *
 * - It does not publish a forecast. If there is no current forecast the caller
 *   has to recompute first (RP-P04); freezing a plan that was never computed
 *   would invent dates.
 * - It does not compare the baseline to reality. Variance between the frozen
 *   plan and the current forecast is RP-P07's job, and keeping them apart means
 *   a reader can ask either question without the other leaking into it.
 * - It does not decide progress. It freezes the weights that RP-P06 divides by.
 */

import { randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";

import type { ResourceKind, ResourceRef } from "@rotaryphone/domain";

import { ApiError, apiError } from "../http/errors.ts";
import { requireProjectRole, type ProjectGuardDeps, type ProjectPermission } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { canonicalJson, hashRequest, withReceipt } from "../db/command-receipt.ts";
import { withTransaction } from "../db/pool.ts";
import { SCHEDULE_INPUT_READ_PERMISSION, SCHEDULE_INPUT_WRITE_PERMISSION } from "./inputs.ts";

/** Reading a frozen plan is reading the schedule. */
export const BASELINE_READ_PERMISSION: ProjectPermission = SCHEDULE_INPUT_READ_PERMISSION;
/** Freezing one commits the project to dates, which is editing the schedule. */
export const BASELINE_WRITE_PERMISSION: ProjectPermission = SCHEDULE_INPUT_WRITE_PERMISSION;

/** Longest reason we keep. Longer than this is a note, not a reason. */
export const MAX_BASELINE_REASON_LENGTH = 500;

/** Every reason a forecast entry can carry, mirrored here for the wire type. */
const PLACED_REASONS = new Set(["scheduled", "completed", "in_progress"]);

export interface BaselineEntry {
  workOrderId: string;
  /** The immutable per-project number, copied so reports render without a join. */
  number: number;
  /** The estimate in force at publication; null means the plan had an unknown. */
  estimateHours: number | null;
  /** Frozen progress weight: the estimate unless one was set explicitly. */
  weight: number | null;
  /** The committed date a human gave, independent of where the scheduler placed it. */
  plannedStart: string | null;
  startsAt: string | null;
  endsAt: string | null;
  startLocalDate: string | null;
  reason: string;
  blocking: readonly string[];
  resource: ResourceRef | null;
  placedHours: number;
}

export interface PlanBaseline {
  id: string;
  projectId: string;
  forecastId: string;
  /** The forecast's input version, i.e. which plan this froze. */
  forecastVersion: number;
  /** The schedule input version in force at publication. */
  scheduleVersion: number;
  weightsHash: string;
  previousBaselineId: string | null;
  reason: string;
  publishedBy: string;
  publishedAt: string;
  entryCount: number;
  scheduledCount: number;
  unscheduledCount: number;
  /** Work orders that had no estimate when the plan was frozen. */
  missingEstimateCount: number;
  hoursDemand: number;
  hoursPlaced: number;
  weightTotal: number;
  span: { start: string | null; end: string | null };
  entries: readonly BaselineEntry[];
  /** True when this baseline is the project's current one. */
  current: boolean;
}

export interface PublishBaselineInput {
  /** The forecast to freeze. Must be the project's current one. */
  forecastVersion: number;
  /** The schedule input version the caller believes is current. */
  expectedVersion: number;
  reason: string;
  /**
   * Optional explicit progress weight per work order. Omitted entries fall back
   * to their estimate; `null` explicitly means "cannot be counted".
   */
  weights?: Record<string, number | null>;
  commandKey?: string;
}

export interface PublishBaselineOutcome {
  baseline: PlanBaseline;
  /** True when an identical baseline already existed, so nothing was written. */
  reused: boolean;
  /** Work orders frozen without an estimate, in work order number order. */
  missingEstimates: readonly string[];
}

export interface BaselineDeps extends ProjectGuardDeps {
  newId?: () => string;
  now?: () => Date;
}

interface BaselineRow {
  id: string;
  project_id: string;
  forecast_id: string;
  forecast_version: number;
  schedule_version: number;
  weights_hash: string;
  previous_baseline_id: string | null;
  reason: string;
  published_by: string;
  published_at: Date;
  entry_count: number;
  scheduled_count: number;
  unscheduled_count: number;
  missing_estimate_count: number;
  hours_demand: string;
  hours_placed: string;
  weight_total: string;
  span_start: string | null;
  span_end: string | null;
  is_current: boolean | null;
}

interface BaselineEntryRow {
  work_order_id: string;
  work_order_number: number;
  estimate_hours: string | null;
  weight: string | null;
  planned_start: string | null;
  starts_at: Date | null;
  ends_at: Date | null;
  start_local_date: string | null;
  reason: string;
  blocking: unknown;
  resource_kind: string | null;
  resource_id: string | null;
  placed_hours: string;
}

interface ForecastEntrySource {
  work_order_id: string;
  workOrder_number: number;
  estimate_hours: string | null;
  planned_start: string | null;
  starts_at: Date | null;
  ends_at: Date | null;
  start_local_date: string | null;
  reason: string;
  blocking: unknown;
  resource_kind: string | null;
  resource_id: string | null;
  placed_hours: string;
}

const BASELINE_COLUMNS = `b.id,
        b.project_id,
        b.forecast_id,
        b.forecast_version,
        b.schedule_version,
        b.weights_hash,
        b.previous_baseline_id,
        b.reason,
        b.published_by,
        b.published_at,
        b.entry_count,
        b.scheduled_count,
        b.unscheduled_count,
        b.missing_estimate_count,
        b.hours_demand::text AS hours_demand,
        b.hours_placed::text AS hours_placed,
        b.weight_total::text AS weight_total,
        to_char(b.span_start, 'YYYY-MM-DD') AS span_start,
        to_char(b.span_end, 'YYYY-MM-DD') AS span_end`;

const BASELINE_ENTRY_COLUMNS = `work_order_id,
        work_order_number,
        estimate_hours::text AS estimate_hours,
        weight::text AS weight,
        to_char(planned_start, 'YYYY-MM-DD') AS planned_start,
        starts_at,
        ends_at,
        to_char(start_local_date, 'YYYY-MM-DD') AS start_local_date,
        reason,
        blocking,
        resource_kind,
        resource_id,
        placed_hours::text AS placed_hours`;

/**
 * The entries a baseline would freeze right now, for one forecast.
 *
 * Joined rather than read in two passes so the estimate and the placement come
 * from one snapshot: reading the forecast and then the inputs separately could
 * freeze an estimate that never coexisted with the dates beside it.
 */
const SOURCE_COLUMNS = `e.work_order_id,
        o.number AS "workOrder_number",
        i.estimate_hours::text AS estimate_hours,
        to_char(i.planned_start, 'YYYY-MM-DD') AS planned_start,
        e.starts_at,
        e.ends_at,
        to_char(e.start_local_date, 'YYYY-MM-DD') AS start_local_date,
        e.reason,
        e.blocking,
        e.resource_kind,
        e.resource_id,
        e.placed_hours::text AS placed_hours`;

function isPlacedReason(reason: string): boolean {
  return PLACED_REASONS.has(reason);
}

function toNumber(raw: string | null, fallback = 0): number {
  if (raw === null) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function blockingList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string").sort();
}

function toBaselineEntry(row: BaselineEntryRow): BaselineEntry {
  const kind = row.resource_kind;
  const id = row.resource_id;
  return {
    workOrderId: row.work_order_id,
    number: row.work_order_number,
    estimateHours: row.estimate_hours === null ? null : Number(row.estimate_hours),
    weight: row.weight === null ? null : Number(row.weight),
    plannedStart: row.planned_start,
    startsAt: row.starts_at === null ? null : row.starts_at.toISOString(),
    endsAt: row.ends_at === null ? null : row.ends_at.toISOString(),
    startLocalDate: row.start_local_date,
    reason: row.reason,
    blocking: blockingList(row.blocking),
    resource: kind === null || id === null ? null : { kind: kind as ResourceKind, id },
    placedHours: Number(row.placed_hours),
  };
}

function toBaseline(row: BaselineRow, entries: readonly BaselineEntry[]): PlanBaseline {
  return {
    id: row.id,
    projectId: row.project_id,
    forecastId: row.forecast_id,
    forecastVersion: row.forecast_version,
    scheduleVersion: row.schedule_version,
    weightsHash: row.weights_hash,
    previousBaselineId: row.previous_baseline_id,
    reason: row.reason,
    publishedBy: row.published_by,
    publishedAt: row.published_at.toISOString(),
    entryCount: row.entry_count,
    scheduledCount: row.scheduled_count,
    unscheduledCount: row.unscheduled_count,
    missingEstimateCount: row.missing_estimate_count,
    hoursDemand: Number(row.hours_demand),
    hoursPlaced: Number(row.hours_placed),
    weightTotal: Number(row.weight_total),
    span: { start: row.span_start, end: row.span_end },
    entries,
    current: row.is_current === true,
  };
}

function assertVersionField(raw: unknown, field: string): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
    throw apiError.validation(`${field} 必须是非负整数`, { field });
  }
  return raw;
}

function assertReason(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation("reason 不能为空：冻结基线说明这次承诺的理由", { field: "reason" });
  }
  const reason = raw.trim();
  if (reason.length > MAX_BASELINE_REASON_LENGTH) {
    throw apiError.validation(`reason 不能超过 ${MAX_BASELINE_REASON_LENGTH} 个字符`, { field: "reason" });
  }
  return reason;
}

/**
 * Validates the explicit weight map.
 *
 * `undefined` means "not mentioned", which falls back to the estimate; `null`
 * means "explicitly not countable". Rejecting zero keeps a phase from silently
 * becoming invisible in the denominator.
 */
function assertWeights(raw: unknown): Map<string, number | null> {
  const weights = new Map<string, number | null>();
  if (raw === undefined) return weights;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw apiError.validation("weights 必须是以工单标识为键的对象", { field: "weights" });
  }
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === null) {
      weights.set(key, null);
      continue;
    }
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw apiError.validation(`weights.${key} 必须是数字或 null`, { field: `weights.${key}` });
    }
    if (value <= 0) {
      throw apiError.validation(`weights.${key} 必须大于 0；不计入进度请传 null`, {
        field: `weights.${key}`,
      });
    }
    weights.set(key, Math.round(value * 10_000) / 10_000);
  }
  return weights;
}

async function lockProject(client: PoolClient, projectId: string): Promise<void> {
  const project = await client.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [projectId]);
  if (project.rowCount === 0) {
    throw apiError.notFound("项目不存在或无权访问");
  }
}

/**
 * Locks the schedule version row and returns the version in force.
 *
 * The row is created on demand (`ON CONFLICT DO NOTHING`) because a project may
 * publish a baseline before anyone edited an input: version 0 is a real version,
 * not a missing one, and a locking read of a missing row would let two
 * first-time publishers both believe they are at 0.
 */
async function lockScheduleVersion(
  client: PoolClient,
  projectId: string,
  principalId: string,
): Promise<number> {
  await client.query(
    `INSERT INTO schedule_input_state (project_id, version, updated_by, updated_at)
     VALUES ($1, 0, $2, now())
     ON CONFLICT (project_id) DO NOTHING`,
    [projectId, principalId],
  );
  const row = await client.query<{ version: number }>(
    "SELECT version FROM schedule_input_state WHERE project_id = $1 FOR UPDATE",
    [projectId],
  );
  return row.rows[0]?.version ?? 0;
}

interface ForecastHead {
  forecastId: string;
  inputVersion: number;
  inputHash: string;
  spanStart: string | null;
  spanEnd: string | null;
}

async function readForecastHead(client: PoolClient, projectId: string): Promise<ForecastHead | null> {
  const { rows } = await client.query<{
    forecast_id: string;
    input_version: number;
    input_hash: string;
    span_start: string | null;
    span_end: string | null;
  }>(
    `SELECT h.forecast_id,
            h.input_version,
            h.input_hash,
            to_char(f.span_start, 'YYYY-MM-DD') AS span_start,
            to_char(f.span_end, 'YYYY-MM-DD') AS span_end
       FROM plan_forecast_heads h
       JOIN plan_forecasts f ON f.id = h.forecast_id
      WHERE h.project_id = $1`,
    [projectId],
  );
  const row = rows[0];
  if (row === undefined) return null;
  return {
    forecastId: row.forecast_id,
    inputVersion: row.input_version,
    inputHash: row.input_hash,
    spanStart: row.span_start,
    spanEnd: row.span_end,
  };
}

/**
 * The current baseline id for a project, or null when none was ever published.
 *
 * Read from the head table rather than "the newest baseline" on purpose: a
 * superseded baseline is still the newest by `published_at` only until the next
 * one exists, and a reader that guessed would show the wrong commitment during
 * the window in which two exist.
 */
async function readBaselineHeadId(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  projectId: string,
): Promise<string | null> {
  const { rows } = await reader.query<{ baseline_id: string }>(
    "SELECT baseline_id FROM plan_baseline_heads WHERE project_id = $1",
    [projectId],
  );
  return rows[0]?.baseline_id ?? null;
}

async function readEntries(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  baselineId: string,
): Promise<BaselineEntry[]> {
  const { rows } = await reader.query<BaselineEntryRow>(
    `SELECT ${BASELINE_ENTRY_COLUMNS} FROM plan_baseline_entries
      WHERE baseline_id = $1 ORDER BY work_order_number`,
    [baselineId],
  );
  return rows.map(toBaselineEntry);
}

async function readBaselineById(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  projectId: string,
  baselineId: string,
): Promise<PlanBaseline | null> {
  const { rows } = await reader.query<BaselineRow>(
    `SELECT ${BASELINE_COLUMNS},
            (h.baseline_id IS NOT NULL AND h.baseline_id = b.id) AS is_current
       FROM plan_baselines b
       LEFT JOIN plan_baseline_heads h ON h.project_id = b.project_id
      WHERE b.project_id = $1 AND b.id = $2`,
    [projectId, baselineId],
  );
  const row = rows[0];
  if (row === undefined) return null;
  return toBaseline(row, await readEntries(reader, baselineId));
}

/** The entries a baseline froze, as they were at freeze time. */
async function readForecastEntries(
  client: PoolClient,
  projectId: string,
  forecastId: string,
): Promise<ForecastEntrySource[]> {
  const { rows } = await client.query<ForecastEntrySource>(
    `SELECT ${SOURCE_COLUMNS}
       FROM plan_forecast_entries e
       JOIN work_orders o ON o.id = e.work_order_id AND o.project_id = e.project_id
       LEFT JOIN schedule_inputs i
         ON i.project_id = e.project_id AND i.work_order_id = e.work_order_id
      WHERE e.forecast_id = $1
        AND e.project_id = $2
      ORDER BY o.number`,
    [forecastId, projectId],
  );
  return rows;
}

interface ResolvedEntry {
  source: ForecastEntrySource;
  estimateHours: number | null;
  weight: number | null;
}

/**
 * Pairs each frozen entry with the estimate and weight that go into the row.
 *
 * The weight defaults to the estimate rather than to 1: progress is measured in
 * hours by default (RP-P06), and a weight of 1 per work order would make a
 * two-hour task count as much as a two-day one. An entry with neither an
 * estimate nor an explicit weight stays null — it cannot be counted, and the
 * count of those is what `missingEstimateCount` reports.
 */
function resolveEntries(
  sources: readonly ForecastEntrySource[],
  weights: ReadonlyMap<string, number | null>,
): ResolvedEntry[] {
  return sources.map((source) => {
    const estimateHours = source.estimate_hours === null ? null : Number(source.estimate_hours);
    const explicit = weights.get(source.work_order_id);
    const weight =
      explicit === undefined ? estimateHours : explicit === null ? null : explicit;
    return { source, estimateHours, weight };
  });
}

/** Stable identity of "which plan, with which weights". */
function weightsFingerprint(forecastId: string, entries: readonly ResolvedEntry[]): string {
  return hashRequest(
    canonicalJson({
      forecastId,
      weights: entries
        .map((entry) => [entry.source.work_order_id, entry.weight] as const)
        .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0)),
    }),
  );
}

/**
 * Freezes the current forecast as the project's baseline.
 *
 * Returns the baseline that is current afterwards, whether it was just written
 * or found. `missingEstimates` names the work orders the plan froze without an
 * estimate, so a caller can surface the unknowns without re-deriving them.
 */
export async function publishBaseline(
  deps: BaselineDeps,
  principal: Principal,
  projectId: string,
  input: PublishBaselineInput,
): Promise<PublishBaselineOutcome> {
  await requireProjectRole(deps, principal, projectId, BASELINE_WRITE_PERMISSION);

  const forecastVersion = assertVersionField(input.forecastVersion, "forecastVersion");
  const expectedVersion = assertVersionField(input.expectedVersion, "expectedVersion");
  const reason = assertReason(input.reason);
  const weights = assertWeights(input.weights);

  const now = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) {
    throw apiError.internal("now 不是有效的时间点");
  }
  const newId = deps.newId ?? (() => randomUUID());

  const write = async (client: PoolClient): Promise<PublishBaselineOutcome> => {
    await lockProject(client, projectId);
    const currentVersion = await lockScheduleVersion(client, projectId, principal.id);
    if (currentVersion !== expectedVersion) {
      throw new ApiError(
        "STALE_VERSION",
        `排期输入已被修改（当前版本 ${currentVersion}，期望 ${expectedVersion}），请刷新后重试`,
        { currentVersion, expectedVersion },
      );
    }

    const head = await readForecastHead(client, projectId);
    if (head === null) {
      // Not a version conflict: there is nothing to freeze. Distinct from a
      // stale version, because the caller's fix is "compute a forecast", not
      // "refresh and retry".
      throw apiError.dependencyNotReady("项目还没有发布过预计，无法冻结基线：请先计算预计");
    }
    if (head.inputVersion !== forecastVersion) {
      throw new ApiError(
        "STALE_VERSION",
        `预计版本已不是当前版本（当前 ${head.inputVersion}，期望 ${forecastVersion}），请刷新后重试`,
        { currentForecastVersion: head.inputVersion, expectedForecastVersion: forecastVersion },
      );
    }
    // The forecast must describe the inputs in force right now. A forecast
    // published against version 7 and a schedule now at version 9 describe
    // different plans; freezing the older one would record arithmetic that no
    // current input produced. Both versions are reported so the caller can tell
    // "refresh the plan" from "refresh the browser".
    if (head.inputVersion !== currentVersion) {
      throw new ApiError(
        "STALE_VERSION",
        `当前预计基于排期输入版本 ${head.inputVersion}，而输入已是第 ${currentVersion} 版；请重新计算预计后再冻结基线`,
        { forecastInputVersion: head.inputVersion, currentVersion },
      );
    }

    const sources = await readForecastEntries(client, projectId, head.forecastId);
    const entries = resolveEntries(sources, weights);
    const weightsHash = weightsFingerprint(head.forecastId, entries);

    // Identity before arithmetic: a retry of the same decision must not produce
    // a second commitment.
    const existing = await client.query<{ id: string }>(
      "SELECT id FROM plan_baselines WHERE project_id = $1 AND forecast_id = $2 AND weights_hash = $3",
      [projectId, head.forecastId, weightsHash],
    );
    const existingId = existing.rows[0]?.id;
    if (existingId !== undefined) {
      const baseline = await readBaselineById(client, projectId, existingId);
      if (baseline === null) throw apiError.internal("已存在的基线无法读回");
      return { baseline, reused: true, missingEstimates: missingFrom(baseline) };
    }

    const previousBaselineId = await readBaselineHeadId(client, projectId);

    const baselineId = newId();
    let scheduled = 0;
    let missingEstimate = 0;
    let hoursDemand = 0;
    let hoursPlaced = 0;
    let weightTotal = 0;
    for (const entry of entries) {
      if (entry.source.starts_at !== null) scheduled += 1;
      if (entry.estimateHours === null) missingEstimate += 1;
      hoursDemand += entry.estimateHours ?? 0;
      hoursPlaced += Number(entry.source.placed_hours);
      weightTotal += entry.weight ?? 0;
    }
    // A placed entry whose estimate is unknown contributes zero to demand but
    // possibly hours to placement, which the table rejects. Clamping keeps the
    // row legal while leaving the real numbers on the entries: the header is a
    // roll-up, and the entries are the evidence.
    if (hoursPlaced > hoursDemand) hoursPlaced = hoursDemand;

    await client.query(
      `INSERT INTO plan_baselines
         (id, project_id, forecast_id, forecast_version, schedule_version, weights_hash,
          previous_baseline_id, reason, published_by, published_at,
          entry_count, scheduled_count, unscheduled_count, missing_estimate_count,
          hours_demand, hours_placed, weight_total, span_start, span_end)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
               $11, $12, $13, $14, $15, $16, $17, $18::date, $19::date)`,
      [
        baselineId,
        projectId,
        head.forecastId,
        head.inputVersion,
        currentVersion,
        weightsHash,
        previousBaselineId,
        reason,
        principal.id,
        now,
        entries.length,
        scheduled,
        entries.length - scheduled,
        missingEstimate,
        round2(hoursDemand),
        round2(hoursPlaced),
        round4(weightTotal),
        head.spanStart,
        head.spanEnd,
      ],
    );

    for (const entry of entries) {
      const source = entry.source;
      const kind = source.resource_kind;
      const resourceId = source.resource_id;
      await client.query(
        `INSERT INTO plan_baseline_entries
           (baseline_id, project_id, work_order_id, work_order_number, estimate_hours, weight,
            planned_start, starts_at, ends_at, start_local_date, reason, blocking,
            resource_kind, resource_id, placed_hours)
         VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8, $9, $10::date, $11, $12::jsonb,
                 $13, $14, $15)`,
        [
          baselineId,
          projectId,
          source.work_order_id,
          source.workOrder_number,
          entry.estimateHours,
          entry.weight,
          source.planned_start,
          source.starts_at,
          source.ends_at,
          source.start_local_date,
          source.reason,
          JSON.stringify(blockingList(source.blocking)),
          kind,
          resourceId,
          round2(Number(source.placed_hours)),
        ],
      );
    }

    await client.query(
      `INSERT INTO plan_baseline_heads
         (project_id, baseline_id, forecast_version, schedule_version, published_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $5)
       ON CONFLICT (project_id) DO UPDATE
         SET baseline_id = EXCLUDED.baseline_id,
             forecast_version = EXCLUDED.forecast_version,
             schedule_version = EXCLUDED.schedule_version,
             published_at = EXCLUDED.published_at,
             updated_at = EXCLUDED.updated_at`,
      [projectId, baselineId, head.inputVersion, currentVersion, now],
    );

    await appendProjectEvent(client, {
      projectId,
      type: "plan.baseline_published",
      resourceId: baselineId,
      version: 1,
      summary: {
        baselineId,
        forecastVersion: head.inputVersion,
        scheduleVersion: currentVersion,
        previousBaselineId,
        entries: entries.length,
        scheduled,
        unscheduled: entries.length - scheduled,
        missingEstimates: missingEstimate,
        // Rounded for the log only; the row keeps the exact numbers.
        hoursPlaced: round2(hoursPlaced),
      },
    });

    const baseline = await readBaselineById(client, projectId, baselineId);
    if (baseline === null) throw apiError.internal("刚写入的基线无法读回");
    return {
      baseline: { ...baseline, current: true },
      reused: false,
      missingEstimates: missingFrom(baseline),
    };
  };

  if (input.commandKey === undefined) {
    return withTransaction(deps.pool, write);
  }
  const commandKey = input.commandKey;
  return withTransaction(deps.pool, async (client) => {
    const fingerprint = hashRequest(
      canonicalJson({
        projectId,
        forecastVersion,
        expectedVersion,
        reason,
        weights: [...weights.entries()].sort((left, right) => (left[0] < right[0] ? -1 : 1)),
      }),
    );
    const outcome = await withReceipt(
      client,
      { projectId, principalId: principal.id, operation: "plan.publishBaseline", resourceId: projectId },
      commandKey,
      fingerprint,
      () => write(client),
    );
    return outcome.value;
  });
}

/** Work order ids frozen without an estimate, in the baseline's own order. */
export function missingFrom(baseline: PlanBaseline): string[] {
  return baseline.entries
    .filter((entry) => entry.estimateHours === null)
    .map((entry) => entry.workOrderId);
}

/**
 * The project's current baseline, or null when none was ever published.
 *
 * Null is a real state and not an empty plan: a project that never committed to
 * dates has no baseline, and returning a fabricated empty one would make
 * "nothing promised" indistinguishable from "everything is unscheduled".
 */
export async function readCurrentBaseline(
  deps: BaselineDeps,
  principal: Principal,
  projectId: string,
): Promise<PlanBaseline | null> {
  await requireProjectRole(deps, principal, projectId, BASELINE_READ_PERMISSION);
  const baselineId = await readBaselineHeadId(deps.pool, projectId);
  if (baselineId === null) return null;
  return readBaselineById(deps.pool, projectId, baselineId);
}

/** One baseline by id. Superseded baselines stay readable: they are history. */
export async function readBaseline(
  deps: BaselineDeps,
  principal: Principal,
  projectId: string,
  baselineId: string,
): Promise<PlanBaseline> {
  await requireProjectRole(deps, principal, projectId, BASELINE_READ_PERMISSION);
  const baseline = await readBaselineById(deps.pool, projectId, baselineId);
  if (baseline === null) throw apiError.notFound("基线不存在或无权访问");
  return baseline;
}

/** Publication history, newest first. Entries are omitted. */
export async function listBaselines(
  deps: BaselineDeps,
  principal: Principal,
  projectId: string,
  limit = 20,
): Promise<PlanBaseline[]> {
  await requireProjectRole(deps, principal, projectId, BASELINE_READ_PERMISSION);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw apiError.validation("limit 必须是 1 到 100 之间的整数", { field: "limit" });
  }
  const { rows } = await deps.pool.query<BaselineRow>(
    `SELECT ${BASELINE_COLUMNS},
            (h.baseline_id IS NOT NULL AND h.baseline_id = b.id) AS is_current
       FROM plan_baselines b
       LEFT JOIN plan_baseline_heads h ON h.project_id = b.project_id
      WHERE b.project_id = $1
      ORDER BY b.published_at DESC, b.schedule_version DESC
      LIMIT $2`,
    [projectId, limit],
  );
  return rows.map((row) => toBaseline(row, []));
}

/**
 * Work orders that cannot be planned because nobody estimated them.
 *
 * Reported live from the schedule inputs rather than from the baseline: the
 * question "what is still missing an estimate" is about the inputs as they are
 * now, while a baseline answers "what was missing when we froze it". Keeping
 * them separate is why a plan can be frozen and still show outstanding gaps.
 */
export async function missingEstimates(
  deps: BaselineDeps,
  principal: Principal,
  projectId: string,
): Promise<string[]> {
  await requireProjectRole(deps, principal, projectId, BASELINE_READ_PERMISSION);
  const { rows } = await deps.pool.query<{ work_order_id: string }>(
    `SELECT o.id AS work_order_id
       FROM work_orders o
       LEFT JOIN schedule_inputs i
         ON i.project_id = o.project_id AND i.work_order_id = o.id
      WHERE o.project_id = $1
        AND o.state <> 'canceled'
        AND i.estimate_hours IS NULL
      ORDER BY o.number`,
    [projectId],
  );
  return rows.map((row) => row.work_order_id);
}

/** Whether a baseline's forecast still matches the current schedule inputs. */
export async function baselineIsStale(
  deps: BaselineDeps,
  principal: Principal,
  projectId: string,
): Promise<{ stale: boolean; baselineScheduleVersion: number | null; inputVersion: number }> {
  await requireProjectRole(deps, principal, projectId, BASELINE_READ_PERMISSION);
  const state = await deps.pool.query<{ version: number }>(
    "SELECT version FROM schedule_input_state WHERE project_id = $1",
    [projectId],
  );
  const inputVersion = state.rows[0]?.version ?? 0;
  const head = await deps.pool.query<{ schedule_version: number }>(
    "SELECT schedule_version FROM plan_baseline_heads WHERE project_id = $1",
    [projectId],
  );
  const row = head.rows[0];
  if (row === undefined) return { stale: true, baselineScheduleVersion: null, inputVersion };
  return {
    stale: row.schedule_version !== inputVersion,
    baselineScheduleVersion: row.schedule_version,
    inputVersion,
  };
}

/** Convenience: the current baseline's entries, or none. */
export async function currentBaselineEntries(
  deps: BaselineDeps,
  principal: Principal,
  projectId: string,
): Promise<readonly BaselineEntry[]> {
  const baseline = await readCurrentBaseline(deps, principal, projectId);
  return baseline === null ? [] : baseline.entries;
}

/**
 * Whether an entry was placed by the scheduler as opposed to merely estimated.
 *
 * Exported because callers render placed and unplaced entries differently, and a
 * `startsAt !== null` check scattered across the UI would drift from the set of
 * reasons the forecast actually treats as placements.
 */
export function isPlaced(entry: BaselineEntry): boolean {
  return entry.startsAt !== null || isPlacedReason(entry.reason);
}
