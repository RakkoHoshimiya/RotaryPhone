import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import {
  CalendarError,
  addDays,
  capacityHours,
  dayIntervals,
  daysBetween,
  localClockOf,
  mergeClockIntervals,
  mergeWorkingIntervals,
  parseClockInterval,
  parseLocalDate,
  totalMinutes,
  wallTimeToUtc,
  weekdayOf,
  workingIntervals,
  type ClockInterval,
  type ResourceRef,
  type Weekday,
  type WorkingCalendar,
} from "@rotaryphone/domain";
import { migrate } from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";

const CALENDAR_SQL = readFileSync(
  new URL("../../infra/migrations/040-schedule-calendars.sql", import.meta.url),
  "utf8",
);
const PROJECTS_SQL = readFileSync(
  new URL("../../infra/migrations/010-projects.sql", import.meta.url),
  "utf8",
);
const EVENTS_SQL = readFileSync(
  new URL("../../infra/migrations/012-project-events.sql", import.meta.url),
  "utf8",
);

const human: ResourceRef = { kind: "human", id: "member-1" };

function calendar(overrides: Partial<WorkingCalendar> = {}): WorkingCalendar {
  return {
    id: "cal-1",
    name: "default",
    timeZone: "Asia/Shanghai",
    workWeek: [{ weekday: 1, intervals: [{ start: "09:00", end: "18:00" }] }],
    exceptions: [],
    ...overrides,
  };
}

function week(intervals: ClockInterval[], weekday: Weekday = 1) {
  return [{ weekday, intervals }];
}

function at(text: string): Date {
  return new Date(text);
}

function isoRange(intervals: readonly { start: Date; end: Date }[]) {
  return intervals.map((interval) => [interval.start.toISOString(), interval.end.toISOString()]);
}

