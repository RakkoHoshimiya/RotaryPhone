import { describe, expect, it } from "vitest";

import {
  ForecastError,
  forecast,
  subtractOccupancy,
  type ForecastInput,
  type ForecastTask,
  type WorkingCalendar,
} from "@rotaryphone/domain";

/** Monday 2026-11-30, 09:00–12:00 local, one human with 24h of capacity. */
const ZONE = "Asia/Shanghai";

const weekday = [0, 1, 2, 3, 4, 5, 6].map((day) => ({
  weekday: day as 0 | 1 | 2 | 3 | 4 | 5 | 6,
  intervals: [{ start: "09:00", end: "12:00" }],
}));

const calendar: WorkingCalendar = {
  id: "cal-1",
  name: "weekdays",
  timeZone: ZONE,
  workWeek: weekday,
  capacities: { human: 24, harness: 24 },
};

const human = { kind: "human" as const, id: "alice" };
const harness = { kind: "harness" as const, id: "deepseek-primary" };

const slot = { resource: human, calendar };

/** 09:00 in Asia/Shanghai is 01:00Z. */
function at(time: string, date = "2026-11-30"): string {
  return `${date}T${time}:00+08:00`;
}

function task(overrides: Partial<ForecastTask> & { workOrderId: string }): ForecastTask {
  return {
    estimateHours: 1,
    plannedStart: null,
    notBefore: null,
    resource: human,
    priority: null,
    state: "ready",
    actualStart: null,
    actualEnd: null,
    ...overrides,
  };
}

function input(overrides: Partial<ForecastInput>): ForecastInput {
  return {
    tasks: [],
    edges: [],
    slots: [slot],
    now: new Date(at("08:00")),
    ...overrides,
  };
}

function entryFor(result: ReturnType<typeof forecast>, id: string) {
  const entry = result.entries.find((candidate) => candidate.workOrderId === id);
  if (entry === undefined) throw new Error(`no entry for ${id}`);
  return entry;
}

