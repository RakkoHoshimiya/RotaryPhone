/**
 * Dependency- and capacity-aware forecasting.
 *
 * The rule this module exists to enforce: **an unanswerable question gets a
 * reason, not a date.** A task with no estimate, no resource, or a predecessor
 * whose finish cannot be predicted is reported as unscheduled with the specific
 * cause. Filling in a plausible-looking date would make the plan look complete
 * and be wrong in a way nobody notices until the date slips.
 *
 * Everything below is a pure function of its inputs: no clock reads, no
 * database. `now` is passed in, so the same inputs always produce the same
 * output and a test never has to sleep.
 */

import {
  CalendarError,
  addDays,
  localDateOf,
  mergeWorkingIntervals,
  wallTimeToUtc,
  workingIntervals,
  type ResourceRef,
  type WorkingCalendar,
  type WorkingInterval,
} from "./calendar.ts";
import { findCycle, type DependencyEdge } from "../work-orders/dependencies.ts";

export const MS_PER_MINUTE = 60_000;
export const MS_PER_HOUR = 3_600_000;

/** Why a task did or did not get a date. */
export type ForecastReason =
  | "scheduled"
  | "completed"
  | "in_progress"
  | "dependency_unknown"
  | "dependency_not_done"
  | "missing_estimate"
  | "missing_resource"
  | "no_calendar"
  | "resource_conflict"
  | "no_capacity";

export interface ForecastTask {
  readonly workOrderId: string;
  /** Hours still to do. `null` means nobody has estimated it. */
  readonly estimateHours: number | null;
  /** Local calendar date the plan pins it to, `YYYY-MM-DD`. */
  readonly plannedStart?: string | null;
  /** Hard "do not start before" instant, ISO-8601. */
  readonly notBefore?: string | null;
  /** Allowed to be null: a task may be unscheduled because it has no resource. */
  readonly resource?: ResourceRef | null;
  /** Lower runs first among tasks that are otherwise equally ready. */
  readonly priority?: number | null;
  readonly state?: string | null;
  /** When it actually began; an in-flight task occupies its slot from here. */
  readonly actualStart?: string | null;
  /** When it actually finished. */
  readonly actualEnd?: string | null;
}

/** A stretch of a resource's time already spoken for by a named task. */
interface Reservation {
  readonly start: Date;
  readonly end: Date;
  readonly workOrderId: string;
}

export interface ForecastSlot {
  readonly resource: ResourceRef;
  readonly calendar: WorkingCalendar;
}

export interface ForecastInput {
  readonly tasks: readonly ForecastTask[];
  readonly edges: readonly DependencyEdge[];
  readonly slots: readonly ForecastSlot[];
  readonly now: Date;
  /** How far ahead to look for a slot. Defaults to 180 days. */
  readonly horizonDays?: number;
}

export interface ForecastEntry {
  readonly workOrderId: string;
  readonly start: string | null;
  readonly end: string | null;
  readonly startLocalDate: string | null;
  readonly reason: ForecastReason;
  /** Predecessors whose finish is the binding constraint, sorted. */
  readonly blockingDependencies: readonly string[];
  /** The task already holding the slot that made this one late, when known. */
  readonly conflictWith: string | null;
  readonly resource: ResourceRef | null;
  /** Hours actually placed, so a partially-placed task is visible. */
  readonly placedHours: number;
}

export interface ForecastResult {
  readonly entries: readonly ForecastEntry[];
  /** Earliest and latest placed dates, for a one-line summary. */
  readonly span: { readonly start: string | null; readonly end: string | null };
  readonly unscheduled: readonly string[];
  /** Total hours the plan asks for versus what it placed. */
  readonly hours: { readonly demanded: number; readonly placed: number };
}

export class ForecastError extends Error {
  readonly field: string;
  constructor(message: string, field: string) {
    super(message);
    this.name = "ForecastError";
    this.field = field;
  }
}

const TERMINAL = "done";
const STARTED = new Set(["queued", "running", "waiting_input", "canceling"]);

/**
 * A task whose timing is already decided: finished, already running, or pinned
 * to a day. Such a task claims its slot before the scheduler looks for room, so
 * it must also be *emitted* before elastic tasks — otherwise a high-priority
 * elastic task consumes the slot a fixed task was about to need, and the
 * dependency order downstream of the fixed task comes out wrong.
 */
