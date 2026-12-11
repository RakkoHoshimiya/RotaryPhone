/**
 * Publishing a forecast: turning "the inputs as they are right now" into an
 * immutable snapshot with a version and a clock.
 *
 * The forecast itself is a pure function (RP-P03). Everything this module does
 * is about *when* it is allowed to run and *what* it is allowed to overwrite,
 * and the four rules below are the whole design.
 *
 * 1. **Compute outside the transaction, validate inside it.** The arithmetic can
 *    take a while on a large project. Holding the project row lock for that long
 *    would block every other writer, so the inputs are read in a read-only
 *    snapshot, the forecast is computed with no lock held, and only then is the
 *    project locked long enough to check that the inputs have not moved. If they
 *    have, nothing is written: a snapshot computed from inputs that no longer
 *    exist is not "slightly stale", it is wrong, and publishing it would put a
 *    date in front of a customer that no rule produced.
 *
 * 2. **The snapshot is immutable; the head moves.** `plan_forecasts` and its
 *    entries are append-only (enforced by triggers). "The date we promised last
 *    Tuesday" must not change because somebody edited an estimate on Wednesday.
 *    The current answer lives in `plan_forecast_heads`, a single mutable row per
 *    project. Retracting a forecast therefore does not mean editing it — it
 *    means publishing a new one.
 *
 * 3. **Retries are idempotent, by identity rather than by hope.** A snapshot is
 *    identified by `(project, input_version, input_hash, as_of_bucket)`, where
 *    the bucket is `as_of` truncated to the minute. A retry a few milliseconds
 *    later lands in the same bucket and finds the earlier row instead of
 *    publishing a near-duplicate. Past that minute the answer genuinely may
 *    differ — the forecast is a function of "now" — so a new publication is
 *    correct rather than a duplicate.
 *
 * 4. **The clock is recorded, not implied.** `as_of` is stored on the snapshot
 *    because a forecast is a function of `now`: without the `now` it used, a
 *    snapshot cannot be reproduced or even explained. `trigger` records why it
 *    exists, because "nobody touched anything but the dates moved" is a question
 *    that gets asked about published plans.
 *
 * ## What this module deliberately does not do
 *
 * - It does not schedule. Dispatching a work order is decided by the queue
 *   (RP-Q01) from inputs and state, never by reading a date from here. A
 *   forecast that could hold back dispatch would make "the estimate changed"
 *   indistinguishable from "the work is blocked".
 * - It does not fire itself. Input changes do not call `recompute`; RP-I04 wires
 *   the triggers. Keeping publication manual-until-wired means a project with no
 *   automation still has a coherent plan.
 */

import { randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";

import {
  WEEKDAYS,
  assertCalendar,
  forecast as runForecast,
  type CalendarException,
  type ClockInterval,
  type DependencyEdge,
  type ForecastEntry,
  type ForecastReason,
  type ForecastResult,
  type ForecastTask,
  type ForecastSlot,
  type ResourceKind,
  type ResourceRef,
  type WeekRule,
  type Weekday,
  type WorkingCalendar,
  ForecastError,
} from "@rotaryphone/domain";

import { ApiError, apiError } from "../http/errors.ts";
import { requireProjectRole, type ProjectGuardDeps, type ProjectPermission } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { canonicalJson, hashRequest, withReceipt } from "../db/command-receipt.ts";
import { withTransaction } from "../db/pool.ts";
import { SCHEDULE_INPUT_READ_PERMISSION, SCHEDULE_INPUT_WRITE_PERMISSION } from "./inputs.ts";

/** Reading a published plan is reading the schedule. */
export const PLAN_FORECAST_READ_PERMISSION: ProjectPermission = SCHEDULE_INPUT_READ_PERMISSION;
/** Publishing one is editing it. */
export const PLAN_FORECAST_WRITE_PERMISSION: ProjectPermission = SCHEDULE_INPUT_WRITE_PERMISSION;

/**
 * Why a snapshot exists.
 *
 * `manual` is a person pressing the button, `input-change` is the automation
 * firing because an estimate or date moved, `periodic` is the clock. The
 * distinction matters when a plan looks wrong: "who asked for this" and "what
 * changed" are different investigations.
 */
export const RECOMPUTE_TRIGGERS = ["manual", "input-change", "periodic"] as const;
export type RecomputeTrigger = (typeof RECOMPUTE_TRIGGERS)[number];

/**
 * How far ahead the forecast looks.
 *
 * Bounded on purpose: on an unbounded horizon "no capacity" stops meaning
 * anything, because every task eventually finds a slot in 2031.
 */
export const DEFAULT_HORIZON_DAYS = 180;

/** One work order's line in a published snapshot. */
export interface ForecastEntryRow {
  workOrderId: string;
  /** ISO instant, or null when nothing could be placed. */
  startsAt: string | null;
  endsAt: string | null;
  /** Local calendar date of the start, or null. */
  startLocalDate: string | null;
  reason: ForecastReason;
  /** Predecessors whose unknown finish is the binding constraint, sorted. */
  blocking: readonly string[];
  conflictWith: string | null;
  resource: ResourceRef | null;
  placedHours: number;
}

/** A published snapshot, as a reader sees it. */
export interface ForecastSnapshot {
  id: string;
  projectId: string;
  inputVersion: number;
  inputHash: string;
  trigger: RecomputeTrigger;
  asOf: string;
  asOfBucket: string;
  horizonDays: number;
  computedAt: string;
  computedBy: string;
  calendarId: string | null;
  entryCount: number;
  scheduledCount: number;
  unscheduledCount: number;
  hoursDemand: number;
  hoursPlaced: number;
  span: { start: string | null; end: string | null };
  entries: readonly ForecastEntryRow[];
  /** True when this snapshot is the project's current one. */
  current: boolean;
}

export interface RecomputeInput {
  trigger?: RecomputeTrigger;
  horizonDays?: number;
  /** Which calendar to compute against; defaults to the project's first one. */
  calendarId?: string | null;
  commandKey?: string;
}

export interface RecomputeOutcome {
  snapshot: ForecastSnapshot;
  /**
   * True when an identical snapshot already existed for this input version and
   * clock minute, so nothing new was published.
   */
  reused: boolean;
}

export interface RecomputeDeps extends ProjectGuardDeps {
  newId?: () => string;
  now?: () => Date;
}

interface InputRow {
  work_order_id: string;
  estimate_hours: string | null;
  planned_start: string | null;
  not_before: Date | null;
  resource_kind: string | null;
  resource_id: string | null;
}

interface OrderRow {
  id: string;
  number: number;
  state: string;
}

interface EdgeRow {
  work_order_id: string;
  depends_on_id: string;
}

interface CalendarRow {
  id: string;
  name: string;
  time_zone: string;
  work_week: unknown;
  version: number;
}

interface ExceptionRow {
  exception_date: string;
  kind: string;
  intervals: unknown;
  note: string | null;
}

interface CapacityRow {
  resource_kind: string;
  resource_id: string;
  hours_per_day: string;
}

interface ForecastRow {
  id: string;
  project_id: string;
  input_version: number;
  input_hash: string;
  trigger: string;
  as_of: Date;
  as_of_bucket: Date;
  horizon_days: number;
  computed_at: Date;
  computed_by: string;
  calendar_id: string | null;
  entry_count: number;
  scheduled_count: number;
  unscheduled_count: number;
  hours_demand: string;
  hours_placed: string;
  span_start: string | null;
  span_end: string | null;
  is_current: boolean | null;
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

const INPUT_COLUMNS = `work_order_id,
        estimate_hours::text AS estimate_hours,
        to_char(planned_start, 'YYYY-MM-DD') AS planned_start,
        not_before,
        resource_kind,
        resource_id`;

const FORECAST_COLUMNS = `f.id,
        f.project_id,
        f.input_version,
        f.input_hash,
        f.trigger,
        f.as_of,
        f.as_of_bucket,
        f.horizon_days,
        f.computed_at,
        f.computed_by,
        f.calendar_id,
        f.entry_count,
        f.scheduled_count,
        f.unscheduled_count,
        f.hours_demand::text AS hours_demand,
        f.hours_placed::text AS hours_placed,
        to_char(f.span_start, 'YYYY-MM-DD') AS span_start,
        to_char(f.span_end, 'YYYY-MM-DD') AS span_end`;

const ENTRY_COLUMNS = `work_order_id,
        starts_at,
        ends_at,
        to_char(start_local_date, 'YYYY-MM-DD') AS start_local_date,
        reason,
        blocking,
        conflict_with,
        resource_kind,
        resource_id,
        placed_hours::text AS placed_hours`;

/** Work orders in these states never appear in a plan. */
const EXCLUDED_STATES = new Set(["canceled"]);

function isTrigger(value: unknown): value is RecomputeTrigger {
  return typeof value === "string" && (RECOMPUTE_TRIGGERS as readonly string[]).includes(value);
}

function assertTrigger(raw: unknown): RecomputeTrigger {
  if (raw === undefined) return "manual";
  if (!isTrigger(raw)) {
    throw apiError.validation(`trigger 只能是 ${RECOMPUTE_TRIGGERS.join('、')}`, {
      field: "trigger",
      known: [...RECOMPUTE_TRIGGERS],
    });
  }
  return raw;
}

function assertHorizonDays(raw: unknown): number {
  if (raw === undefined) return DEFAULT_HORIZON_DAYS;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0 || raw > 3650) {
    throw apiError.validation("horizonDays 必须是 1 到 3650 之间的整数", { field: "horizonDays" });
  }
  return raw;
}

/**
 * Truncates an instant to the minute.
 *
 * The bucket is the cheap identity that makes a retry a replay instead of a new
 * publication. Anything finer would create a second row on every retry; anything
 * coarser would hide a real change of answer.
 */
export function forecastBucket(instant: Date): Date {
  const bucket = new Date(instant.getTime());
  bucket.setUTCSeconds(0, 0);
  return bucket;
}

/**
 * A hash of exactly the inputs the forecast consumed.
 *
 * Two things depend on this being exhaustive. The write transaction compares a
 * fresh hash against the one used for the arithmetic, so a field missing here
 * would let stale inputs publish silently; and the snapshot identity includes
 * it, so a version that did not move while its inputs did still produces a new
 * answer instead of an overwrite.
 */
export function inputFingerprint(parts: {
  projectId: string;
  inputVersion: number;
  inputs: readonly unknown[];
  edges: readonly unknown[];
  orders: readonly unknown[];
  calendar: unknown;
  horizonDays: number;
}): string {
  return hashRequest(
    canonicalJson({
      projectId: parts.projectId,
      inputVersion: parts.inputVersion,
      inputs: parts.inputs,
      edges: parts.edges,
      // The order list is an input too: a work order created while the
      // arithmetic ran has no estimate yet, so it would silently be missing from
      // a snapshot that claims to list every order. Its state matters for the
      // same reason — an order that finished mid-computation changes what the
      // plan should say about everything behind it.
      orders: parts.orders,
      calendar: parts.calendar,
      horizonDays: parts.horizonDays,
    }),
  );
}

function toNumber(text: string | null): number {
  return text === null ? 0 : Number(text);
}

function toEntryRow(row: EntryRow): ForecastEntryRow {
  const blocking = Array.isArray(row.blocking) ? (row.blocking as unknown[]).map((item) => String(item)) : [];
  const kind = row.resource_kind;
  const resource: ResourceRef | null =
    kind !== null && row.resource_id !== null && kind !== ""
      ? { kind: kind as ResourceKind, id: row.resource_id }
      : null;
  return {
    workOrderId: row.work_order_id,
    startsAt: row.starts_at === null ? null : row.starts_at.toISOString(),
    endsAt: row.ends_at === null ? null : row.ends_at.toISOString(),
    startLocalDate: row.start_local_date,
    reason: row.reason as ForecastReason,
    blocking,
    conflictWith: row.conflict_with,
    resource,
    placedHours: toNumber(row.placed_hours),
  };
}

function toSnapshot(row: ForecastRow, entries: readonly ForecastEntryRow[]): ForecastSnapshot {
  if (!isTrigger(row.trigger)) {
    throw apiError.internal(`快照 ${row.id} 的 trigger 值无法识别：${row.trigger}`);
  }
  return {
    id: row.id,
    projectId: row.project_id,
    inputVersion: row.input_version,
    inputHash: row.input_hash,
    trigger: row.trigger,
    asOf: row.as_of.toISOString(),
    asOfBucket: row.as_of_bucket.toISOString(),
    horizonDays: row.horizon_days,
    computedAt: row.computed_at.toISOString(),
    computedBy: row.computed_by,
    calendarId: row.calendar_id,
    entryCount: row.entry_count,
    scheduledCount: row.scheduled_count,
    unscheduledCount: row.unscheduled_count,
    hoursDemand: toNumber(row.hours_demand),
    hoursPlaced: toNumber(row.hours_placed),
    span: { start: row.span_start, end: row.span_end },
    entries,
    current: row.is_current === true,
  };
}

async function withReadSnapshot<T>(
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

async function lockProject(client: PoolClient, projectId: string): Promise<void> {
  const locked = await client.query<{ id: string }>("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [
    projectId,
  ]);
  if (locked.rowCount === 0) throw apiError.notFound("项目不存在或无权访问");
}

async function readInputVersion(client: PoolClient, projectId: string): Promise<number> {
  const { rows } = await client.query<{ version: number }>(
    "SELECT version FROM schedule_input_state WHERE project_id = $1",
    [projectId],
  );
  return rows[0]?.version ?? 0;
}

async function readInputs(client: PoolClient, projectId: string): Promise<InputRow[]> {
  const { rows } = await client.query<InputRow>(
    `SELECT ${INPUT_COLUMNS} FROM schedule_inputs
      WHERE project_id = $1
      ORDER BY work_order_id`,
    [projectId],
  );
  return rows;
}

async function readOrders(client: PoolClient, projectId: string): Promise<OrderRow[]> {
  const { rows } = await client.query<OrderRow>(
    `SELECT id, number, state FROM work_orders
      WHERE project_id = $1
      ORDER BY number`,
    [projectId],
  );
  return rows.filter((row) => !EXCLUDED_STATES.has(row.state));
}

async function readEdges(client: PoolClient, projectId: string): Promise<EdgeRow[]> {
  const { rows } = await client.query<EdgeRow>(
    `SELECT work_order_id, depends_on_id FROM work_order_dependencies
      WHERE project_id = $1
      ORDER BY work_order_id, depends_on_id`,
    [projectId],
  );
  return rows;
}

async function readCalendar(
  client: PoolClient,
  projectId: string,
  calendarId: string | null,
): Promise<{ row: CalendarRow; exceptions: ExceptionRow[]; capacities: CapacityRow[] } | null> {
  const { rows } = await client.query<CalendarRow>(
    `SELECT id, name, time_zone, work_week, version FROM working_calendars
      WHERE project_id = $1 ${calendarId === null ? "" : "AND id = $2"}
      ORDER BY name, id
      LIMIT 1`,
    calendarId === null ? [projectId] : [projectId, calendarId],
  );
  const row = rows[0];
  if (row === undefined) {
    if (calendarId !== null) throw apiError.notFound("工作日历不存在或不属于该项目");
    return null;
  }
  const exceptions = await client.query<ExceptionRow>(
    `SELECT to_char(exception_date, 'YYYY-MM-DD') AS exception_date, kind, intervals, note
       FROM working_calendar_exceptions WHERE calendar_id = $1 ORDER BY exception_date`,
    [row.id],
  );
  const capacities = await client.query<CapacityRow>(
    `SELECT resource_kind, resource_id, hours_per_day::text AS hours_per_day
       FROM schedule_capacities WHERE project_id = $1 ORDER BY resource_kind, resource_id`,
    [projectId],
  );
  return { row, exceptions: exceptions.rows, capacities: capacities.rows };
}

/**
 * Builds the domain calendar from its stored rows.
 *
 * `assertCalendar` is called rather than trusted: a row written before a rule
 * existed (or by hand) must fail here, loudly, instead of making the scheduler
 * behave strangely.
 */
function toWorkingCalendar(
  row: CalendarRow,
  exceptions: readonly ExceptionRow[],
  capacities: readonly CapacityRow[],
): WorkingCalendar {
  const rawWeek = Array.isArray(row.work_week) ? (row.work_week as unknown[]) : [];
  const workWeek: WeekRule[] = [];
  for (const item of rawWeek) {
    if (item === null || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const weekday = Number(record.weekday);
    if (!WEEKDAYS.includes(weekday as Weekday)) continue;
    const intervals: ClockInterval[] = [];
    const rawIntervals = Array.isArray(record.intervals) ? (record.intervals as unknown[]) : [];
    for (const raw of rawIntervals) {
      if (raw === null || typeof raw !== "object") continue;
      const pair = raw as Record<string, unknown>;
      if (typeof pair.start !== "string" || typeof pair.end !== "string") continue;
      intervals.push({ start: pair.start, end: pair.end });
    }
    workWeek.push({ weekday: weekday as Weekday, intervals });
  }

  const byKind = new Map<ResourceKind, number>();
  for (const capacity of capacities) {
    if (capacity.resource_kind !== "human" && capacity.resource_kind !== "harness") continue;
    const hours = Number(capacity.hours_per_day);
    if (!Number.isFinite(hours) || hours <= 0) continue;
    // A per-resource budget lives on `schedule_capacities`; the domain calendar
    // budgets per kind. The smallest named budget per kind wins, so a team with
    // one part-time member is planned against the tighter number instead of
    // silently ignoring it.
    const previous = byKind.get(capacity.resource_kind);
    byKind.set(capacity.resource_kind, previous === undefined ? hours : Math.min(previous, hours));
  }

  const mapped: CalendarException[] = [];
  for (const item of exceptions) {
    if (item.kind !== "holiday" && item.kind !== "open") continue;
    const rawIntervals = Array.isArray(item.intervals) ? (item.intervals as unknown[]) : [];
    const intervals: ClockInterval[] = [];
    for (const raw of rawIntervals) {
      if (raw === null || typeof raw !== "object") continue;
      const pair = raw as Record<string, unknown>;
      if (typeof pair.start !== "string" || typeof pair.end !== "string") continue;
      intervals.push({ start: pair.start, end: pair.end });
    }
    mapped.push({ date: item.exception_date, kind: item.kind, intervals, note: item.note });
  }

  return assertCalendar({
    id: row.id,
    name: row.name,
    timeZone: row.time_zone,
    workWeek,
    exceptions: mapped,
    capacities: {
      ...(byKind.has("human") ? { human: byKind.get("human")! } : {}),
      ...(byKind.has("harness") ? { harness: byKind.get("harness")! } : {}),
    },
    version: row.version,
  });
}

interface Prepared {
  inputVersion: number;
  inputHash: string;
  calendarId: string | null;
  tasks: ForecastTask[];
  edges: DependencyEdge[];
  slots: ForecastSlot[];
  /** Serialisable form of the inputs, for the hash and for diagnostics. */
  fingerprintParts: { inputs: unknown[]; edges: unknown[]; calendar: unknown };
}

async function prepare(
  client: PoolClient,
  projectId: string,
  calendarId: string | null,
  horizonDays: number,
): Promise<Prepared> {
  const inputVersion = await readInputVersion(client, projectId);
  const inputs = await readInputs(client, projectId);
  const orders = await readOrders(client, projectId);
  const rawEdges = await readEdges(client, projectId);
  const loaded = await readCalendar(client, projectId, calendarId);

  const calendar = loaded === null ? null : toWorkingCalendar(loaded.row, loaded.exceptions, loaded.capacities);

  const known = new Set(orders.map((order) => order.id));
  const ordersById = new Map(orders.map((order) => [order.id, order]));
  const inputByOrder = new Map(inputs.map((row) => [row.work_order_id, row]));

  const tasks: ForecastTask[] = [];
  const resourceKeys = new Map<string, ResourceRef>();
  for (const order of orders) {
    const row = inputByOrder.get(order.id);
    const kind = row?.resource_kind ?? null;
    const resourceId = row?.resource_id ?? null;
    const resource: ResourceRef | null =
      kind !== null && resourceId !== null ? { kind: kind as ResourceKind, id: resourceId } : null;
    if (resource !== null) resourceKeys.set(`${resource.kind}:${resource.id}`, resource);
    tasks.push({
      workOrderId: order.id,
      estimateHours: row?.estimate_hours === null || row?.estimate_hours === undefined ? null : Number(row.estimate_hours),
      plannedStart: row?.planned_start ?? null,
      notBefore: row?.not_before === null || row?.not_before === undefined ? null : row.not_before.toISOString(),
      resource,
      // `number` is unique per project and is the order people read the board
      // in, so it doubles as the tie-break priority. Without it two equally ready
      // unprioritised tasks would be ordered by uuid, which nobody can predict.
      priority: order.number,
      state: order.state,
    });
  }

  const edges: DependencyEdge[] = [];
  for (const edge of rawEdges) {
    // An edge to a cancelled or missing order carries no constraint: the plan
    // must not claim a dependency on work that no longer exists.
    if (!known.has(edge.work_order_id) || !known.has(edge.depends_on_id)) continue;
    if (!ordersById.has(edge.depends_on_id)) continue;
    edges.push({ orderId: edge.work_order_id, dependsOnId: edge.depends_on_id });
  }

  const slots: ForecastSlot[] =
    calendar === null ? [] : [...resourceKeys.values()].map((resource) => ({ resource, calendar }));

  const inputHash = inputFingerprint({
    projectId,
    inputVersion,
    inputs: inputs.map((row) => ({
      workOrderId: row.work_order_id,
      estimateHours: row.estimate_hours,
      plannedStart: row.planned_start,
      notBefore: row.not_before === null ? null : row.not_before.toISOString(),
      resource: row.resource_kind === null ? null : `${row.resource_kind}:${row.resource_id ?? ""}`,
    })),
    edges: edges.map((edge) => `${edge.orderId}->${edge.dependsOnId}`).sort(),
    orders: orders.map((order) => `${order.id}:${order.state}`).sort(),
    // 指纹必须覆盖排期真正读到的每一样东西。
    //
    // 原来只有 `id/version/timeZone/workWeek`：而 `schedule_capacities` 是独立
    // 于 `working_calendars.version` 的一张表，改容量不会动日历版本；日历例外
    // 同理。少这两项就会出现「输入变了但指纹没变」——命中旧快照，把已经过时的
    // 排期当成当前结果给出去，而且没有任何地方会报错。
    calendar:
      calendar === null
        ? null
        : {
            id: calendar.id,
            version: calendar.version,
            timeZone: calendar.timeZone,
            workWeek: calendar.workWeek,
            exceptions: calendar.exceptions,
            capacities: calendar.capacities,
          },
    horizonDays,
  });

  return {
    inputVersion,
    inputHash,
    calendarId: calendar === null ? null : calendar.id,
    tasks,
    edges,
    slots,
    fingerprintParts: {
      inputs: inputs.map((row) => row.work_order_id),
      edges: edges.map((edge) => `${edge.orderId}->${edge.dependsOnId}`).sort(),
      calendar: calendar === null ? null : calendar.id,
    },
  };
}

/**
 * Runs the pure forecast and turns its input complaints into a 422.
 *
 * A `ForecastError` means the stored inputs cannot be scheduled — a cycle, a
 * dangling edge, a duplicated order. That is a defect in the schedule inputs, not
 * a server fault, so it must not surface as a 500.
 */
function computeForecast(input: Parameters<typeof runForecast>[0]): ForecastResult {
  try {
    return runForecast(input);
  } catch (error) {
    if (error instanceof ForecastError) {
      throw apiError.validation(`无法计算预计：${error.message}`, { field: error.field });
    }
    throw error;
  }
}

function mapEntries(result: ForecastResult): ForecastEntryRow[] {
  return result.entries.map((entry: ForecastEntry) => ({
    workOrderId: entry.workOrderId,
    startsAt: entry.start,
    endsAt: entry.end,
    startLocalDate: entry.startLocalDate,
    reason: entry.reason,
    blocking: entry.blockingDependencies,
    conflictWith: entry.conflictWith,
    resource: entry.resource,
    placedHours: entry.placedHours,
  }));
}

async function readSnapshotById(
  reader: Pick<Pool, "query">,
  projectId: string,
  forecastId: string,
): Promise<ForecastSnapshot | null> {
  const { rows } = await reader.query<ForecastRow>(
    `SELECT ${FORECAST_COLUMNS},
            (h.forecast_id IS NOT NULL AND h.forecast_id = f.id) AS is_current
       FROM plan_forecasts f
       LEFT JOIN plan_forecast_heads h ON h.project_id = f.project_id
      WHERE f.project_id = $1 AND f.id = $2`,
    [projectId, forecastId],
  );
  const row = rows[0];
  if (row === undefined) return null;
  const entries = await reader.query<EntryRow>(
    `SELECT ${ENTRY_COLUMNS} FROM plan_forecast_entries
      WHERE forecast_id = $1 ORDER BY work_order_id`,
    [forecastId],
  );
  return toSnapshot(row, entries.rows.map(toEntryRow));
}

/**
 * Publishes a forecast for the project, or recognises one it already published.
 *
 * The returned snapshot is the one that is current afterwards, whether it was
 * just written or found.
 */
export async function recompute(
  deps: RecomputeDeps,
  principal: Principal,
  projectId: string,
  input: RecomputeInput = {},
): Promise<RecomputeOutcome> {
  await requireProjectRole(deps, principal, projectId, PLAN_FORECAST_WRITE_PERMISSION);
  const trigger = assertTrigger(input.trigger);
  const horizonDays = assertHorizonDays(input.horizonDays);
  const calendarId = input.calendarId ?? null;
  const now = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) throw apiError.internal("now 不是有效的时间点");
  const newId = deps.newId ?? (() => randomUUID());
  const asOfBucket = forecastBucket(now);

  const prepared = await withReadSnapshot(deps.pool, (client) =>
    prepare(client, projectId, calendarId, horizonDays),
  );

  const result = computeForecast({
    tasks: prepared.tasks,
    edges: prepared.edges,
    slots: prepared.slots,
    now,
    horizonDays,
  });

  const entries = mapEntries(result);

  const write = async (client: PoolClient): Promise<RecomputeOutcome> => {
    await lockProject(client, projectId);

    // Rule 1, second half: the inputs that produced this arithmetic must still
    // be the inputs. A version bump is the normal signal; the hash also catches
    // a row edited without one, which is a bug we would rather refuse to
    // publish than paper over.
    const currentVersion = await readInputVersion(client, projectId);
    if (currentVersion !== prepared.inputVersion) {
      throw new ApiError(
        "STALE_VERSION",
        `排期输入在计算期间发生了变化（计算时版本 ${prepared.inputVersion}，当前 ${currentVersion}），请重新发布预计`,
        { expectedVersion: prepared.inputVersion, currentVersion, inputHash: prepared.inputHash },
      );
    }
    const recheck = await prepare(client, projectId, calendarId, horizonDays);
    if (recheck.inputHash !== prepared.inputHash) {
      throw new ApiError(
        "STALE_VERSION",
        "排期输入在计算期间发生了变化（版本号未变但内容已改），请重新发布预计",
        { expectedVersion: prepared.inputVersion, currentVersion, inputHash: prepared.inputHash },
      );
    }

    // Rule 3: an identical question asked again in the same minute already has
    // an answer. Returning it is not a cache hit, it is the same publication.
    const existing = await client.query<{ id: string }>(
      `SELECT id FROM plan_forecasts
        WHERE project_id = $1 AND input_version = $2 AND input_hash = $3 AND as_of_bucket = $4`,
      [projectId, prepared.inputVersion, prepared.inputHash, asOfBucket],
    );
    const existingId = existing.rows[0]?.id;
    if (existingId !== undefined) {
      const snapshot = await readSnapshotById(client, projectId, existingId);
      if (snapshot !== null) return { snapshot: { ...snapshot, current: true }, reused: true };
    }

    const forecastId = newId();
    await client.query(
      `INSERT INTO plan_forecasts
         (id, project_id, input_version, input_hash, trigger, as_of, as_of_bucket, horizon_days,
          computed_at, computed_by, calendar_id, entry_count, scheduled_count, unscheduled_count,
          hours_demand, hours_placed, span_start, span_end)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::date, $18::date)`,
      [
        forecastId,
        projectId,
        prepared.inputVersion,
        prepared.inputHash,
        trigger,
        now,
        asOfBucket,
        horizonDays,
        now,
        principal.id,
        prepared.calendarId,
        entries.length,
        entries.filter((entry) => entry.startsAt !== null).length,
        entries.filter((entry) => entry.startsAt === null).length,
        result.hours.demanded,
        result.hours.placed,
        result.span.start === null ? null : result.span.start.slice(0, 10),
        result.span.end === null ? null : result.span.end.slice(0, 10),
      ],
    );

    for (const entry of entries) {
      await client.query(
        `INSERT INTO plan_forecast_entries
           (forecast_id, project_id, work_order_id, starts_at, ends_at, start_local_date, reason,
            blocking, conflict_with, resource_kind, resource_id, placed_hours)
         VALUES ($1, $2, $3, $4::timestamptz, $5::timestamptz, $6::date, $7, $8::jsonb, $9, $10, $11, $12)`,
        [
          forecastId,
          projectId,
          entry.workOrderId,
          entry.startsAt,
          entry.endsAt,
          entry.startLocalDate,
          entry.reason,
          JSON.stringify(entry.blocking),
          entry.conflictWith,
          entry.resource === null ? null : entry.resource.kind,
          entry.resource === null ? null : entry.resource.id,
          entry.placedHours,
        ],
      );
    }

    // Rule 2: the head moves, the snapshot never does.
    await client.query(
      `INSERT INTO plan_forecast_heads
         (project_id, forecast_id, input_version, input_hash, as_of_bucket, published_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $6)
       ON CONFLICT (project_id) DO UPDATE
          SET forecast_id = EXCLUDED.forecast_id,
              input_version = EXCLUDED.input_version,
              input_hash = EXCLUDED.input_hash,
              as_of_bucket = EXCLUDED.as_of_bucket,
              published_at = EXCLUDED.published_at,
              updated_at = EXCLUDED.updated_at`,
      [projectId, forecastId, prepared.inputVersion, prepared.inputHash, asOfBucket, now],
    );

    await appendProjectEvent(client, {
      projectId,
      type: "plan.forecast_published",
      resourceId: forecastId,
      version: 1,
      summary: {
        forecastId,
        inputVersion: prepared.inputVersion,
        trigger,
        scheduled: entries.filter((entry) => entry.startsAt !== null).length,
        unscheduled: entries.filter((entry) => entry.startsAt === null).length,
        // Rounded for the log only; the snapshot keeps the exact numbers.
        hoursPlaced: Math.round(result.hours.placed * 100) / 100,
      },
    });

    const snapshot = await readSnapshotById(client, projectId, forecastId);
    if (snapshot === null) throw apiError.internal("刚写入的预计快照无法读回");
    return { snapshot: { ...snapshot, current: true }, reused: false };
  };

  if (input.commandKey === undefined) {
    return withTransaction(deps.pool, write);
  }
  const commandKey = input.commandKey;
  return withTransaction(deps.pool, async (client) => {
    const fingerprint = hashRequest(
      canonicalJson({
        projectId,
        trigger,
        horizonDays,
        calendarId,
        inputVersion: prepared.inputVersion,
        inputHash: prepared.inputHash,
      }),
    );
    const outcome = await withReceipt(
      client,
      { projectId, principalId: principal.id, operation: "plan.recompute", resourceId: projectId },
      commandKey,
      fingerprint,
      () => write(client),
    );
    return outcome.value;
  });
}

/**
 * The project's current forecast, or null when none was ever published.
 *
 * Null is a real state: a project that was never scheduled has no plan, and
 * inventing one on read would make "we have not planned this yet" look like "the
 * plan says nothing happens".
 */
export async function readCurrentForecast(
  deps: RecomputeDeps,
  principal: Principal,
  projectId: string,
): Promise<ForecastSnapshot | null> {
  await requireProjectRole(deps, principal, projectId, PLAN_FORECAST_READ_PERMISSION);
  const { rows } = await deps.pool.query<{ forecast_id: string }>(
    "SELECT forecast_id FROM plan_forecast_heads WHERE project_id = $1",
    [projectId],
  );
  const forecastId = rows[0]?.forecast_id;
  if (forecastId === undefined) return null;
  return readSnapshotById(deps.pool, projectId, forecastId);
}

/** One snapshot by id. Published plans stay readable after being superseded. */
export async function readForecast(
  deps: RecomputeDeps,
  principal: Principal,
  projectId: string,
  forecastId: string,
): Promise<ForecastSnapshot> {
  await requireProjectRole(deps, principal, projectId, PLAN_FORECAST_READ_PERMISSION);
  const snapshot = await readSnapshotById(deps.pool, projectId, forecastId);
  if (snapshot === null) throw apiError.notFound("预计快照不存在或无权访问");
  return snapshot;
}

/** Publication history, newest first. Entries are omitted. */
export async function listForecasts(
  deps: RecomputeDeps,
  principal: Principal,
  projectId: string,
  limit = 20,
): Promise<ForecastSnapshot[]> {
  await requireProjectRole(deps, principal, projectId, PLAN_FORECAST_READ_PERMISSION);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw apiError.validation("limit 必须是 1 到 100 之间的整数", { field: "limit" });
  }
  const { rows } = await deps.pool.query<ForecastRow>(
    `SELECT ${FORECAST_COLUMNS},
            (h.forecast_id IS NOT NULL AND h.forecast_id = f.id) AS is_current
       FROM plan_forecasts f
       LEFT JOIN plan_forecast_heads h ON h.project_id = f.project_id
      WHERE f.project_id = $1
      ORDER BY f.computed_at DESC, f.input_version DESC
      LIMIT $2`,
    [projectId, limit],
  );
  return rows.map((row) => toSnapshot(row, []));
}

