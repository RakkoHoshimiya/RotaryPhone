/**
 * Working calendar arithmetic: a weekly rule plus dated exceptions, folded into
 * half-open UTC intervals.
 *
 * The one rule this module exists to enforce: **a wall-clock time is not an
 * instant.** `09:00` in `America/New_York` is 14:00Z in winter and 13:00Z in
 * summer, and on two days a year it is either missing or duplicated. Every
 * conversion below therefore goes through `wallTimeToUtc`, which reports which
 * of those three cases it hit instead of pretending they are the same.
 *
 * Disambiguation policy (matches the "compatible" behaviour of Temporal and of
 * ICU), applied uniformly so that a holiday, a midnight-crossing window and a
 * DST day are all read by the same rules:
 *
 *   * `unique`   — the ordinary case.
 *   * `repeated` — the wall time occurs twice (fall back); take the **earlier**
 *                  instant. A window that spans the repeated hour therefore
 *                  covers it twice (`01:00–02:00` is two real hours), which is
 *                  what an operator writing "one o'clock to two" on that day
 *                  means: the clock really does strike one twice.
 *   * `skipped`  — the wall time never occurs (spring forward); take the instant
 *                  **after** the gap, i.e. the window is shortened rather than
 *                  silently dropped.
 */

export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export const WEEKDAYS: readonly Weekday[] = [0, 1, 2, 3, 4, 5, 6];

/**
 * `"HH:MM"` in local wall time.
 *
 * A window whose `end` is not later than its `start` **wraps past midnight**:
 * `22:00–02:00` is a night shift, and `22:00–00:00` is two hours ending at
 * midnight. `24:00` is accepted as an end marker for the same thing written
 * explicitly. `end === start` (after accounting for `00:00`) is rejected — a
 * zero-length window is always a typo, never an intent.
 */
export interface ClockInterval {
  readonly start: string;
  readonly end: string;
}

export interface WeekRule {
  readonly weekday: Weekday;
  readonly intervals: readonly ClockInterval[];
}

export type ExceptionKind = "holiday" | "open";

export interface CalendarException {
  /** Local calendar date, `YYYY-MM-DD`. */
  readonly date: string;
  readonly kind: ExceptionKind;
  /** Empty for a holiday; the replacement windows for a special opening. */
  readonly intervals: readonly ClockInterval[];
  readonly note?: string | null;
}

export type ResourceKind = "human" | "harness";

export interface ResourceRef {
  readonly kind: ResourceKind;
  readonly id: string;
}

export interface WorkingCalendar {
  readonly id: string;
  readonly name: string;
  /** IANA zone name. Never an offset: an offset rots at the next DST change. */
  readonly timeZone: string;
  readonly workWeek: readonly WeekRule[];
  readonly exceptions?: readonly CalendarException[];
  /** Daily hour budget per resource kind; missing means the default. */
  readonly capacities?: Partial<Record<ResourceKind, number>>;
  readonly version?: number;
}

export interface WorkingInterval {
  readonly start: Date;
  readonly end: Date;
  /** Local date the interval was expanded from (the earlier one after merging). */
  readonly date: string;
  readonly minutes: number;
}

export type WallClockResolution = "unique" | "repeated" | "skipped";

export interface WallClockResult {
  readonly instant: Date;
  readonly resolution: WallClockResolution;
}

export class CalendarError extends Error {
  readonly field: string;

  constructor(message: string, field: string) {
    super(message);
    this.name = "CalendarError";
    this.field = field;
  }
}

/**
 * Daily budgets used when a calendar does not override them.
 *
 * Both default to a full day, i.e. **no cap**: `workingIntervals` answers "when
 * is this resource available", and the windows the operator wrote down already
 * answer that. Defaulting a person to 8 hours would silently clip a legitimately
 * longer shift, and the caller would have no way to tell "the calendar says nine
 * hours" from "the default ate one". A budget is a deliberate policy, so it has
 * to be written down.
 */
export const DEFAULT_CAPACITY_HOURS: Readonly<Record<ResourceKind, number>> = {
  human: 24,
  harness: 24,
};

const MINUTES_PER_DAY = 24 * 60;
const MS_PER_MINUTE = 60_000;
const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const CLOCK_PATTERN = /^(\d{2}):(\d{2})$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/* -------------------------------------------------------------------------- */
/* calendar dates                                                             */
/* -------------------------------------------------------------------------- */