function isFixed(task: ForecastTask): boolean {
  if (task.state === TERMINAL) return true;
  if (task.actualStart !== null && task.actualStart !== undefined) return true;
  return task.plannedStart !== null && task.plannedStart !== undefined;
}

/** Stable sort key: priority, then planned day, then id. */
function orderKey(task: ForecastTask): [number, string, string] {
  const priority = typeof task.priority === "number" && Number.isFinite(task.priority)
    ? task.priority
    : Number.MAX_SAFE_INTEGER;
  return [priority, task.plannedStart ?? "9999-12-31", task.workOrderId];
}

function compareKeys(a: [number, string, string], b: [number, string, string]): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
  if (a[2] !== b[2]) return a[2] < b[2] ? -1 : 1;
  return 0;
}

/** Parses an ISO instant, rejecting anything without a time zone. */
function parseInstant(text: string, field: string): Date {
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(text)) {
    throw new ForecastError(`${field} 必须带时区（Z 或 ±HH:MM），收到 ${text}`, field);
  }
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) {
    throw new ForecastError(`${field} 不是有效的时间点：${text}`, field);
  }
  return parsed;
}

function assertFiniteHours(value: number | null | undefined, field: string): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new ForecastError(`${field} 必须是非负小时数，收到 ${String(value)}`, field);
  }
  return value;
}

/**
 * Removes occupied stretches from a set of free windows.
 *
 * Occupancy is charged at whole-window granularity on purpose: a task that
 * started at 10:20 blocks from 10:20 exactly, because that is when the resource
 * stopped being free.
 */
export function subtractOccupancy(
  free: readonly WorkingInterval[],
  busy: readonly { readonly start: Date; readonly end: Date }[],
): WorkingInterval[] {
  if (busy.length === 0) return [...free];
  const sorted = [...busy].sort((a, b) => a.start.getTime() - b.start.getTime());
  const result: WorkingInterval[] = [];

  for (const window of free) {
    let cursor = window.start.getTime();
    const windowEnd = window.end.getTime();
    for (const block of sorted) {
      const blockStart = block.start.getTime();
      const blockEnd = block.end.getTime();
      if (blockEnd <= cursor) continue;
      if (blockStart >= windowEnd) break;
      if (blockStart > cursor) {
        result.push(materialise(window, cursor, Math.min(blockStart, windowEnd)));
      }
      cursor = Math.max(cursor, blockEnd);
      if (cursor >= windowEnd) break;
    }
    if (cursor < windowEnd) result.push(materialise(window, cursor, windowEnd));
  }
  return mergeWorkingIntervals(result);
}

function materialise(window: WorkingInterval, startMs: number, endMs: number): WorkingInterval {
  return {
    start: new Date(startMs),
    end: new Date(endMs),
    date: window.date,
    minutes: (endMs - startMs) / MS_PER_MINUTE,
  };
}

/**
 * Places `minutes` of work at or after `earliest`, spanning free windows.
 *
 * Spanning matters: with a one-hour daily budget, a two-hour task finishes the
 * next morning. Requiring the whole estimate to fit in one window would report
 * "no capacity" for work that plainly fits into the week, which is the sort of
 * pessimism that makes people stop trusting the plan.
 *
 * The result is all-or-nothing. A half-placed task would let its successors
 * compute a start from an end that does not exist.
 */
function take(
  free: readonly WorkingInterval[],
  earliest: Date,
  options: { allowSpan?: boolean } = {},
): (placed: number) => { start: Date; end: Date; date: string; minutes: number } | null {
  const earliestMs = earliest.getTime();
  const allowSpan = options.allowSpan ?? true;
  return (placed: number) => {
    const need = placed;
    let remaining = need * MS_PER_MINUTE;
    let startMs: number | null = null;
    let date = "";
    for (const window of free) {
      const windowStart = Math.max(window.start.getTime(), earliestMs);
      const windowEnd = window.end.getTime();
      if (windowEnd <= windowStart) continue;
      const available = windowEnd - windowStart;
      if (startMs === null) {
        startMs = windowStart;
        date = window.date;
      }
      if (available >= remaining) {
        return {
          start: new Date(startMs),
          end: new Date(windowStart + remaining),
          date,
          minutes: need,
        };
      }
      // A pinned task must fit on the day it was pinned to; rolling it into the
      // next day would silently rewrite a commitment into a hope.
      if (!allowSpan) return null;
      remaining -= available;
    }
    return null;
  };
}