describe("RP-P01 项目工作日历与资源可用时段", () => {
  describe("calendar dates are pure calendar arithmetic", () => {
    it("rejects a date that does not exist instead of rolling it forward", () => {
      expect(() => parseLocalDate("2026-02-30")).toThrow(CalendarError);
      expect(() => parseLocalDate("2026-13-01")).toThrow(/真实存在/);
      expect(() => parseLocalDate("2026-3-9")).toThrow(/YYYY-MM-DD/);
    });

    it("shifts across month and year boundaries without touching instants", () => {
      expect(addDays("2026-02-28", 1)).toBe("2026-03-01");
      expect(addDays("2024-02-28", 1)).toBe("2024-02-29");
      expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
      expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    });

    it("counts whole days between two calendar dates", () => {
      expect(daysBetween("2026-03-08", "2026-03-10")).toBe(2);
      expect(daysBetween("2026-03-10", "2026-03-08")).toBe(-2);
      // A DST day is still one calendar day; that is the whole point of keeping
      // calendar arithmetic separate from instant arithmetic.
      expect(daysBetween("2026-03-07", "2026-03-09")).toBe(2);
      expect(daysBetween("2026-11-01", "2026-11-02")).toBe(1);
    });

    it("resolves the weekday from the date text, not from the machine's zone", () => {
      expect(weekdayOf("2026-03-09")).toBe(1);
      expect(weekdayOf("2026-03-08")).toBe(0);
      expect(weekdayOf("2026-11-01")).toBe(0);
    });
  });

  describe("wall clock to instant", () => {
    it("maps a plain wall time through the zone offset in force that day", () => {
      const winter = wallTimeToUtc("2026-01-12", 9 * 60, "America/New_York");
      const summer = wallTimeToUtc("2026-07-13", 9 * 60, "America/New_York");
      expect(winter.resolution).toBe("unique");
      expect(summer.resolution).toBe("unique");
      expect(winter.instant.toISOString()).toBe("2026-01-12T14:00:00.000Z");
      expect(summer.instant.toISOString()).toBe("2026-07-13T13:00:00.000Z");
    });

    it("takes the earlier instant for a wall time that happens twice", () => {
      const first = wallTimeToUtc("2026-11-01", 90, "America/New_York");
      expect(first.resolution).toBe("repeated");
      // 01:30 EDT, not 01:30 EST an hour later.
      expect(first.instant.toISOString()).toBe("2026-11-01T05:30:00.000Z");
    });

    it("takes the post-jump instant for a wall time that never happens", () => {
      const missing = wallTimeToUtc("2026-03-08", 150, "America/New_York");
      expect(missing.resolution).toBe("skipped");
      // 02:30 does not exist; 07:30Z renders as 03:30 EDT — after the gap, which is
      // what shortens a window straddling the transition instead of dropping it.
      expect(missing.instant.toISOString()).toBe("2026-03-08T07:30:00.000Z");
    });

    it("resolves the same three cases in zones whose transition is far from UTC", () => {
      // The probe window used to be ±6h around the naive wall instant, which for
      // UTC+10..+13 zones only ever sampled one side of the transition.
      const aucklandFall = wallTimeToUtc("2026-04-05", 150, "Pacific/Auckland");
      expect(aucklandFall.resolution).toBe("repeated");
      // 01:30Z is 02:30 at +13 — the earlier of the two occurrences.
      expect(aucklandFall.instant.toISOString()).toBe("2026-04-04T13:30:00.000Z");

      const sydneyFall = wallTimeToUtc("2026-04-05", 150, "Australia/Sydney");
      expect(sydneyFall.resolution).toBe("repeated");
      expect(sydneyFall.instant.toISOString()).toBe("2026-04-04T15:30:00.000Z");

      const aucklandSpring = wallTimeToUtc("2026-09-27", 150, "Pacific/Auckland");
      expect(aucklandSpring.resolution).toBe("skipped");
      expect(aucklandSpring.instant.toISOString()).toBe("2026-09-26T14:30:00.000Z");
    });

    it("never returns a skipped instant before the wall time it replaced", () => {
      // 春季跳变若减去跳变后的偏移，得到的是跳变前一小时；跨跳变的时段会
      // 因此 end <= start 而被整段丢弃。跳变后第一个存在的瞬间，其当地时钟
      // 时间必须不早于被替换的那个墙上时间。
      for (const [zone, date] of [
        ["America/New_York", "2026-03-08"],
        ["Europe/Berlin", "2026-03-29"],
        ["Pacific/Auckland", "2026-09-27"],
        ["Australia/Sydney", "2026-10-04"],
      ] as const) {
        const result = wallTimeToUtc(date, 150, zone);
        expect(result.resolution, zone).toBe("skipped");
        // 02:30 在跳变日不存在，因此落地时刻的当地时钟必须晚于 02:30。
        const local = localClockOf(result.instant, zone);
        expect(local.startsWith(date), `${zone}: ${local}`).toBe(true);
        expect(local >= `${date}T03:00:00`, `${zone}: ${local}`).toBe(true);
      }
    });

    it("refuses a wall time outside the day", () => {
      expect(() => wallTimeToUtc("2026-03-09", -1, "Asia/Shanghai")).toThrow(/0..1440/);
      expect(() => wallTimeToUtc("2026-03-09", 1441, "Asia/Shanghai")).toThrow(/0..1440/);
      expect(() => wallTimeToUtc("2026-03-09", 90, "Mars/Olympus")).toThrow(/IANA/);
    });
  });

  describe("clock intervals", () => {
    it("reads a window that ends at 00:00 as ending at midnight, not starting over", () => {
      expect(parseClockInterval({ start: "22:00", end: "00:00" }, "w")).toEqual({
        start: 1320,
        end: 1440,
      });
      expect(parseClockInterval({ start: "00:00", end: "24:00" }, "w")).toEqual({
        start: 0,
        end: 1440,
      });
    });

    it("reads a window that ends before it starts as wrapping past midnight", () => {
      expect(parseClockInterval({ start: "22:00", end: "02:00" }, "w")).toEqual({
        start: 1320,
        end: 1560,
      });
    });

    it("rejects a zero-length window and a malformed clock", () => {
      expect(() => parseClockInterval({ start: "09:00", end: "09:00" }, "w")).toThrow(/零长度/);
      expect(() => parseClockInterval({ start: "9:00", end: "17:00" }, "w")).toThrow(/HH:MM/);
      expect(() => parseClockInterval({ start: "09:60", end: "17:00" }, "w")).toThrow(/00..59/);
      expect(() => parseClockInterval({ start: "25:00", end: "26:00" }, "w")).toThrow(/24:00/);
    });

    it("merges touching windows but refuses overlapping ones", () => {
      expect(
        mergeClockIntervals(
          [
            { start: "13:00", end: "18:00" },
            { start: "09:00", end: "12:00" },
            { start: "12:00", end: "13:00" },
          ],
          "w",
        ),
      ).toEqual([{ start: "09:00", end: "18:00" }]);
      expect(() =>
        mergeClockIntervals(
          [
            { start: "09:00", end: "12:00" },
            { start: "11:00", end: "13:00" },
          ],
          "w",
        ),
      ).toThrow(/重叠/);
    });

    it("refuses adjacent pieces that would add up to a day or more", () => {
      // 合并后 % 1440 会把 26 小时静默缩水成 2 小时；正好 24 小时又会变成
      // start === end，被 parseClockInterval 当零长度时段拒掉。两者都该明确报错。
      expect(() =>
        mergeClockIntervals(
          [
            { start: "00:00", end: "12:00" },
            { start: "12:00", end: "02:00" },
          ],
          "w",
        ),
      ).toThrow(/24 小时/);
      expect(() =>
        mergeClockIntervals(
          [
            { start: "02:00", end: "12:00" },
            { start: "12:00", end: "02:00" },
          ],
          "w",
        ),
      ).toThrow(/24 小时/);
    });

    it("refuses 24:00 as a window start", () => {
      expect(() => parseClockInterval({ start: "24:00", end: "02:00" }, "w")).toThrow(CalendarError);
      // 作为结束仍然合法：它表示「当天午夜收工」。
      expect(parseClockInterval({ start: "22:00", end: "24:00" }, "w")).toEqual({
        start: 1320,
        end: 1440,
      });
    });
  });

  describe("expanding the calendar into intervals", () => {
    it("expands a work week into half-open UTC intervals in the project zone", () => {
      const intervals = workingIntervals(
        calendar(),
        human,
        at("2026-03-09T00:00:00+08:00"),
        at("2026-03-10T00:00:00+08:00"),
      );
      expect(isoRange(intervals)).toEqual([["2026-03-09T01:00:00.000Z", "2026-03-09T10:00:00.000Z"]]);
      expect(totalMinutes(intervals)).toBe(540);
      expect(intervals[0]?.date).toBe("2026-03-09");
    });

    it("returns nothing for a resting day", () => {
      expect(
        workingIntervals(
          calendar(),
          human,
          at("2026-03-10T00:00:00+08:00"),
          at("2026-03-11T00:00:00+08:00"),
        ),
      ).toEqual([]);
    });

    it("removes a holiday and honours a special opening on a resting day", () => {
      const withExceptions = calendar({
        exceptions: [
          { date: "2026-03-09", kind: "holiday", intervals: [] },
          { date: "2026-03-10", kind: "open", intervals: [{ start: "10:00", end: "12:00" }] },
        ],
      });
      expect(
        workingIntervals(
          withExceptions,
          human,
          at("2026-03-09T00:00:00+08:00"),
          at("2026-03-10T00:00:00+08:00"),
        ),
      ).toEqual([]);
      expect(
        isoRange(
          workingIntervals(
            withExceptions,
            human,
            at("2026-03-10T00:00:00+08:00"),
            at("2026-03-11T00:00:00+08:00"),
          ),
        ),
      ).toEqual([["2026-03-10T02:00:00.000Z", "2026-03-10T04:00:00.000Z"]]);
    });

    it("lets an exception replace the weekly rule instead of merging with it", () => {
      const afterNoonClosed = calendar({
        exceptions: [
          { date: "2026-03-09", kind: "open", intervals: [{ start: "09:00", end: "12:00" }] },
        ],
      });
      expect(
        totalMinutes(
          workingIntervals(
            afterNoonClosed,
            human,
            at("2026-03-09T00:00:00+08:00"),
            at("2026-03-10T00:00:00+08:00"),
          ),
        ),
      ).toBe(180);
      expect(dayIntervals(afterNoonClosed, "2026-03-09")).toEqual([
        { start: "09:00", end: "12:00" },
      ]);
    });

    it("carries a night shift across local midnight without splitting it", () => {
      const nightShift = calendar({ workWeek: week([{ start: "20:00", end: "02:00" }]) });
      const intervals = workingIntervals(
        nightShift,
        human,
        at("2026-03-09T00:00:00+08:00"),
        at("2026-03-10T12:00:00+08:00"),
      );
      expect(isoRange(intervals)).toEqual([["2026-03-09T12:00:00.000Z", "2026-03-09T18:00:00.000Z"]]);
      expect(totalMinutes(intervals)).toBe(360);
    });

    it("shortens a window that straddles a spring-forward gap", () => {
      const dstDay = calendar({
        timeZone: "America/New_York",
        workWeek: week([{ start: "01:00", end: "04:00" }], 0),
      });
      const intervals = workingIntervals(
        dstDay,
        human,
        at("2026-03-08T00:00:00Z"),
        at("2026-03-09T00:00:00Z"),
      );
      // 01:00→04:00 is three wall-clock hours but only two real ones.
      expect(isoRange(intervals)).toEqual([["2026-03-08T06:00:00.000Z", "2026-03-08T08:00:00.000Z"]]);
      expect(totalMinutes(intervals)).toBe(120);
    });

    it("works the repeated fall-back hour twice rather than dropping it", () => {
      const fallBack = calendar({
        timeZone: "America/New_York",
        workWeek: week([{ start: "01:00", end: "02:00" }], 0),
      });
      const intervals = workingIntervals(
        fallBack,
        human,
        at("2026-11-01T00:00:00Z"),
        at("2026-11-02T00:00:00Z"),
      );
      // 01:00 EDT (05:00Z) → 02:00 EST (07:00Z). The wall clock says one hour,
      // the timeline two: the clock really does strike one twice that night, so
      // a window written 01:00–02:00 covers both of them.
      expect(totalMinutes(intervals)).toBe(120);
      expect(isoRange(intervals)).toEqual([["2026-11-01T05:00:00.000Z", "2026-11-01T07:00:00.000Z"]]);
    });

    it("distinguishes the two occurrences of a repeated wall time on request", () => {
      // A caller that needs one specific occurrence resolves it explicitly and
      // can see from `resolution` that the choice mattered.
      const first = wallTimeToUtc("2026-11-01", 90, "America/New_York");
      const second = new Date(first.instant.getTime() + 3_600_000);
      expect(first.resolution).toBe("repeated");
      expect(first.instant.toISOString()).toBe("2026-11-01T05:30:00.000Z");
      expect(second.toISOString()).toBe("2026-11-01T06:30:00.000Z");
    });

    it("clips to the requested window and never returns a zero-length slice", () => {
      const intervals = workingIntervals(
        calendar(),
        human,
        at("2026-03-09T10:00:00+08:00"),
        at("2026-03-09T12:00:00+08:00"),
      );
      expect(isoRange(intervals)).toEqual([["2026-03-09T02:00:00.000Z", "2026-03-09T04:00:00.000Z"]]);
      expect(totalMinutes(intervals)).toBe(120);
      expect(
        workingIntervals(
          calendar(),
          human,
          at("2026-03-09T20:00:00+08:00"),
          at("2026-03-09T21:00:00+08:00"),
        ),
      ).toEqual([]);
    });

    it("returns an empty list when the range is empty or inverted", () => {
      const start = at("2026-03-09T01:00:00Z");
      expect(workingIntervals(calendar(), human, start, start)).toEqual([]);
      expect(workingIntervals(calendar(), human, at("2026-03-10T00:00:00Z"), start)).toEqual([]);
    });

    it("caps a day at the resource budget, earliest window first", () => {
      const withBreak = calendar({
        workWeek: week([
          { start: "09:00", end: "12:00" },
          { start: "13:00", end: "18:00" },
        ]),
        capacities: { human: 6 },
      });
      const intervals = workingIntervals(
        withBreak,
        human,
        at("2026-03-09T00:00:00+08:00"),
        at("2026-03-10T00:00:00+08:00"),
      );
      expect(isoRange(intervals)).toEqual([
        ["2026-03-09T01:00:00.000Z", "2026-03-09T04:00:00.000Z"],
        ["2026-03-09T05:00:00.000Z", "2026-03-09T08:00:00.000Z"],
      ]);
      expect(totalMinutes(intervals)).toBe(360);
    });

    it("leaves the windows uncapped unless a budget is written down", () => {
      // No default 8-hour assumption: a nine-hour day stays nine hours.
      expect(capacityHours(calendar(), human)).toBe(24);
      expect(capacityHours(calendar(), { kind: "harness", id: "inst-1" })).toBe(24);
      expect(capacityHours(calendar({ capacities: { harness: 3 } }), { kind: "harness", id: "i" })).toBe(3);
    });

    it("merges adjacent expansions into one interval", () => {
      const allDay = calendar({
        workWeek: [{ weekday: 1, intervals: [{ start: "00:00", end: "12:00" }] }],
        capacities: { harness: 24 },
      });
      const intervals = workingIntervals(
        { ...allDay, workWeek: [{ weekday: 1, intervals: [{ start: "00:00", end: "24:00" }] }] },
        { kind: "harness", id: "i" },
        at("2026-03-09T00:00:00+08:00"),
        at("2026-03-10T00:00:00+08:00"),
      );
      expect(intervals).toHaveLength(1);
      expect(totalMinutes(intervals)).toBe(1440);
    });

    it("keeps the earlier date when two days merge across midnight", () => {
      const aroundTheClock = calendar({
        workWeek: [
          { weekday: 1, intervals: [{ start: "00:00", end: "24:00" }] },
          { weekday: 2, intervals: [{ start: "00:00", end: "24:00" }] },
        ],
        capacities: { harness: 24 },
      });
      const intervals = workingIntervals(
        aroundTheClock,
        { kind: "harness", id: "i" },
        at("2026-03-09T00:00:00+08:00"),
        at("2026-03-11T00:00:00+08:00"),
      );
      expect(intervals).toHaveLength(1);
      expect(intervals[0]?.date).toBe("2026-03-09");
      expect(totalMinutes(intervals)).toBe(2880);
    });

    it("drops an inverted or corrupt working interval when merging", () => {
      const merged = mergeWorkingIntervals([
        { start: at("2026-03-09T03:00:00Z"), end: at("2026-03-09T01:00:00Z"), date: "d", minutes: 0 },
        { start: at("2026-03-09T01:00:00Z"), end: at("2026-03-09T02:00:00Z"), date: "d", minutes: 60 },
      ]);
      expect(merged).toHaveLength(1);
      expect(merged[0]?.minutes).toBe(60);
    });
  });

  describe("calendar validation", () => {
    it("refuses a duplicate weekday, an empty day and an overlap", () => {
      expect(() =>
        workingIntervals(
          calendar({
            workWeek: [
              { weekday: 1, intervals: [{ start: "09:00", end: "12:00" }] },
              { weekday: 1, intervals: [{ start: "13:00", end: "18:00" }] },
            ],
          }),
          human,
          at("2026-03-09T00:00:00Z"),
          at("2026-03-10T00:00:00Z"),
        ),
      ).toThrow(/出现了多次/);
      expect(() =>
        workingIntervals(
          calendar({ workWeek: week([]) }),
          human,
          at("2026-03-09T00:00:00Z"),
          at("2026-03-10T00:00:00Z"),
        ),
      ).toThrow(/至少要有一个时段/);
      expect(() =>
        workingIntervals(
          calendar({
            workWeek: week([
              { start: "09:00", end: "13:00" },
              { start: "12:00", end: "18:00" },
            ]),
          }),
          human,
          at("2026-03-09T00:00:00Z"),
          at("2026-03-10T00:00:00Z"),
        ),
      ).toThrow(/重叠/);
    });

    it("refuses exceptions that contradict their own kind", () => {
      expect(() =>
        workingIntervals(
          calendar({
            exceptions: [
              { date: "2026-03-09", kind: "holiday", intervals: [{ start: "09:00", end: "10:00" }] },
            ],
          }),
          human,
          at("2026-03-09T00:00:00Z"),
          at("2026-03-10T00:00:00Z"),
        ),
      ).toThrow(/不应该带时段/);
      expect(() =>
        workingIntervals(
          calendar({ exceptions: [{ date: "2026-03-09", kind: "open", intervals: [] }] }),
          human,
          at("2026-03-09T00:00:00Z"),
          at("2026-03-10T00:00:00Z"),
        ),
      ).toThrow(/必须给出时段/);
      expect(() =>
        workingIntervals(
          calendar({
            exceptions: [
              { date: "2026-03-09", kind: "holiday", intervals: [] },
              { date: "2026-03-09", kind: "open", intervals: [{ start: "09:00", end: "10:00" }] },
            ],
          }),
          human,
          at("2026-03-09T00:00:00Z"),
          at("2026-03-10T00:00:00Z"),
        ),
      ).toThrow(/重复/);
    });

    it("refuses an unknown zone, a bad name and an impossible budget", () => {
      expect(() =>
        workingIntervals(
          calendar({ timeZone: "Mars/Olympus" }),
          human,
          at("2026-03-09T00:00:00Z"),
          at("2026-03-10T00:00:00Z"),
        ),
      ).toThrow(/IANA/);
      expect(() =>
        workingIntervals(
          calendar({ name: "Default Calendar" }),
          human,
          at("2026-03-09T00:00:00Z"),
          at("2026-03-10T00:00:00Z"),
        ),
      ).toThrow(/名称/);
      expect(() =>
        workingIntervals(
          calendar({ capacities: { human: 25 } }),
          human,
          at("2026-03-09T00:00:00Z"),
          at("2026-03-10T00:00:00Z"),
        ),
      ).toThrow(/不超过 24/);
    });

    it("refuses a resource kind that is neither a person nor a harness", () => {
      expect(() =>
        workingIntervals(
          calendar(),
          { kind: "robot" as unknown as ResourceRef["kind"], id: "x" },
          at("2026-03-09T00:00:00Z"),
          at("2026-03-10T00:00:00Z"),
        ),
      ).toThrow(/human 或 harness/);
    });
  });

  describe("040-schedule-calendars migration", () => {
    const pools: ReturnType<typeof createPool>[] = [];
    let counter = 0;

    async function freshSchema() {
      counter += 1;
      const schema = `rp_p01_${process.pid}_${counter}`;
      const admin = createPool();
      await admin.query(`CREATE SCHEMA ${schema}`);
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.query(`CREATE SCHEMA ${schema}`);
      const pool = createPool({ searchPath: `${schema},public`, max: 4 });
      await migrate(pool, [
        { id: "010-projects", sql: PROJECTS_SQL },
        { id: "012-project-events", sql: EVENTS_SQL },
        { id: "040-schedule-calendars", sql: CALENDAR_SQL },
      ]);
      await admin.end();
      pools.push(pool);
      return { pool, schema };
    }

    afterAll(async () => {
      for (const pool of pools) await pool.end();
    });

    it("creates the three calendar tables", async () => {
      const { pool } = await freshSchema();
      const tables = await pool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = current_schema()
            AND table_name IN ('working_calendars','working_calendar_exceptions','schedule_capacities')
          ORDER BY table_name`,
      );
      expect(tables.rows.map((row) => row.table_name)).toEqual([
        "schedule_capacities",
        "working_calendar_exceptions",
        "working_calendars",
      ]);
    });

    it("declares its migration dependencies in the file header", async () => {
      expect(CALENDAR_SQL).toMatch(/^-- depends-on: 010-projects, 012-project-events$/m);
    });

    it("refuses two calendar exceptions on the same date", async () => {
      const { pool } = await freshSchema();
      const project = await pool.query<{ id: string }>(
        `INSERT INTO projects (id, slug, name, time_zone, created_by)
         VALUES (gen_random_uuid(), 'alpha', 'Alpha', 'Asia/Shanghai', 'u1') RETURNING id`,
      );
      const calendarId = "11111111-1111-4111-8111-111111111111";
      await pool.query(
        `INSERT INTO working_calendars (id, project_id, name, time_zone, work_week, created_by)
         VALUES ($1, $2, 'default', 'Asia/Shanghai', $3::jsonb, 'u1')`,
        [calendarId, project.rows[0]!.id, JSON.stringify([])],
      );
      await pool.query(
        `INSERT INTO working_calendar_exceptions (calendar_id, exception_date, kind, intervals)
         VALUES ($1, '2026-03-09', 'holiday', '[]'::jsonb)`,
        [calendarId],
      );
      await expect(
        pool.query(
          `INSERT INTO working_calendar_exceptions (calendar_id, exception_date, kind, intervals)
           VALUES ($1, '2026-03-09', 'open', '[{"start":"09:00","end":"10:00"}]'::jsonb)`,
          [calendarId],
        ),
      ).rejects.toMatchObject({ code: "23505" });
    });

    it("refuses a holiday with windows and an opening without any", async () => {
      const { pool } = await freshSchema();
      const project = await pool.query<{ id: string }>(
        `INSERT INTO projects (id, slug, name, time_zone, created_by)
         VALUES (gen_random_uuid(), 'alpha', 'Alpha', 'Asia/Shanghai', 'u1') RETURNING id`,
      );
      const calendarId = "22222222-2222-4222-8222-222222222222";
      await pool.query(
        `INSERT INTO working_calendars (id, project_id, name, time_zone, work_week, created_by)
         VALUES ($1, $2, 'default', 'Asia/Shanghai', '[]'::jsonb, 'u1')`,
        [calendarId, project.rows[0]!.id],
      );
      await expect(
        pool.query(
          `INSERT INTO working_calendar_exceptions (calendar_id, exception_date, kind, intervals)
           VALUES ($1, '2026-03-09', 'holiday', '[{"start":"09:00","end":"10:00"}]'::jsonb)`,
          [calendarId],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        pool.query(
          `INSERT INTO working_calendar_exceptions (calendar_id, exception_date, kind, intervals)
           VALUES ($1, '2026-03-10', 'open', '[]'::jsonb)`,
          [calendarId],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    });

    it("refuses a capacity above a day or a non-positive budget", async () => {
      const { pool } = await freshSchema();
      const project = await pool.query<{ id: string }>(
        `INSERT INTO projects (id, slug, name, time_zone, created_by)
         VALUES (gen_random_uuid(), 'alpha', 'Alpha', 'Asia/Shanghai', 'u1') RETURNING id`,
      );
      const projectId = project.rows[0]!.id;
      await expect(
        pool.query(
          `INSERT INTO schedule_capacities (project_id, resource_kind, resource_id, hours_per_day)
           VALUES ($1, 'human', 'u1', 30)`,
          [projectId],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        pool.query(
          `INSERT INTO schedule_capacities (project_id, resource_kind, resource_id, hours_per_day)
           VALUES ($1, 'human', 'u1', 0)`,
          [projectId],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        pool.query(
          `INSERT INTO schedule_capacities (project_id, resource_kind, resource_id, hours_per_day)
           VALUES ($1, 'robot', 'r1', 8)`,
          [projectId],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    });

    it("keeps capacity unique per project, resource kind and resource", async () => {
      const { pool } = await freshSchema();
      const project = await pool.query<{ id: string }>(
        `INSERT INTO projects (id, slug, name, time_zone, created_by)
         VALUES (gen_random_uuid(), 'alpha', 'Alpha', 'Asia/Shanghai', 'u1') RETURNING id`,
      );
      const projectId = project.rows[0]!.id;
      await pool.query(
        `INSERT INTO schedule_capacities (project_id, resource_kind, resource_id, hours_per_day)
         VALUES ($1, 'human', 'u1', 4)`,
        [projectId],
      );
      await expect(
        pool.query(
          `INSERT INTO schedule_capacities (project_id, resource_kind, resource_id, hours_per_day)
           VALUES ($1, 'human', 'u1', 6)`,
          [projectId],
        ),
      ).rejects.toMatchObject({ code: "23505" });
      // The same resource id may appear as both a person and an instance.
      await pool.query(
        `INSERT INTO schedule_capacities (project_id, resource_kind, resource_id, hours_per_day)
         VALUES ($1, 'harness', 'u1', 6)`,
        [projectId],
      );
    });

    it("refuses a calendar name with capitals and a duplicate name in one project", async () => {
      const { pool } = await freshSchema();
      const project = await pool.query<{ id: string }>(
        `INSERT INTO projects (id, slug, name, time_zone, created_by)
         VALUES (gen_random_uuid(), 'alpha', 'Alpha', 'Asia/Shanghai', 'u1') RETURNING id`,
      );
      const projectId = project.rows[0]!.id;
      await expect(
        pool.query(
          `INSERT INTO working_calendars (id, project_id, name, time_zone, work_week, created_by)
           VALUES (gen_random_uuid(), $1, 'Default', 'Asia/Shanghai', '[]'::jsonb, 'u1')`,
          [projectId],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      await pool.query(
        `INSERT INTO working_calendars (id, project_id, name, time_zone, work_week, created_by)
         VALUES (gen_random_uuid(), $1, 'default', 'Asia/Shanghai', '[]'::jsonb, 'u1')`,
        [projectId],
      );
      await expect(
        pool.query(
          `INSERT INTO working_calendars (id, project_id, name, time_zone, work_week, created_by)
           VALUES (gen_random_uuid(), $1, 'default', 'Asia/Shanghai', '[]'::jsonb, 'u1')`,
          [projectId],
        ),
      ).rejects.toMatchObject({ code: "23505" });
    });

    it("cascades exceptions and calendars when the project is deleted", async () => {
      const { pool } = await freshSchema();
      const project = await pool.query<{ id: string }>(
        `INSERT INTO projects (id, slug, name, time_zone, created_by)
         VALUES (gen_random_uuid(), 'alpha', 'Alpha', 'Asia/Shanghai', 'u1') RETURNING id`,
      );
      const projectId = project.rows[0]!.id;
      const calendarId = "33333333-3333-4333-8333-333333333333";
      await pool.query(
        `INSERT INTO working_calendars (id, project_id, name, time_zone, work_week, created_by)
         VALUES ($1, $2, 'default', 'Asia/Shanghai', '[]'::jsonb, 'u1')`,
        [calendarId, projectId],
      );
      await pool.query(
        `INSERT INTO working_calendar_exceptions (calendar_id, exception_date, kind, intervals)
         VALUES ($1, '2026-03-09', 'holiday', '[]'::jsonb)`,
        [calendarId],
      );
      await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
      const left = await pool.query<{ n: string }>(
        `SELECT (SELECT count(*) FROM working_calendars)::text
             || '/' || (SELECT count(*) FROM working_calendar_exceptions)::text AS n`,
      );
      expect(left.rows[0]?.n).toBe("0/0");
    });
  });
});