export interface LocalDateParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

export function parseLocalDate(text: string, field = "date"): LocalDateParts {
  const match = typeof text === "string" ? DATE_PATTERN.exec(text) : null;
  if (!match) throw new CalendarError(`${field} 必须是 YYYY-MM-DD 形式的日期`, field);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  // Round-trip through UTC catches `2026-02-30`, which `Date` would otherwise
  // roll forward to March 2nd without a word.
  const stamp = Date.UTC(year, month - 1, day);
  const probe = new Date(stamp);
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    throw new CalendarError(`${field} 不是真实存在的日期：${text}`, field);
  }
  return { year, month, day };
}

export function formatLocalDate(parts: LocalDateParts): string {
  const y = String(parts.year).padStart(4, "0");
  const m = String(parts.month).padStart(2, "0");
  const d = String(parts.day).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Shifts a calendar date by whole days. Calendar arithmetic, not instant arithmetic. */
export function addDays(text: string, days: number): string {
  const parts = parseLocalDate(text);
  const stamp = Date.UTC(parts.year, parts.month - 1, parts.day) + days * 86_400_000;
  const moved = new Date(stamp);
  return formatLocalDate({
    year: moved.getUTCFullYear(),
    month: moved.getUTCMonth() + 1,
    day: moved.getUTCDate(),
  });
}

export function weekdayOf(text: string): Weekday {
  const parts = parseLocalDate(text);
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay() as Weekday;
}

/** Whole days between two calendar dates (`to - from`). */
export function daysBetween(from: string, to: string): number {
  const a = parseLocalDate(from);
  const b = parseLocalDate(to);
  return Math.round(
    (Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / 86_400_000,
  );
}

/* -------------------------------------------------------------------------- */
/* wall clock <-> instant                                                     */
/* -------------------------------------------------------------------------- */

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timeZone);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  formatterCache.set(timeZone, formatter);
  return formatter;
}

interface ZonedParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

function zonedParts(instant: number, timeZone: string): ZonedParts {
  const parts = formatterFor(timeZone).formatToParts(new Date(instant));
  const pick = (type: string): number => {
    const found = parts.find((part) => part.type === type);
    return found ? Number(found.value) : 0;
  };
  return {
    year: pick("year"),
    month: pick("month"),
    day: pick("day"),
    // `hourCycle: "h23"` still renders midnight as 24 in some engines.
    hour: pick("hour") % 24,
    minute: pick("minute"),
    second: pick("second"),
  };
}

/** Validates an IANA zone name. Throws `RangeError`-derived `CalendarError`. */
export function assertTimeZone(timeZone: string, field = "timeZone"): string {
  if (typeof timeZone !== "string" || timeZone.trim() === "") {
    throw new CalendarError(`${field} 不能为空`, field);
  }
  try {
    formatterFor(timeZone);
  } catch {
    throw new CalendarError(`${field} 不是有效的 IANA 时区：${timeZone}`, field);
  }
  return timeZone;
}

/** Offset of `timeZone` from UTC at `instant`, in milliseconds (east positive). */
export function zoneOffsetMs(instant: Date, timeZone: string): number {
  const parts = zonedParts(instant.getTime(), assertTimeZone(timeZone));
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  // `getMilliseconds()` is not in the parts list, so trim the probe to whole
  // seconds before subtracting; offsets are always whole minutes anyway.
  const trimmed = Math.floor(instant.getTime() / 1000) * 1000;
  return asUtc - trimmed;
}

export function localDateOf(instant: Date, timeZone: string): string {
  const parts = zonedParts(instant.getTime(), assertTimeZone(timeZone));
  return formatLocalDate(parts);
}