/**
 * Places every task, in dependency order, into its resource's working time.
 *
 * Fixed points are laid down first: a task that already started, or that the
 * plan pins to a day, holds its slot before anything else is considered. That
 * ordering is what makes "A is fixed 09:00–10:00, B depends on A" predictable —
 * A's occupancy exists before B asks for room.
 */
export function forecast(input: ForecastInput): ForecastResult {
  const now = input.now;
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new ForecastError("now 必须是有效的时间点", "now");
  }
  const horizonDays = input.horizonDays ?? 180;
  if (!Number.isInteger(horizonDays) || horizonDays <= 0) {
    throw new ForecastError("horizonDays 必须是正整数", "horizonDays");
  }

  const byId = new Map<string, ForecastTask>();
  for (const task of input.tasks) {
    if (typeof task.workOrderId !== "string" || task.workOrderId.length === 0) {
      throw new ForecastError("任务的 workOrderId 不能为空", "workOrderId");
    }
    if (byId.has(task.workOrderId)) {
      throw new ForecastError(`工单 ${task.workOrderId} 重复出现在 forecast 输入中`, "tasks");
    }
    byId.set(task.workOrderId, task);
  }

  for (const edge of input.edges) {
    if (!byId.has(edge.orderId) || !byId.has(edge.dependsOnId)) {
      throw new ForecastError(
        `依赖边引用了未提供的工单：${edge.orderId} → ${edge.dependsOnId}`,
        "edges",
      );
    }
    if (edge.orderId === edge.dependsOnId) {
      throw new ForecastError(`工单 ${edge.orderId} 不能依赖自己`, "edges");
    }
  }

  const cycle = findCycle(input.edges);
  if (cycle !== null) {
    throw new ForecastError(`依赖图存在环：${cycle.join(" → ")}`, "edges");
  }

  const calendars = new Map<string, WorkingCalendar>();
  for (const slot of input.slots) {
    const key = resourceKey(slot.resource);
    if (calendars.has(key)) {
      throw new ForecastError(`资源 ${key} 提供了多个日历`, "slots");
    }
    calendars.set(key, slot.calendar);
  }

  const predecessors = new Map<string, string[]>();
  for (const task of input.tasks) predecessors.set(task.workOrderId, []);
  for (const edge of input.edges) predecessors.get(edge.orderId)!.push(edge.dependsOnId);
  for (const list of predecessors.values()) list.sort();

  const order = topologicalOrder(input.tasks, predecessors, byId);
  const entries = new Map<string, ForecastEntry>();
  const occupancy = new Map<string, Reservation[]>();

  const horizon = new Date(now.getTime() + horizonDays * 24 * MS_PER_HOUR);

  // Pass one: fixed points. Anything already started, already done, or pinned
  // to a day claims its slot before the scheduler looks for room. Pinned tasks
  // are still subject to their dependencies and to `notBefore`, so they get the
  // predecessor entries the elastic pass uses.
  for (const task of order) {
    const entry = placeFixed(task, predecessors.get(task.workOrderId)!, entries, calendars, occupancy, now, horizon);
    if (entry !== null) entries.set(task.workOrderId, entry);
  }

  // Pass two: everything else, in dependency order.
  for (const task of order) {
    if (entries.has(task.workOrderId)) continue;
    entries.set(
      task.workOrderId,
      placeElastic(task, predecessors.get(task.workOrderId)!, entries, calendars, occupancy, now, horizon),
    );
  }

  const ordered = order.map((task) => entries.get(task.workOrderId)!);
  const placed = ordered.filter((entry) => entry.start !== null);
  const starts = placed.map((entry) => entry.start!).sort();
  // `end` may legitimately be `null` (in progress, or completed without a finish
  // time). `.sort()` coerces `null` to the string "null", which sorts after every
  // ISO timestamp — so `printable end` used to become `null` whenever any such
  // entry existed, wiping the forecast's span.
  const ends = ordered
    .filter((entry) => entry.end !== null)
    .map((entry) => entry.end!)
    .sort();

  let demanded = 0;
  for (const task of input.tasks) {
    const hours = assertFiniteHours(task.estimateHours, `tasks.${task.workOrderId}.estimateHours`) ?? 0;
    demanded += hours;
  }

  return {
    entries: ordered,
    span: {
      start: starts.length === 0 ? null : starts[0]!,
      end: ends.length === 0 ? null : ends[ends.length - 1]!,
    },
    unscheduled: ordered.filter((entry) => entry.start === null).map((entry) => entry.workOrderId),
    hours: {
      demanded,
      placed: ordered.reduce((sum, entry) => sum + entry.placedHours, 0),
    },
  };
}