/** Local HH:MM of an instant, for readable assertions. */
function localTime(iso: string | null): string | null {
  if (iso === null) return null;
  return new Date(iso).toLocaleTimeString("en-GB", {
    timeZone: ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

describe("RP-P03 the worked example from the plan", () => {
  it("places A fixed, then B from A's finish, then C behind B", () => {
    const result = forecast(
      input({
        tasks: [
          task({ workOrderId: "A", state: "running", actualStart: at("09:00") }),
          task({ workOrderId: "B", priority: 1 }),
          task({ workOrderId: "C", priority: 1 }),
        ],
        edges: [
          { orderId: "B", dependsOnId: "A" },
        ],
      }),
    );

    expect(localTime(entryFor(result, "A").start)).toBe("09:00");
    expect(localTime(entryFor(result, "A").end)).toBe("10:00");
    expect(localTime(entryFor(result, "B").start)).toBe("10:00");
    expect(localTime(entryFor(result, "B").end)).toBe("11:00");
    expect(localTime(entryFor(result, "C").start)).toBe("11:00");
    expect(localTime(entryFor(result, "C").end)).toBe("12:00");
    expect(entryFor(result, "B").reason).toBe("scheduled");
    expect(result.unscheduled).toEqual([]);
    expect(result.hours).toEqual({ demanded: 3, placed: 3 });
  });

  it("marks B dependency_unknown when A has no predictable end, and keeps C free", () => {
    // A is running with no estimate, so nobody can say when it finishes. B waits
    // on A and is reported; C does not depend on A and must not be held hostage.
    const result = forecast(
      input({
        now: new Date(at("10:00")),
        tasks: [
          task({ workOrderId: "A", state: "running", actualStart: at("09:00"), estimateHours: null }),
          task({ workOrderId: "B", priority: 1 }),
          task({ workOrderId: "C", priority: 2 }),
        ],
        edges: [{ orderId: "B", dependsOnId: "A" }],
      }),
    );

    const b = entryFor(result, "B");
    expect(b.start).toBeNull();
    expect(b.reason).toBe("dependency_unknown");
    expect(b.blockingDependencies).toEqual(["A"]);

    // A's elapsed hour is charged (09:00–10:00), so C takes the next free one.
    const c = entryFor(result, "C");
    expect(c.reason).toBe("scheduled");
    expect(localTime(c.start)).toBe("10:00");
    expect(result.unscheduled).toEqual(["B"]);
  });

  it("charges the elapsed part of a running task with no estimate", () => {
    const result = forecast(
      input({
        now: new Date(at("09:15")),
        tasks: [
          task({ workOrderId: "A", state: "running", actualStart: at("09:00"), estimateHours: null }),
          task({ workOrderId: "B" }),
        ],
      }),
    );
    // A occupied 09:00–09:15; B may start at 09:15, not at 09:00.
    expect(localTime(entryFor(result, "B").start)).toBe("09:15");
  });

  it("keeps an opaque predecessor from blocking an unrelated resource", () => {
    const result = forecast(
      input({
        tasks: [
          task({ workOrderId: "A", state: "running", actualStart: at("09:00"), estimateHours: null }),
          task({ workOrderId: "B", priority: 1 }),
          task({ workOrderId: "C", priority: 2, resource: harness }),
        ],
        edges: [{ orderId: "B", dependsOnId: "A" }],
        slots: [slot, { resource: harness, calendar }],
      }),
    );
    const c = result.entries.find((entry) => entry.workOrderId === "C")!;
    expect(c.reason).toBe("scheduled");
    expect(localTime(c.start)).toBe("09:00");
  });
});

describe("RP-P03 chain and capacity", () => {
  it("walks a four-link chain back to back", () => {
    // 09:00–12:00 is three hours; four one-hour tasks do not fit in one day.
    const result = forecast(
      input({
        tasks: ["A", "B", "C", "D"].map((id) => task({ workOrderId: id })),
        edges: [
          { orderId: "B", dependsOnId: "A" },
          { orderId: "C", dependsOnId: "B" },
          { orderId: "D", dependsOnId: "C" },
        ],
      }),
    );

    expect(localTime(entryFor(result, "A").start)).toBe("09:00");
    expect(localTime(entryFor(result, "B").start)).toBe("10:00");
    expect(localTime(entryFor(result, "C").start)).toBe("11:00");
    const d = entryFor(result, "D");
    expect(d.reason).toBe("scheduled");
    expect(localTime(d.start)).toBe("09:00");
    expect(localTime(d.end)).toBe("10:00");
    // And it is the next local day, which is the point of the assertion above.
    expect(d.startLocalDate).toBe("2026-12-01");
  });

  it("gives the same answer every time for the same inputs", () => {
    const build = (): ForecastInput =>
      input({
        tasks: ["A", "B", "C", "D"].map((id) => task({ workOrderId: id })),
        edges: [
          { orderId: "B", dependsOnId: "A" },
          { orderId: "C", dependsOnId: "B" },
          { orderId: "D", dependsOnId: "C" },
        ],
      });
    const first = forecast(build());
    const second = forecast(build());
    expect(second.entries).toEqual(first.entries);
  });

  it("uses the stable key, not array order, when priority ties", () => {
    // C is listed before B but sorts after it; the output must follow the key.
    const result = forecast(
      input({
        tasks: [
          task({ workOrderId: "C", priority: 5 }),
          task({ workOrderId: "B", priority: 5 }),
        ],
      }),
    );
    expect(localTime(entryFor(result, "B").start)).toBe("09:00");
    expect(localTime(entryFor(result, "C").start)).toBe("10:00");
  });

  it("runs two resources in parallel, one task each at the same time", () => {
    const result = forecast(
      input({
        tasks: [
          task({ workOrderId: "A", resource: human }),
          task({ workOrderId: "B", resource: harness }),
        ],
        slots: [slot, { resource: harness, calendar }],
      }),
    );
    expect(localTime(entryFor(result, "A").start)).toBe("09:00");
    expect(localTime(entryFor(result, "B").start)).toBe("09:00");
    expect(result.hours.placed).toBe(2);
  });

  it("reports no_capacity once the day is full and names the holder", () => {
    const result = forecast(
      input({
        tasks: [1, 2, 3, 4].map((n) => task({ workOrderId: `T${n}` })),
        horizonDays: 1,
      }),
    );
    expect(entryFor(result, "T1").reason).toBe("scheduled");
    expect(entryFor(result, "T2").reason).toBe("scheduled");
    expect(entryFor(result, "T3").reason).toBe("scheduled");
    const t4 = entryFor(result, "T4");
    expect(t4.reason).toBe("no_capacity");
    expect(t4.start).toBeNull();
    expect(t4.conflictWith).toBe("T1");
    expect(result.unscheduled).toEqual(["T4"]);
    expect(result.hours).toEqual({ demanded: 4, placed: 3 });
  });
});

describe("RP-P03 fixed conflicts", () => {
  it("places a pinned task on its day even when it is not first in the list", () => {
    const result = forecast(
      input({
        tasks: [
          task({ workOrderId: "elastic" }),
          task({ workOrderId: "pinned", plannedStart: "2026-11-30" }),
        ],
      }),
    );
    expect(entryFor(result, "pinned").reason).toBe("scheduled");
    expect(localTime(entryFor(result, "pinned").start)).toBe("09:00");
    // The elastic task had to fit around the pinned one.
    expect(localTime(entryFor(result, "elastic").start)).toBe("10:00");
  });

  it("reports a pinned task as resource_conflict when its day is already taken", () => {
    const result = forecast(
      input({
        tasks: [
          task({ workOrderId: "first", plannedStart: "2026-11-30", estimateHours: 3 }),
          task({ workOrderId: "second", plannedStart: "2026-11-30" }),
        ],
      }),
    );
    expect(entryFor(result, "first").reason).toBe("scheduled");
    const second = entryFor(result, "second");
    expect(second.start).toBeNull();
    expect(second.reason).toBe("resource_conflict");
    expect(second.conflictWith).toBe("first");
  });

  it("refuses a plannedStart that is not a real date", () => {
    expect(() =>
      forecast(input({ tasks: [task({ workOrderId: "A", plannedStart: "2026-02-30" })] })),
    ).toThrow(/不是真实存在的日期/);
  });

  it("honours notBefore as a floor on the start instant", () => {
    const result = forecast(
      input({
        tasks: [task({ workOrderId: "A", notBefore: at("11:00") })],
      }),
    );
    expect(localTime(entryFor(result, "A").start)).toBe("11:00");
  });

  it("rejects a notBefore without a time zone", () => {
    expect(() =>
      forecast(input({ tasks: [task({ workOrderId: "A", notBefore: "2026-11-30T11:00:00" })] })),
    ).toThrow(/必须带时区/);
  });
});

describe("RP-P03 unanswerable questions get reasons", () => {
  it("reports missing_estimate rather than guessing a duration", () => {
    const result = forecast(input({ tasks: [task({ workOrderId: "A", estimateHours: null })] }));
    expect(entryFor(result, "A").reason).toBe("missing_estimate");
    expect(entryFor(result, "A").start).toBeNull();
    expect(result.hours.demanded).toBe(0);
  });

  it("reports missing_resource rather than picking a slot", () => {
    const result = forecast(input({ tasks: [task({ workOrderId: "A", resource: null })] }));
    expect(entryFor(result, "A").reason).toBe("missing_resource");
  });

  it("reports no_calendar when the resource has no working time", () => {
    const result = forecast(
      input({ tasks: [task({ workOrderId: "A", resource: harness })], slots: [slot] }),
    );
    expect(entryFor(result, "A").reason).toBe("no_calendar");
  });

  it("keeps an unknown dependency distinct from a full calendar", () => {
    // Two different people to send: one to the missing estimate, one to capacity.
    const result = forecast(
      input({
        tasks: [
          task({ workOrderId: "parent", estimateHours: null }),
          task({ workOrderId: "child" }),
        ],
        edges: [{ orderId: "child", dependsOnId: "parent" }],
      }),
    );
    expect(entryFor(result, "parent").reason).toBe("missing_estimate");
    expect(entryFor(result, "child").reason).toBe("dependency_unknown");
    expect(entryFor(result, "child").blockingDependencies).toEqual(["parent"]);
  });

  it("reports a done task as completed without consuming capacity", () => {
    const result = forecast(
      input({
        tasks: [
          task({ workOrderId: "A", state: "done", actualStart: at("09:00"), actualEnd: at("10:00") }),
          task({ workOrderId: "B" }),
        ],
      }),
    );
    expect(entryFor(result, "A").reason).toBe("completed");
    expect(entryFor(result, "A").placedHours).toBe(0);
    // A finished at 10:00 but holds no slot now, so B still starts at 09:00.
    expect(localTime(entryFor(result, "B").start)).toBe("09:00");
  });

  it("floats an in-progress task's remaining work and keeps its real start", () => {
    const result = forecast(
      input({
        now: new Date(at("09:30")),
        tasks: [
          task({ workOrderId: "A", state: "running", actualStart: at("09:00"), estimateHours: 2 }),
        ],
      }),
    );
    const a = entryFor(result, "A");
    expect(a.reason).toBe("in_progress");
    expect(localTime(a.start)).toBe("09:00");
    // `estimateHours` is the work that is left, so it is placed from now:
    // 09:30 → 11:30.
    expect(localTime(a.end)).toBe("11:30");
    expect(a.placedHours).toBe(2);
  });
});

describe("RP-P03 holidays and calendars", () => {
  it("skips a holiday and lands on the next working day", () => {
    const withHoliday: WorkingCalendar = {
      ...calendar,
      exceptions: [{ date: "2026-11-30", kind: "holiday", intervals: [] }],
    };
    const result = forecast(
      input({
        slots: [{ resource: human, calendar: withHoliday }],
        tasks: [task({ workOrderId: "A", estimateHours: 3 })],
      }),
    );
    expect(entryFor(result, "A").startLocalDate).toBe("2026-12-01");
  });

  it("uses a special opening instead of the weekly rule", () => {
    const saturday: WorkingCalendar = {
      ...calendar,
      exceptions: [{ date: "2026-12-05", kind: "open", intervals: [{ start: "13:00", end: "17:00" }] }],
    };
    const result = forecast(
      input({
        now: new Date(at("08:00", "2026-12-05")),
        slots: [{ resource: human, calendar: saturday }],
        tasks: [task({ workOrderId: "A" })],
      }),
    );
    expect(entryFor(result, "A").startLocalDate).toBe("2026-12-05");
    expect(localTime(entryFor(result, "A").start)).toBe("13:00");
  });

  it("respects a per-day hour budget as a cap on placed work", () => {
    const shortDay: WorkingCalendar = { ...calendar, capacities: { human: 1, harness: 24 } };
    const result = forecast(
      input({
        slots: [{ resource: human, calendar: shortDay }],
        tasks: [task({ workOrderId: "A", estimateHours: 2 })],
      }),
    );
    // Two hours of work against a one-hour daily budget: the second hour lands
    // on the next working day, and both are placed.
    const a = entryFor(result, "A");
    expect(a.startLocalDate).toBe("2026-11-30");
    expect(a.reason).toBe("scheduled");
    expect(a.placedHours).toBe(2);
    expect(result.hours.placed).toBe(2);
    // 09:00 Monday to 10:00 Tuesday, local.
    expect(localTime(a.end)).toBe("10:00");
    expect(new Date(a.end!).toLocaleDateString("en-CA", { timeZone: ZONE })).toBe("2026-12-01");
  });
});

describe("RP-P03 input validation", () => {
  it("refuses a cyclic graph instead of looping", () => {
    expect(() =>
      forecast(
        input({
          tasks: [task({ workOrderId: "A" }), task({ workOrderId: "B" })],
          edges: [
            { orderId: "A", dependsOnId: "B" },
            { orderId: "B", dependsOnId: "A" },
          ],
        }),
      ),
    ).toThrow(/依赖图存在环/);
  });

  it("refuses an edge to a work order it was not given", () => {
    expect(() =>
      forecast(
        input({
          tasks: [task({ workOrderId: "A" })],
          edges: [{ orderId: "A", dependsOnId: "ghost" }],
        }),
      ),
    ).toThrow(/未提供的工单/);
  });

  it("refuses duplicate work orders in one input", () => {
    expect(() =>
      forecast(input({ tasks: [task({ workOrderId: "A" }), task({ workOrderId: "A" })] })),
    ).toThrow(ForecastError);
  });

  it("refuses a negative estimate instead of clamping it", () => {
    expect(() =>
      forecast(input({ tasks: [task({ workOrderId: "A", estimateHours: -1 })] })),
    ).toThrow(/必须是非负小时数/);
  });

  it("refuses two calendars for the same resource", () => {
    expect(() =>
      forecast(
        input({
          tasks: [task({ workOrderId: "A" })],
          slots: [slot, { resource: human, calendar }],
        }),
      ),
    ).toThrow(/提供了多个日历/);
  });

  it("surfaces a broken calendar as a forecast error, not a crash", () => {
    const broken: WorkingCalendar = { ...calendar, timeZone: "Mars/Olympus" };
    expect(() =>
      forecast(
        input({ slots: [{ resource: human, calendar: broken }], tasks: [task({ workOrderId: "A" })] }),
      ),
    ).toThrow(ForecastError);
  });
});

describe("RP-P03 subtractOccupancy", () => {
  const window = (start: string, end: string) => ({
    start: new Date(start),
    end: new Date(end),
    date: start.slice(0, 10),
    minutes: (new Date(end).getTime() - new Date(start).getTime()) / 60_000,
  });

  it("splits a window around a block in the middle", () => {
    const free = subtractOccupancy([window("2026-11-30T01:00:00Z", "2026-11-30T04:00:00Z")], [
      { start: new Date("2026-11-30T02:00:00Z"), end: new Date("2026-11-30T03:00:00Z") },
    ]);
    expect(free.map((piece) => [piece.start.toISOString(), piece.end.toISOString()])).toEqual([
      ["2026-11-30T01:00:00.000Z", "2026-11-30T02:00:00.000Z"],
      ["2026-11-30T03:00:00.000Z", "2026-11-30T04:00:00.000Z"],
    ]);
  });

  it("drops a window that is entirely covered", () => {
    const free = subtractOccupancy([window("2026-11-30T01:00:00Z", "2026-11-30T02:00:00Z")], [
      { start: new Date("2026-11-30T00:00:00Z"), end: new Date("2026-11-30T03:00:00Z") },
    ]);
    expect(free).toEqual([]);
  });

  it("returns the input unchanged when nothing is busy", () => {
    const original = [window("2026-11-30T01:00:00Z", "2026-11-30T02:00:00Z")];
    expect(subtractOccupancy(original, [])).toEqual(original);
  });
});

describe("RP-P03 regressions found in review", () => {
  it("lets a successor of a done task with no finish time still be scheduled", () => {
    // `completed` with no `actualEnd` constrains nobody. Treating it as an
    // unknown end marked every downstream task `dependency_unknown`, so no
    // historical order could ever be planned behind.
    const result = forecast(
      input({
        tasks: [
          task({ workOrderId: "A", state: "done", actualStart: at("09:00"), actualEnd: null }),
          task({ workOrderId: "B" }),
        ],
      }),
    );
    expect(entryFor(result, "A").reason).toBe("completed");
    expect(entryFor(result, "B").reason).toBe("scheduled");
    expect(localTime(entryFor(result, "B").start)).toBe("09:00");
  });

  it("does not let a pinned task run ahead of its dependency", () => {
    // A pin says "prefer this day", it is not permission to start before the work
    // it depends on. The old code ignored `predecessors` entirely for pinned tasks.
    const result = forecast(
      input({
        tasks: [
          task({ workOrderId: "A", estimateHours: 3, plannedStart: "2026-11-30" }),
          task({ workOrderId: "B", estimateHours: 3, plannedStart: "2026-11-30" }),
        ],
        edges: [{ orderId: "B", dependsOnId: "A" }],
      }),
    );
    expect(entryFor(result, "A").reason).toBe("scheduled");
    // A holds 09:00–12:00, the whole working day, so B cannot also be pinned to
    // that day and must not be placed before A finishes.
    expect(entryFor(result, "B").reason).not.toBe("scheduled");
    expect(entryFor(result, "B").start).toBeNull();
  });

  it("refuses to schedule a pinned task before its notBefore", () => {
    const result = forecast(
      input({
        tasks: [task({ workOrderId: "A", plannedStart: "2026-11-30", notBefore: at("11:00") })],
      }),
    );
    const a = entryFor(result, "A");
    expect(a.reason).toBe("scheduled");
    expect(localTime(a.start)).toBe("11:00");
  });

  it("reports no_capacity, not resource_conflict, when the pin is pushed past its day", () => {
    // `notBefore` lands after the pinned day ends: there is no window to search,
    // and calling that a resource conflict sends people to the wrong place.
    const result = forecast(
      input({
        tasks: [
          task({ workOrderId: "A", plannedStart: "2026-11-30", notBefore: at("09:00", "2026-12-01") }),
        ],
      }),
    );
    expect(entryFor(result, "A").reason).toBe("no_capacity");
  });

  it("forecasts the remaining work of a task that started long ago", () => {
    // The horizon used to be anchored at `actualStart`, so a task that began three
    // weeks ago with two hours left searched entirely in the past and never got an
    // end at all.
    const result = forecast(
      input({
        now: new Date(at("09:00")),
        tasks: [
          task({
            workOrderId: "A",
            state: "running",
            actualStart: at("09:00", "2026-11-10"),
            estimateHours: 2,
          }),
        ],
      }),
    );
    const a = entryFor(result, "A");
    expect(a.reason).toBe("in_progress");
    // Placed from now, not from three weeks ago.
    expect(localTime(a.start)).toBe("09:00");
    expect(localTime(a.end)).toBe("11:00");
  });

  it("keeps the forecast span when a task has no end", () => {
    // `.sort()` on a list containing `null` coerces it to the string "null", which
    // sorts after every ISO timestamp, so `span.end` became `null` whenever an
    // in-progress entry existed.
    const result = forecast(
      input({
        now: new Date(at("09:30")),
        tasks: [
          task({ workOrderId: "A", state: "running", actualStart: at("09:00"), estimateHours: null }),
          task({ workOrderId: "B", estimateHours: 1 }),
        ],
      }),
    );
    expect(entryFor(result, "A").end).toBeNull();
    expect(result.span.end).not.toBeNull();
    expect(localTime(result.span.end)).toBe("10:30");
  });

  it("names the work order in the way when the day is too short for the task", () => {
    // 09:00–12:00 is three hours. A takes two, then a three-hour pinned task sees
    // one free hour — `freeMinutes > 0` used to report no conflict at all.
    const result = forecast(
      input({
        tasks: [
          task({ workOrderId: "A", estimateHours: 2, plannedStart: "2026-11-30" }),
          task({ workOrderId: "B", estimateHours: 3, plannedStart: "2026-11-30" }),
        ],
      }),
    );
    const b = entryFor(result, "B");
    expect(b.reason).toBe("resource_conflict");
    expect(b.conflictWith).toBe("A");
  });
});