/** Local wall-clock rendering, useful in error messages and fixtures. */
export function localClockOf(instant: Date, timeZone: string): string {
  const parts = zonedParts(instant.getTime(), assertTimeZone(timeZone));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${formatLocalDate(parts)}T${pad(parts.hour)}:${pad(parts.minute)}:${pad(parts.second)}`;
}

/**
 * Resolves a local date + minutes-past-midnight in `timeZone` to an instant.
 *
 * The offsets in force a few hours either side of the wall time are collected as
 * candidates, and each candidate is accepted only if evaluating the zone at the
 * resulting instant gives that same offset back. That self-check is what makes
 * the three cases distinguishable — checking a single candidate reports the
 * fall-back hour as `unique`, because the earlier of its two instants is always
 * self-consistent.
 */
export function wallTimeToUtc(date: string, minutes: number, timeZone: string): WallClockResult {
  const parts = parseLocalDate(date);
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > MINUTES_PER_DAY) {
    throw new CalendarError(`分钟数必须在 0..1440 之间，收到 ${minutes}`, "minutes");
  }
  const zone = assertTimeZone(timeZone);
  const wall = Date.UTC(parts.year, parts.month - 1, parts.day) + minutes * MS_PER_MINUTE;

  // Probe well outside any transition in progress so the two candidates bracket
  // it rather than landing on the same side. The window has to cover the whole
  // range of IANA offsets (UTC-12..UTC+14), not just the ±6h a European or
  // American transition needs: for `Pacific/Auckland` the real switch is 12–13
  // hours away from the naive wall instant, and a ±6h window sampled only one
  // side of it, so a fall-back hour there was reported as `unique`.
  const estimatedOffset = zoneOffsetMs(new Date(wall), zone);
  const approx = wall - estimatedOffset;
  const offsets = new Set<number>([
    zoneOffsetMs(new Date(approx - 24 * 3_600_000), zone),
    zoneOffsetMs(new Date(approx - 6 * 3_600_000), zone),
    zoneOffsetMs(new Date(approx), zone),
    zoneOffsetMs(new Date(approx + 6 * 3_600_000), zone),
    zoneOffsetMs(new Date(approx + 24 * 3_600_000), zone),
  ]);

  const candidates: number[] = [];
  for (const offset of offsets) {
    const instant = wall - offset;
    if (zoneOffsetMs(new Date(instant), zone) === offset) candidates.push(instant);
  }

  if (candidates.length === 1) {
    return { instant: new Date(candidates[0]!), resolution: "unique" };
  }
  if (candidates.length > 1) {
    // The wall time happens twice (fall back). Take the earlier instant so a
    // window never silently gains an hour.
    return { instant: new Date(Math.min(...candidates)), resolution: "repeated" };
  }

  // Nothing resolved it: the wall time falls inside a spring-forward gap. Shift it
  // forward past the gap so a window straddling the transition is shortened
  // instead of vanishing.
  //
  // The offset *before* the jump is the one that must be subtracted. `before` is
  // the smaller of the two offsets, so `wall - before` lands after the gap (02:30
  // on a 02:00→03:00 jump becomes 03:30, i.e. 07:30Z in New York). Subtracting
  // the post-jump offset instead moved the instant an hour *backwards*, to 01:30
  // local — and a window spanning the gap then ended before it started, so it was
  // dropped entirely.
  const before = zoneOffsetMs(new Date(approx - 24 * 3_600_000), zone);
  return { instant: new Date(wall - before), resolution: "skipped" };
}

/* -------------------------------------------------------------------------- */
/* clock intervals                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Numeric span of a window, in minutes since the anchor date's local midnight.
 * `end` may exceed 1440 when the window wraps past midnight.
 */
export function parseClockInterval(
  interval: ClockInterval,
  field: string,
): { start: number; end: number } {
  const start = parseClockMinutes(interval.start, `${field}.start`);
  // `24:00` is a legal *end* ("closes at midnight") but never a start: a window
  // beginning at `24:00` has no hour left in the day to belong to, and letting it
  // through produced merged spans past 1440 that the formatter truncated.
  if (start === MINUTES_PER_DAY) {
    throw new CalendarError(`${field}.start 不能是 24:00`, `${field}.start`);
  }
  const rawEnd = parseClockMinutes(interval.end, `${field}.end`);
  // Equal endpoints are the one spelling that cannot mean "wrapped": a 24-hour
  // window is written `00:00–24:00`, so `22:00–22:00` is a typo, not a shift.
  if (rawEnd === start) {
    throw new CalendarError(`${field} 是零长度时段（${interval.start}–${interval.end}）`, field);
  }
  // `00:00` as an end means midnight at the *close* of the day, not the same
  // instant as a `00:00` start.
  const end = rawEnd < start ? rawEnd + MINUTES_PER_DAY : rawEnd;
  return { start, end };
}

export function parseClockMinutes(text: string, field = "time"): number {
  const match = typeof text === "string" ? CLOCK_PATTERN.exec(text) : null;
  if (!match) throw new CalendarError(`${field} 必须是 HH:MM 形式的时间`, field);
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (minutes > 59) throw new CalendarError(`${field} 的分钟必须在 00..59 之间`, field);
  if (hours > 24 || (hours === 24 && minutes !== 0)) {
    throw new CalendarError(`${field} 只能是 00:00..24:00`, field);
  }
  return hours * 60 + minutes;
}

export function formatClockMinutes(minutes: number): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

/** Sorts and coalesces clock intervals, rejecting overlaps and bad shapes. */
export function mergeClockIntervals(
  intervals: readonly ClockInterval[],
  field: string,
): ClockInterval[] {
  const parsed = intervals.map((interval, index) => ({
    ...parseClockInterval(interval, `${field}[${index}]`),
  }));
  parsed.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: { start: number; end: number }[] = [];
  for (const interval of parsed) {
    const last = merged[merged.length - 1];
    if (last && interval.start < last.end) {
      throw new CalendarError(
        `${field} 的时段互相重叠：${formatClockMinutes(interval.start)} 落在 ${formatClockMinutes(last.start)}–${formatClockMinutes(last.end)} 内`,
        field,
      );
    }
    if (last && interval.start === last.end) {
      // A day's windows total at most 24 hours. Two adjacent pieces that would
      // span more than that (e.g. `00:00–12:00` next to `12:00–02:00`) cannot be
      // one window: reporting it modulo the day would silently shrink it to the
      // last couple of hours, and a full 24-hour sum would come back as
      // `start === end`, which `parseClockInterval` rejects as zero length.
      const mergedEnd = interval.end;
      if (mergedEnd - last.start >= MINUTES_PER_DAY) {
        throw new CalendarError(
          `${field} 的相邻时段 ${formatClockMinutes(last.start)}–${formatClockMinutes(mergedEnd)} 合计达到或超过 24 小时`,
          field,
        );
      }
      merged[merged.length - 1] = { start: last.start, end: mergedEnd };
      continue;
    }
    merged.push({ start: interval.start, end: interval.end });
  }
  return merged.map((interval) => ({
    start: formatClockMinutes(interval.start),
    // A wrapped end is reported modulo the day so the value round-trips through
    // `parseClockInterval` and matches how the operator typed it. A window that
    // closes exactly at midnight reports `24:00` rather than `00:00`, because
    // `00:00` as an end would be re-read as a wrapped 24-hour window.
    end: formatClockMinutes(
      interval.end % MINUTES_PER_DAY === 0 ? MINUTES_PER_DAY : interval.end % MINUTES_PER_DAY,
    ),
  }));
}

/* -------------------------------------------------------------------------- */
/* calendar model                                                             */
/* -------------------------------------------------------------------------- */

export function assertCalendar(calendar: WorkingCalendar): WorkingCalendar {
  if (!calendar || typeof calendar !== "object") {
    throw new CalendarError("日历对象不能为空", "calendar");
  }
  if (!NAME_PATTERN.test(calendar.name ?? "")) {
    throw new CalendarError(
      "日历名称必须是小写字母开头的名字（字母、数字、点、下划线、连字符，不超过 63 个字符）",
      "name",
    );
  }
  assertTimeZone(calendar.timeZone);
  if (!Array.isArray(calendar.workWeek)) {
    throw new CalendarError("workWeek 必须是数组", "workWeek");
  }
  const seen = new Set<number>();
  calendar.workWeek.forEach((rule, index) => {
    if (!WEEKDAYS.includes(rule.weekday)) {
      throw new CalendarError(`workWeek[${index}].weekday 必须是 0..6`, "workWeek");
    }
    if (seen.has(rule.weekday)) {
      throw new CalendarError(
        `workWeek 里星期 ${rule.weekday} 出现了多次；请把时段合并到一条规则里`,
        "workWeek",
      );
    }
    seen.add(rule.weekday);
    if (!Array.isArray(rule.intervals) || rule.intervals.length === 0) {
      throw new CalendarError(
        `workWeek[${index}] 至少要有一个时段；休息日请整条省略`,
        "workWeek",
      );
    }
    mergeClockIntervals(rule.intervals, `workWeek[${index}].intervals`);
  });

  const dates = new Set<string>();
  for (const [index, exception] of (calendar.exceptions ?? []).entries()) {
    const field = `exceptions[${index}]`;
    parseLocalDate(exception.date, `${field}.date`);
    if (dates.has(exception.date)) {
      throw new CalendarError(`${field}.date 与前面的例外重复：${exception.date}`, "exceptions");
    }
    dates.add(exception.date);
    if (exception.kind !== "holiday" && exception.kind !== "open") {
      throw new CalendarError(`${field}.kind 只能是 holiday 或 open`, "exceptions");
    }
    if (exception.kind === "holiday" && exception.intervals.length > 0) {
      throw new CalendarError(`${field} 是假日，不应该带时段`, "exceptions");
    }
    if (exception.kind === "open") {
      if (exception.intervals.length === 0) {
        throw new CalendarError(`${field} 是特殊开窗，必须给出时段`, "exceptions");
      }
      mergeClockIntervals(exception.intervals, `${field}.intervals`);
    }
  }

  for (const kind of Object.keys(calendar.capacities ?? {}) as ResourceKind[]) {
    const hours = calendar.capacities?.[kind];
    if (hours === undefined) continue;
    if (kind !== "human" && kind !== "harness") {
      throw new CalendarError(`capacities 的键只能是 human 或 harness，收到 ${kind}`, "capacities");
    }
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24) {
      throw new CalendarError(`capacities.${kind} 必须大于 0 且不超过 24`, "capacities");
    }
  }
  return calendar;
}

/** Weekday → merged windows. Days with no rule are resting days. */
export function expandWorkWeek(calendar: WorkingCalendar): Map<Weekday, ClockInterval[]> {
  assertCalendar(calendar);
  const week = new Map<Weekday, ClockInterval[]>();
  for (const rule of calendar.workWeek) {
    week.set(rule.weekday, mergeClockIntervals(rule.intervals, `workWeek[${rule.weekday}]`));
  }
  return week;
}

/**
 * Windows actually in effect on a local date: an exception replaces the weekly
 * rule wholesale (a `holiday` with none, an `open` with its own list). A partial
 * merge with the weekly rule would make "closed for the afternoon" impossible to
 * express.
 */
export function dayIntervals(calendar: WorkingCalendar, date: string): readonly ClockInterval[] {
  return dayIntervalsWith(calendar, date, null);
}

/**
 * `dayIntervals` 的实现，可以接收一份**已经展开好的**周表。
 *
 * `expandWorkWeek` 每次都会 `assertCalendar` 并重新合并整周规则。逐天扫描
 * 180 天时那就是 180 次完整校验与合并 —— 而日历在扫描期间不会变。传 `null`
 * 表示「自己展开」，公开入口的行为因此保持不变。
 */
function dayIntervalsWith(
  calendar: WorkingCalendar,
  date: string,
  preExpanded: Map<Weekday, ClockInterval[]> | null,
): readonly ClockInterval[] {
  const exception = (calendar.exceptions ?? []).find((entry) => entry.date === date);
  if (exception) {
    return exception.kind === "holiday"
      ? []
      : mergeClockIntervals(exception.intervals, `exceptions.${date}`);
  }
  const week = preExpanded ?? expandWorkWeek(calendar);
  return week.get(weekdayOf(date)) ?? [];
}

export function capacityHours(calendar: WorkingCalendar, resource: ResourceRef): number {
  if (resource.kind !== "human" && resource.kind !== "harness") {
    throw new CalendarError(`资源类型只能是 human 或 harness，收到 ${resource.kind}`, "kind");
  }
  return calendar.capacities?.[resource.kind] ?? DEFAULT_CAPACITY_HOURS[resource.kind];
}

/**
 * Half-open UTC working intervals for `[from, to)`, after holidays, special
 * openings and the resource's daily budget.
 *
 * Capacity is a **cap on returned availability**, reset per local date. It is
 * not a reservation: this module knows nothing about what is already scheduled,
 * so "already elapsed windows count against the budget" would be a guess. When a
 * day's budget runs out the remaining windows of that day are dropped; the
 * windows are walked earliest-first so the surviving part is the morning, which
 * is what a person would pick anyway.
 *
 * No availability yields `[]` — never a zero-length interval.
 */
export function workingIntervals(
  calendar: WorkingCalendar,
  resource: ResourceRef,
  from: Date,
  to: Date,
): WorkingInterval[] {
  assertCalendar(calendar);
  if (!(from instanceof Date) || Number.isNaN(from.getTime())) {
    throw new CalendarError("from 必须是有效的时间点", "from");
  }
  if (!(to instanceof Date) || Number.isNaN(to.getTime())) {
    throw new CalendarError("to 必须是有效的时间点", "to");
  }
  const fromMs = from.getTime();
  const toMs = to.getTime();
  if (fromMs >= toMs) return [];

  const zone = calendar.timeZone;
  const budgetMinutes = capacityHours(calendar, resource) * 60;
  const collected: WorkingInterval[] = [];

  // Buffer a day on each side: a local date can reach across the UTC boundaries
  // of `[from, to)` in either direction.
  const firstDate = addDays(localDateOf(from, zone), -1);
  const lastDate = addDays(localDateOf(to, zone), 1);

  // 周表展开一次，循环里复用：日历在本次扫描期间不会变。
  const week = expandWorkWeek(calendar);

  for (let date = firstDate; daysBetween(date, lastDate) >= 0; date = addDays(date, 1)) {
    const windows = dayIntervalsWith(calendar, date, week);
    if (windows.length === 0) continue;
    let consumed = 0;
    for (const window of windows) {
      if (consumed >= budgetMinutes) break;
      const { start: startMinutes, end: endMinutes } = parseClockInterval(window, `windows.${date}`);
      // A window may wrap past local midnight; its end then belongs to a later
      // calendar date, but the whole window is still charged to the anchor date's
      // budget because that is the shift being planned.
      const endDayShift = Math.floor(endMinutes / MINUTES_PER_DAY);
      const endDate = addDays(date, endDayShift);
      const endOfDay = endMinutes - endDayShift * MINUTES_PER_DAY;
      const startMs = Math.max(wallTimeToUtc(date, startMinutes, zone).instant.getTime(), fromMs);
      const endMs = Math.min(
        wallTimeToUtc(endDate, endOfDay, zone).instant.getTime(),
        toMs,
      );
      if (endMs <= startMs) continue;
      const remaining = budgetMinutes - consumed;
      const available = (endMs - startMs) / MS_PER_MINUTE;
      const taken = Math.min(available, remaining);
      const clippedEnd = startMs + taken * MS_PER_MINUTE;
      consumed += taken;
      collected.push({
        start: new Date(startMs),
        end: new Date(clippedEnd),
        date,
        minutes: taken,
      });
    }
  }

  return mergeWorkingIntervals(collected);
}

/** Sorts half-open intervals and coalesces the ones that overlap or touch. */
export function mergeWorkingIntervals(intervals: readonly WorkingInterval[]): WorkingInterval[] {
  const sorted = [...intervals].sort((a, b) => a.start.getTime() - b.start.getTime());
  const merged: WorkingInterval[] = [];
  for (const interval of sorted) {
    if (interval.end.getTime() <= interval.start.getTime()) continue;
    const last = merged[merged.length - 1];
    if (last && interval.start.getTime() <= last.end.getTime()) {
      if (interval.end.getTime() > last.end.getTime()) {
        const minutes = (interval.end.getTime() - last.start.getTime()) / MS_PER_MINUTE;
        merged[merged.length - 1] = { start: last.start, end: interval.end, date: last.date, minutes };
      }
      continue;
    }
    merged.push(interval);
  }
  return merged;
}

export function totalMinutes(intervals: readonly WorkingInterval[]): number {
  return intervals.reduce((sum, interval) => sum + interval.minutes, 0);
}

/** Convenience for callers that only need "is this instant inside working time". */
export function isWorkingInstant(
  calendar: WorkingCalendar,
  resource: ResourceRef,
  instant: Date,
): boolean {
  const probe = new Date(instant.getTime());
  const from = new Date(probe.getTime() - 26 * 3_600_000);
  const to = new Date(probe.getTime() + 26 * 3_600_000);
  return workingIntervals(calendar, resource, from, to).some(
    (interval) => interval.start.getTime() <= probe.getTime() && probe.getTime() < interval.end.getTime(),
  );
}