function resourceKey(resource: ResourceRef): string {
  return `${resource.kind}:${resource.id}`;
}

/**
 * Orders tasks so every task follows its predecessors. Ties fall back to the
 * stable key, which is what makes "B gets 10:00, C gets 11:00" reproducible.
 */
function topologicalOrder(
  tasks: readonly ForecastTask[],
  predecessors: Map<string, string[]>,
  byId: Map<string, ForecastTask>,
): ForecastTask[] {
  const remaining = new Map<string, number>();
  const successors = new Map<string, string[]>();
  for (const task of tasks) {
    const preds = predecessors.get(task.workOrderId)!;
    remaining.set(task.workOrderId, preds.length);
    for (const pred of preds) {
      const list = successors.get(pred) ?? [];
      list.push(task.workOrderId);
      successors.set(pred, list);
    }
  }

  const ready = tasks
    .filter((task) => remaining.get(task.workOrderId) === 0)
    .map((task) => ({ task, key: orderKey(task) }));

  // Fixed tasks first, then the stable key. The readiness rule and the priority
  // rule both hold among equals; only "already decided" outranks "not yet".
  const compare = (a: { task: ForecastTask; key: [number, string, string] }, b: typeof a): number => {
    const fixedA = isFixed(a.task) ? 0 : 1;
    const fixedB = isFixed(b.task) ? 0 : 1;
    if (fixedA !== fixedB) return fixedA - fixedB;
    return compareKeys(a.key, b.key);
  };

  const result: ForecastTask[] = [];
  while (ready.length > 0) {
    ready.sort(compare);
    const next = ready.shift()!.task;
    result.push(next);
    for (const successor of successors.get(next.workOrderId) ?? []) {
      const left = remaining.get(successor)! - 1;
      remaining.set(successor, left);
      if (left === 0) {
        const task = byId.get(successor)!;
        ready.push({ task, key: orderKey(task) });
      }
    }
  }

  if (result.length !== tasks.length) {
    // The cycle check above already ran; reaching here means a bug, not input.
    throw new ForecastError("forecast 拓扑排序未能覆盖全部工单", "edges");
  }
  return result;
}