/**
 * Whether the current snapshot still describes the current inputs.
 *
 * A stale plan is not an error — it is the normal state of a plan somebody
 * edited an estimate against. The point of reporting it is that a reader must not
 * quote a date from a snapshot that predates the inputs it claims to describe.
 */
export async function forecastIsStale(
  deps: RecomputeDeps,
  principal: Principal,
  projectId: string,
): Promise<{ stale: boolean; headVersion: number | null; inputVersion: number }> {
  await requireProjectRole(deps, principal, projectId, PLAN_FORECAST_READ_PERMISSION);
  const state = await deps.pool.query<{ version: number }>(
    "SELECT version FROM schedule_input_state WHERE project_id = $1",
    [projectId],
  );
  const inputVersion = state.rows[0]?.version ?? 0;
  const head = await deps.pool.query<{ input_version: number; input_hash: string }>(
    "SELECT input_version, input_hash FROM plan_forecast_heads WHERE project_id = $1",
    [projectId],
  );
  const row = head.rows[0];
  if (row === undefined) return { stale: true, headVersion: null, inputVersion };
  return { stale: row.input_version !== inputVersion, headVersion: row.input_version, inputVersion };
}

/** Convenience for callers that only need the current plan's entries. */
export async function currentEntries(
  deps: RecomputeDeps,
  principal: Principal,
  projectId: string,
): Promise<readonly ForecastEntryRow[]> {
  const snapshot = await readCurrentForecast(deps, principal, projectId);
  return snapshot === null ? [] : snapshot.entries;
}