/** Handles done / in-flight / pinned tasks. Returns null when nothing is fixed. */
function placeFixed(
  task: ForecastTask,
  predecessors: readonly string[],
  entries: Map<string, ForecastEntry>,
  calendars: Map<string, WorkingCalendar>,
  occupancy: Map<string, Reservation[]>,
  now: Date,
  horizon: Date,
): ForecastEntry | null {
  const base = {
    workOrderId: task.workOrderId,
    blockingDependencies: [] as readonly string[],
    conflictWith: null,
    resource: task.resource ?? null,
  };

  if (task.state === TERMINAL) {
    const end = task.actualEnd ?? null;
    const start = task.actualStart ?? null;
    if (end === null) {
      // Done without a completion time: it is finished, so it constrains
      // successors not at all, but inventing a finish time would be a lie.
      return {
        ...base,
        start: start === null ? null : parseInstant(start, "actualStart").toISOString(),
        end: null,
        startLocalDate: null,
        reason: "completed",
        placedHours: 0,
      };
    }
    const endAt = parseInstant(end, "actualEnd");
    const startAt = start === null ? null : parseInstant(start, "actualStart");
    return {
      ...base,
      start: startAt === null ? null : startAt.toISOString(),
      end: endAt.toISOString(),
      startLocalDate: null,
      reason: "completed",
      placedHours: 0,
    };
  }

  if (task.actualStart === null || task.actualStart === undefined) {
    if (task.plannedStart === null || task.plannedStart === undefined) return null;
    // A pinned day is a fixed point only when the task also has a resource and
    // an estimate; otherwise there is nothing to place.
    const hours = assertFiniteHours(task.estimateHours, `tasks.${task.workOrderId}.estimateHours`);
    if (hours === null || hours <= 0 || task.resource == null) return null;
    const calendar = calendars.get(resourceKey(task.resource));
    if (calendar === undefined) return null;

    // A pin is a preference about *when*, not a licence to run ahead of the work
    // it depends on or before its `notBefore`. Both push the earliest acceptable
    // start forward; the pinned day only caps how far the search may look.
    let earliest = startOfLocalDay(calendar, task.plannedStart);
    if (task.notBefore !== null && task.notBefore !== undefined) {
      const notBefore = parseInstant(task.notBefore, "notBefore");
      if (notBefore.getTime() > earliest.getTime()) earliest = notBefore;
    }
    const blocking: string[] = [];
    for (const pred of predecessors) {
      const entry = entries.get(pred);
      if (entry !== undefined && entry.reason === "completed" && entry.end === null) continue;
      if (entry === undefined || entry.end === null) {
        blocking.push(pred);
        continue;
      }
      const end = new Date(entry.end);
      if (end.getTime() > earliest.getTime()) earliest = end;
    }
    if (blocking.length > 0) {
      return {
        ...base,
        start: null,
        end: null,
        startLocalDate: null,
        reason: "dependency_unknown",
        blockingDependencies: blocking.sort(),
        conflictWith: null,
        placedHours: 0,
      };
    }

    // Only that local day: a pinned task cannot borrow tomorrow's hours, so the
    // search window must end where the day ends.
    const nextDay = startOfLocalDay(calendar, addDays(task.plannedStart, 1));
    if (earliest.getTime() >= nextDay.getTime()) {
      // The dependency or `notBefore` already pushed the start past the pinned
      // day. There is no window left to search, and saying `resource_conflict`
      // would send someone to look at capacity for a date problem.
      return {
        ...base,
        start: null,
        end: null,
        startLocalDate: null,
        reason: "no_capacity",
        conflictWith: null,
        placedHours: 0,
      };
    }
    const until = nextDay > horizon ? horizon : nextDay;
    if (earliest.getTime() >= until.getTime()) {
      return {
        ...base,
        start: null,
        end: null,
        startLocalDate: null,
        reason: "no_capacity",
        conflictWith: null,
        placedHours: 0,
      };
    }
    const free = freeWindows(calendar, task.resource, earliest, until, occupancy);
    const taken = take(free, earliest, { allowSpan: false })(hours * 60);
    if (taken === null) {
      return {
        ...base,
        start: null,
        end: null,
        startLocalDate: null,
        reason: "resource_conflict",
        conflictWith: blockerFor(free, occupancy.get(resourceKey(task.resource)) ?? [], earliest),
        placedHours: 0,
      };
    }
    reserve(occupancy, resourceKey(task.resource), taken, task.workOrderId);
    return {
      ...base,
      start: taken.start.toISOString(),
      end: taken.end.toISOString(),
      startLocalDate: taken.date,
      reason: "scheduled",
      placedHours: taken.minutes / 60,
    };
  }

  // Already started: occupies from actualStart, and what remains still needs a
  // slot. The remaining part is elastic, so this returns null and the elastic
  // pass picks it up with `occupancy` already charged.
  const startedAt = parseInstant(task.actualStart, "actualStart");
  const hours = assertFiniteHours(task.estimateHours, `tasks.${task.workOrderId}.estimateHours`);

  // No estimate on a running task: the time already spent is still a known
  // fact, so it is charged; the future is not, so it is left open and the task
  // is reported. Refusing to charge the elapsed part would let a parallel task
  // be booked into hours that were really worked.
  if (hours === null || hours <= 0) {
    if (task.resource != null) {
      const calendar = calendars.get(resourceKey(task.resource));
      if (calendar !== undefined && startedAt.getTime() < now.getTime()) {
        for (const window of workingIntervalsSafe(calendar, task.resource, startedAt, now)) {
          reserve(occupancy, resourceKey(task.resource), window, task.workOrderId);
        }
      }
    }
    return {
      ...base,
      start: startedAt.toISOString(),
      end: null,
      startLocalDate: null,
      reason: "in_progress",
      placedHours: 0,
    };
  }

  if (task.resource != null) {
    const calendar = calendars.get(resourceKey(task.resource));
    if (calendar !== undefined) {
      // The remaining work can only start once, at the later of when it actually
      // started and now. Anchoring the search horizon at `startedAt` made a task
      // that began three weeks ago with two hours left look for room entirely in
      // the past, so it could never be forecast at all.
      const anchor = startedAt.getTime() < now.getTime() ? now : startedAt;
      const until = horizonOf(anchor, hours);
      // Hours already spent are real work: charge them, or a parallel task gets
      // booked into time that was actually worked.
      if (startedAt.getTime() < now.getTime()) {
        for (const window of workingIntervalsSafe(calendar, task.resource, startedAt, now)) {
          reserve(occupancy, resourceKey(task.resource), window, task.workOrderId);
        }
      }
      const free = freeWindows(
        calendar,
        task.resource,
        anchor,
        until > horizon ? horizon : until,
        occupancy,
      );
      // `estimateHours` on a started task is the work that is *left*, so the
      // placement starts now rather than at the original start.
      const taken = take(free, anchor, { allowSpan: true })(hours * 60);
      if (taken !== null) {
        reserve(occupancy, resourceKey(task.resource), taken, task.workOrderId);
        return {
          ...base,
          start: startedAt.toISOString(),
          end: taken.end.toISOString(),
          startLocalDate: taken.date,
          reason: "in_progress",
          placedHours: taken.minutes / 60,
        };
      }
    }
  }
  return {
    ...base,
    start: startedAt.toISOString(),
    end: null,
    startLocalDate: null,
    reason: "in_progress",
    placedHours: 0,
  };
}

function placeElastic(
  task: ForecastTask,
  predecessors: readonly string[],
  entries: Map<string, ForecastEntry>,
  calendars: Map<string, WorkingCalendar>,
  occupancy: Map<string, Reservation[]>,
  now: Date,
  horizon: Date,
): ForecastEntry {
  const base = {
    workOrderId: task.workOrderId,
    resource: task.resource ?? null,
  };

  const hours = assertFiniteHours(task.estimateHours, `tasks.${task.workOrderId}.estimateHours`);
  if (hours === null || hours <= 0) {
    return {
      ...base,
      start: null,
      end: null,
      startLocalDate: null,
      reason: "missing_estimate",
      blockingDependencies: [],
      conflictWith: null,
      placedHours: 0,
    };
  }
  if (task.resource == null) {
    return {
      ...base,
      start: null,
      end: null,
      startLocalDate: null,
      reason: "missing_resource",
      blockingDependencies: [],
      conflictWith: null,
      placedHours: 0,
    };
  }
  const calendar = calendars.get(resourceKey(task.resource));
  if (calendar === undefined) {
    return {
      ...base,
      start: null,
      end: null,
      startLocalDate: null,
      reason: "no_calendar",
      blockingDependencies: [],
      conflictWith: null,
      placedHours: 0,
    };
  }

  // A predecessor that never got an end makes this task's start unknowable. It
  // is not "blocked": blocked means the calendar said no, and confusing the two
  // sends people to look at capacity when the real gap is a missing estimate
  // three links up the chain.
  const unknown: string[] = [];
  let earliest = now;
  for (const pred of predecessors) {
    const entry = entries.get(pred);
    // `completed` with no `actualEnd` is finished without a recorded finish time:
    // it constrains nobody, and inventing an end would be a lie. Only a genuinely
    // unknowable predecessor (no entry, or one that has not been placed) blocks.
    if (entry !== undefined && entry.reason === "completed" && entry.end === null) continue;
    if (entry === undefined || entry.end === null) {
      unknown.push(pred);
      continue;
    }
    const end = new Date(entry.end);
    if (end.getTime() > earliest.getTime()) earliest = end;
  }
  if (unknown.length > 0) {
    return {
      ...base,
      start: null,
      end: null,
      startLocalDate: null,
      reason: "dependency_unknown",
      blockingDependencies: unknown.sort(),
      conflictWith: null,
      placedHours: 0,
    };
  }

  if (task.notBefore !== null && task.notBefore !== undefined) {
    const notBefore = parseInstant(task.notBefore, "notBefore");
    if (notBefore.getTime() > earliest.getTime()) earliest = notBefore;
  }

  const free = freeWindows(calendar, task.resource, earliest, horizon, occupancy);
  const taken = take(free, earliest, { allowSpan: true })(hours * 60);
  if (taken === null) {
    return {
      ...base,
      start: null,
      end: null,
      startLocalDate: null,
      reason: "no_capacity",
      blockingDependencies: [],
      conflictWith: blockerFor(free, occupancy.get(resourceKey(task.resource)) ?? [], earliest),
      placedHours: 0,
    };
  }

  reserve(occupancy, resourceKey(task.resource), taken, task.workOrderId);
  return {
    ...base,
    start: taken.start.toISOString(),
    end: taken.end.toISOString(),
    startLocalDate: taken.date,
    reason: "scheduled",
    blockingDependencies: [],
    conflictWith: null,
    placedHours: taken.minutes / 60,
  };
}

/**
 * Start of a pinned local day, as an instant.
 *
 * Not UTC midnight: a pinned `2026-03-08` on a New York calendar starts at
 * 05:00Z, and using UTC midnight would make the scheduler look at the previous
 * afternoon's windows first.
 */
function startOfLocalDay(calendar: WorkingCalendar, date: string): Date {
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) {
    throw new ForecastError(`plannedStart 必须是 YYYY-MM-DD，收到 ${date}`, "plannedStart");
  }
  const parts = date.split("-").map((part) => Number(part));
  const [year, month, day] = [parts[0] ?? NaN, parts[1] ?? NaN, parts[2] ?? NaN];
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw new ForecastError(`plannedStart 不是真实存在的日期：${date}`, "plannedStart");
  }
  return wallTimeToUtc(date, 0, calendar.timeZone).instant;
}

function horizonOf(from: Date, hours: number): Date {
  // Enough days to fit the work even at a single hour a day, with slack for
  // holidays; the caller's horizon still wins when it is earlier.
  return new Date(from.getTime() + Math.max(7, Math.ceil(hours) * 2 + 7) * 24 * MS_PER_HOUR);
}

function workingIntervalsSafe(
  calendar: WorkingCalendar,
  resource: ResourceRef,
  from: Date,
  to: Date,
): WorkingInterval[] {
  try {
    return workingIntervals(calendar, resource, from, to);
  } catch (error) {
    if (error instanceof CalendarError) {
      throw new ForecastError(`日历无效：${error.message}`, error.field);
    }
    throw error;
  }
}

function freeWindows(
  calendar: WorkingCalendar,
  resource: ResourceRef,
  from: Date,
  to: Date,
  occupancy: Map<string, Reservation[]>,
): WorkingInterval[] {
  const windows = workingIntervalsSafe(calendar, resource, from, to);
  return subtractOccupancy(windows, occupancy.get(resourceKey(resource)) ?? []);
}

function reserve(
  occupancy: Map<string, Reservation[]>,
  key: string,
  window: WorkingInterval,
  workOrderId: string,
): void {
  const list = occupancy.get(key) ?? [];
  list.push({ start: window.start, end: window.end, workOrderId });
  list.sort((a, b) => a.start.getTime() - b.start.getTime());
  occupancy.set(key, list);
}

/**
 * Names the task that is occupying the resource when this one wanted it.
 *
 * A forecast that says "no capacity" without saying who has it sends the reader
 * to look at the calendar; naming the holder sends them to the right work order.
 */
function blockerFor(
  free: readonly WorkingInterval[],
  busy: readonly Reservation[],
  earliest: Date,
): string | null {
  // The question is "who is in the way", not "is the day empty". A day with two
  // free hours left cannot host a four-hour task, and the old `freeMinutes > 0`
  // short-circuit reported no conflict at all in exactly that case — the one a
  // reader needs the owner's name for. Callers only reach here after `take`
  // failed, so the earliest acceptable instant is the right place to look.
  void free;
  const overlapping = busy
    .filter((block) => block.end.getTime() > earliest.getTime())
    .sort((a, b) => a.start.getTime() - b.start.getTime());
  // No overlap means the calendar simply has too few hours left that day; there
  // is no single work order to blame.
  return overlapping.length === 0 ? null : overlapping[0]!.workOrderId;
}

/** Local date helpers surfaced for callers that build labels from the result. */
export function localDateOfInstant(instant: string, timeZone: string): string {
  return localDateOf(parseInstant(instant, "instant"), timeZone);
}

export function dayAfter(date: string): string {
  return addDays(date, 1);
}
