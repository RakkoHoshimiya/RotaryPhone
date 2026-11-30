import { describe, expect, it } from "vitest";

import {
  DEFAULT_REPORT_INTERVAL_MS,
  HEALTHY_SETTLE_MS,
  MAX_CACHED_SLOTS,
  MAX_REPORT_INTERVAL_MS,
  MAX_SLOT_ATTEMPTS,
  MIN_REPORT_INTERVAL_MS,
  REPORT_CLOCK_FAILURES,
  ReportClock,
  ReportClockError,
  SLOT_KINDS,
  SLOT_STATES,
  assertInterval,
  buildMilestoneKey,
  buildSlotKey,
  clockPath,
  emptyState,
  fileStore,
  parseClockState,
  parseSlotKey,
  periodIndexAt,
  periodStart,
  reportClock,
  type ClockFs,
  type ClockState,
} from "@rotaryphone/runner/reporting/report-clock";

/**
 * 周期回报的时钟。
 *
 * 这一组全是虚拟时钟——没有一个用例真的等五分钟。
 * 时钟的错都只在时间轴上显形：漂移要跑很多周期才看得见，
 * 槽键冲突要重放才看得见，所以这里把时钟当纯函数测。
 */

const T0 = new Date("2026-11-30T10:00:00.000Z");
const at = (seconds: number): Date => new Date(T0.getTime() + seconds * 1000);

/** 内存落盘，记下每一次 save，用来断言"先落盘再返回"。 */
function memoryStore(initial: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(initial));
  const saves: string[] = [];
  const fs: ClockFs & { files: Map<string, string>; saves: string[] } = {
    files,
    saves,
    async readFile(path) {
      const found = files.get(path);
      if (found === undefined) throw new Error(`ENOENT ${path}`);
      return found;
    },
    async writeFileAtomic(path, body) {
      saves.push(path);
      files.set(path, body);
    },
  };
  return fs;
}

function clockAt(now: Date, overrides: { intervalMs?: number; fs?: ClockFs } = {}): ReportClock {
  const fs = overrides.fs;
  return reportClock({
    runId: "run-0001",
    serverStartedAt: T0,
    intervalMs: overrides.intervalMs,
    now: () => now,
    store: fs === undefined ? undefined : fileStore(fs, "/var/runner/clocks"),
  });
}

describe("RP-R02 vocabulary", () => {
  it("defaults to five minutes", () => {
    expect(DEFAULT_REPORT_INTERVAL_MS).toBe(300_000);
  });

  it("refuses intervals that cannot be a report cadence", () => {
    expect(MIN_REPORT_INTERVAL_MS).toBe(30_000);
    expect(MAX_REPORT_INTERVAL_MS).toBe(3_600_000);
    expect(() => assertInterval(1_000)).toThrow(ReportClockError);
    expect(() => assertInterval(7_200_000)).toThrow(ReportClockError);
    expect(assertInterval(undefined)).toBe(DEFAULT_REPORT_INTERVAL_MS);
  });

  it("gives a healthy runner thirty seconds to land a report", () => {
    expect(HEALTHY_SETTLE_MS).toBe(30_000);
  });

  it("names two slot kinds and three ones-states", () => {
    expect([...SLOT_KINDS]).toEqual(["period", "milestone"]);
    expect([...SLOT_STATES]).toEqual(["pending", "taken", "acked", "abandoned"]);
    expect([...REPORT_CLOCK_FAILURES]).toEqual(["invalid-input", "io-failed", "slot-exhausted"]);
  });

  it("builds a key that names the run and the slot", () => {
    expect(buildSlotKey("run-0001", 3)).toBe("run-0001@p3");
    expect(buildMilestoneKey("run-0001", 2)).toBe("run-0001@m2");
  });

  it("reads a key back and refuses a made-up one", () => {
    expect(parseSlotKey("run-0001@p3")).toEqual({ runId: "run-0001", kind: "period", index: 3 });
    expect(parseSlotKey("run-0001@m2")).toEqual({ runId: "run-0001", kind: "milestone", index: 2 });
    expect(parseSlotKey("run-0001@1")).toBeNull();
    expect(parseSlotKey("run-0001@p")).toBeNull();
    expect(parseSlotKey("../etc@p1")).toBeNull();
  });
});

describe("RP-R02 the anchor decides when, not the previous send", () => {
  it("puts the second report exactly two intervals after the anchor", async () => {
    const clock = clockAt(at(300));
    const first = await clock.take(at(300));
    expect(first).toHaveLength(1);
    expect(first[0]?.dueAt.toISOString()).toBe("2026-11-30T10:05:00.000Z");
    expect(first[0]?.slotKey).toBe("run-0001@p1");
    await clock.ack("run-0001@p1");

    const second = await clock.take(at(600));
    expect(second[0]?.dueAt.toISOString()).toBe("2026-11-30T10:10:00.000Z");
    expect(second[0]?.slotKey).toBe("run-0001@p2");
  });

  it("does not drift when a report is taken ten minutes late", async () => {
    const clock = clockAt(at(300));
    await clock.take(at(300));
    await clock.ack("run-0001@p1");

    // 10:05 的报告实际在 10:15 才发出去。
    const late = await clock.take(at(900));
    expect(late.map((slot) => slot.dueAt.toISOString())).toEqual([
      "2026-11-30T10:10:00.000Z",
      "2026-11-30T10:15:00.000Z",
    ]);
    // 关键是 10:15 就是锚点算出来的，不是"上一次 + 5 分钟"。
    expect(late[1]?.slotKey).toBe("run-0001@p3");

    await clock.ack("run-0001@p2");
    await clock.ack("run-0001@p3");
    const next = await clock.take(at(1200));
    expect(next[0]?.dueAt.toISOString()).toBe("2026-11-30T10:20:00.000Z");
  });

  it("keeps the grid across twenty periods", async () => {
    let current = at(0);
    const clock = reportClock({
      runId: "run-0001",
      serverStartedAt: T0,
      now: () => current,
    });
    for (let index = 1; index <= 20; index += 1) {
      // 每次采样都晚 7 秒，误差不该累积。
      current = at(index * 300 + 7);
      const due = await clock.take(current);
      expect(due[0]?.dueAt.toISOString()).toBe(new Date(T0.getTime() + index * 300_000).toISOString());
      await clock.ack(due[0]?.slotKey as string);
    }
    expect(clock.status(current).nextIndex).toBe(21);
  });

  it("computes the period index from the anchor", () => {
    expect(periodIndexAt(T0, 300_000, at(0))).toBe(0);
    expect(periodIndexAt(T0, 300_000, at(299))).toBe(0);
    expect(periodIndexAt(T0, 300_000, at(300))).toBe(1);
    expect(periodIndexAt(T0, 300_000, at(1299))).toBe(4);
    expect(periodStart(T0, 300_000, 4).toISOString()).toBe("2026-11-30T10:20:00.000Z");
  });

  it("does not emit a report for the anchor itself", async () => {
    const clock = clockAt(at(0));
    // 启动那一刻没什么可汇报的；第一个槽是 10:05。
    expect(await clock.take(at(0))).toEqual([]);
    expect(clock.nextDueAt()?.toISOString()).toBe("2026-11-30T10:05:00.000Z");
  });
});

describe("RP-R02 one slot key per period", () => {
  it("gives the same key when a failed report is taken again", async () => {
    const clock = clockAt(at(300));
    const first = await clock.take(at(300));
    await clock.fail(first[0]?.slotKey as string, "offline");
    const second = await clock.take(at(310));

    expect(first[0]?.slotKey).toBe("run-0001@p1");
    expect(second[0]?.slotKey).toBe("run-0001@p1");
    // 第二次数得上来，服务端据此知道这是重放而不是新的一条。
    expect(second[0]?.attempt).toBe(2);
  });

  it("does not hand the same slot out twice while it is in flight", async () => {
    const clock = clockAt(at(300));
    await clock.take(at(300));
    // 已经交出去、还没等到回执：再取一次必须拿不到。
    // 否则一次断线重连会让同一个五分钟在服务端出现两份。
    expect(await clock.take(at(310))).toEqual([]);
  });

  it("keeps the key across a restart", async () => {
    const fs = memoryStore();
    const before = clockAt(at(300), { fs });
    const slot = (await before.take(at(300)))[0];
    expect(slot?.slotKey).toBe("run-0001@p1");

    const after = await ReportClock.restore("run-0001", T0, DEFAULT_REPORT_INTERVAL_MS, {
      now: () => at(320),
      store: fileStore(fs, "/var/runner/clocks"),
    });
    const replayed = await after.take(at(320));
    expect(replayed[0]?.slotKey).toBe("run-0001@p1");
    expect(replayed[0]?.attempt).toBe(2);
  });

  it("stops repeating once the server confirms", async () => {
    const clock = clockAt(at(300));
    await clock.take(at(300));
    expect(await clock.ack("run-0001@p1")).toBe(true);
    expect(await clock.take(at(310))).toEqual([]);
  });

  it("treats a repeated ack as the same ack", async () => {
    const clock = clockAt(at(300));
    await clock.take(at(300));
    await clock.ack("run-0001@p1");
    // 重放会撞上半路消失的回执，重复 ack 不该报错。
    expect(await clock.ack("run-0001@p1")).toBe(true);
  });

  it("reports an ack for a key it never issued", async () => {
    const clock = clockAt(at(300));
    expect(await clock.ack("run-0001@p7")).toBe(false);
  });
});

describe("RP-R02 a milestone never takes a period's slot", () => {
  it("hands the milestone out immediately at 10:07", async () => {
    const clock = clockAt(at(420));
    const milestone = await clock.recordMilestone("waiting_input", at(420));

    expect(milestone.slotKey).toBe("run-0001@m1");
    expect(milestone.kind).toBe("milestone");
    expect(milestone.dueAt.toISOString()).toBe("2026-11-30T10:07:00.000Z");
  });

  it("leaves the 10:10 period slot untouched by the 10:07 milestone", async () => {
    const clock = clockAt(at(420));
    const p1 = await clock.take(at(300));
    await clock.ack(p1[0]?.slotKey as string);
    await clock.recordMilestone("waiting_input", at(420));
    await clock.ack("run-0001@m1");

    // 10:05 那一槽已经确认过了，所以下一个周期槽是 10:10 的 p2——
    // 关键点是：10:07 的里程碑没有把 p2 挤成 p3，也没有把 10:10 挪到 10:07。
    const next = await clock.take(at(600));
    expect(next).toHaveLength(1);
    expect(next[0]?.slotKey).toBe("run-0001@p2");
    expect(next[0]?.dueAt.toISOString()).toBe("2026-11-30T10:10:00.000Z");
  });

  it("never reuses a milestone number", async () => {
    const clock = clockAt(at(60));
    const first = await clock.recordMilestone("a", at(60));
    const second = await clock.recordMilestone("b", at(120));
    await clock.ack(first.slotKey);
    await clock.ack(second.slotKey);
    const third = await clock.recordMilestone("c", at(180));
    expect([first.index, second.index, third.index]).toEqual([1, 2, 3]);
    expect(third.slotKey).toBe("run-0001@m3");
  });

  it("does not re-hand a milestone through take", async () => {
    const clock = clockAt(at(420));
    await clock.recordMilestone("waiting_input", at(420));
    // 里程碑是"立刻发"，登记即交付；take 只补周期槽（这里补的是 10:05 的 p1）。
    const taken = await clock.take(at(430));
    expect(taken.some((slot) => slot.kind === "milestone")).toBe(false);
    expect(taken.map((slot) => slot.slotKey)).toEqual(["run-0001@p1"]);
  });

  it("puts a milestone back in the queue when it fails to send", async () => {
    const clock = clockAt(at(420));
    const p1 = await clock.take(at(300));
    await clock.ack(p1[0]?.slotKey as string);
    const milestone = await clock.recordMilestone("waiting_input", at(420));
    const state = await clock.fail(milestone.slotKey, "network down");
    expect(state).toBe("pending");

    const retaken = await clock.take(at(450));
    expect(retaken.map((slot) => slot.slotKey)).toEqual(["run-0001@m1"]);
    expect(retaken[0]?.attempt).toBe(2);
  });

  it("keeps milestone and period keys in separate namespaces", () => {
    // 同一个序号，两种前缀，永不相等。
    expect(buildSlotKey("run-1", 1)).not.toBe(buildMilestoneKey("run-1", 1));
  });
});

describe("RP-R02 a disconnected runner keeps its reports", () => {
  it("queues every missed period and hands them out oldest first", async () => {
    const clock = clockAt(at(900));
    const missed = await clock.take(at(900));
    expect(missed.map((slot) => slot.slotKey)).toEqual([
      "run-0001@p1",
      "run-0001@p2",
      "run-0001@p3",
    ]);
    expect(missed.map((slot) => slot.dueAt.toISOString())).toEqual([
      "2026-11-30T10:05:00.000Z",
      "2026-11-30T10:10:00.000Z",
      "2026-11-30T10:15:00.000Z",
    ]);
  });

  it("sends the backlog in order rather than newest first", async () => {
    // 一小时断线：12 个槽按 dueAt 升序，不是「先发最新的」。
    const clock = clockAt(at(3_600));
    const backlog = await clock.take(at(3_600));
    expect(backlog).toHaveLength(12);
    const dues = backlog.map((slot) => slot.dueAt.getTime());
    expect([...dues].sort((left, right) => left - right)).toEqual(dues);
  });

  it("replays the whole backlog with the same keys after a restart", async () => {
    const fs = memoryStore();
    const before = clockAt(at(900), { fs });
    const first = await before.take(at(900));
    await before.fail(first[0]?.slotKey as string, "offline");

    const after = await ReportClock.restore("run-0001", T0, DEFAULT_REPORT_INTERVAL_MS, {
      now: () => at(910),
      store: fileStore(fs, "/var/runner/clocks"),
    });
    const replay = await after.take(at(910));
    expect(replay.map((slot) => slot.slotKey)).toEqual(first.map((slot) => slot.slotKey));
    expect(replay[0]?.attempt).toBe(2);
  });

  it("gives up on a slot after a bounded number of attempts", async () => {
    const clock = clockAt(at(300));
    for (let attempt = 1; attempt <= MAX_SLOT_ATTEMPTS; attempt += 1) {
      await clock.take(at(300));
      await clock.fail("run-0001@p1", "still offline");
    }
    // 试满就放弃——不能永远堵在队首，否则后面的报告全被它压住。
    expect(clock.pending().find((slot) => slot.slotKey === "run-0001@p1")?.state).toBe("abandoned");
    expect(await clock.take(at(310))).toEqual([]);
  });

  it("moves past an abandoned slot instead of stalling", async () => {
    const clock = clockAt(at(300));
    for (let attempt = 1; attempt <= MAX_SLOT_ATTEMPTS; attempt += 1) {
      await clock.take(at(300));
      await clock.fail("run-0001@p1", "offline");
    }
    const later = await clock.take(at(600));
    expect(later.map((slot) => slot.slotKey)).toEqual(["run-0001@p2"]);
  });

  it("caps the cache instead of growing forever", async () => {
    // 一整天的断线会产生 288 个槽，只留 MAX_CACHED_SLOTS 之内的。
    const clock = clockAt(at(86_400));
    await clock.take(at(86_400));
    const open = clock.pending().filter((slot) => slot.state !== "abandoned");
    expect(open.length).toBeLessThanOrEqual(MAX_CACHED_SLOTS);
    const abandoned = clock.pending().filter((slot) => slot.state === "abandoned");
    expect(abandoned.length).toBe(288 - MAX_CACHED_SLOTS);
    expect(abandoned[0]?.lastError).toBe("cached-limit");
  });
});

describe("RP-R02 a period with nothing happening still reports", () => {
  it("hands out a slot even when no activity was ever seen", async () => {
    const clock = clockAt(at(300));
    const [slot] = await clock.take(at(300));
    expect(slot).toBeDefined();
    expect(slot?.activitySeen).toBe(false);
    expect(slot?.idleMs).toBeNull();
  });

  it("knows when the last activity was", async () => {
    const clock = clockAt(at(420));
    await clock.noteActivity(at(180));
    const [slot] = await clock.take(at(420));
    // 10:05 的槽覆盖 10:00–10:05，10:03 有活动。
    expect(slot?.activitySeen).toBe(true);
    expect(slot?.idleMs).toBe(240_000);
  });

  it("marks a quiet period as quiet without skipping it", async () => {
    const clock = clockAt(at(900));
    await clock.noteActivity(at(100));
    const slots = await clock.take(at(900));
    // 10:05 有活动（10:01 落在窗口内），10:10 与 10:15 都是空的——但都要发。
    expect(slots.map((slot) => slot.activitySeen)).toEqual([true, false, false]);
  });
});

describe("RP-R02 a late report says it is late", () => {
  it("is not late within the settle window", async () => {
    const clock = clockAt(at(300));
    const [slot] = await clock.take(at(300 + HEALTHY_SETTLE_MS / 1_000));
    expect(slot?.late).toBe(false);
  });

  it("is late past the settle window and says by how much", async () => {
    const clock = clockAt(at(300));
    const [slot] = await clock.take(at(400));
    expect(slot?.late).toBe(true);
    expect(slot?.lateByMs).toBe(100_000);
    // 晚也照发：晚到的进度比没有进度好。
    expect(slot?.slotKey).toBe("run-0001@p1");
  });

  it("keeps the due point and the observed point apart", async () => {
    const clock = clockAt(at(300));
    const [slot] = await clock.take(at(377));
    expect(slot?.dueAt.toISOString()).toBe("2026-11-30T10:05:00.000Z");
    expect(slot?.observedAt.toISOString()).toBe("2026-11-30T10:06:17.000Z");
  });
});

describe("RP-R02 the clock stops when the run ends", () => {
  it("hands out nothing after it is closed", async () => {
    const clock = clockAt(at(300));
    expect(await clock.close("completed")).toBe(true);
    expect(await clock.take(at(900))).toEqual([]);
    expect(clock.nextDueAt()).toBeNull();
  });

  it("refuses to register a milestone after it is closed", async () => {
    const clock = clockAt(at(300));
    await clock.close("canceled");
    await expect(clock.recordMilestone("x", at(310))).rejects.toBeInstanceOf(ReportClockError);
  });

  it("ignores a second close", async () => {
    const clock = clockAt(at(300));
    await clock.close("completed");
    // 重复关不该改写原因：第一次才是它真正结束的原因。
    expect(await clock.close("canceled")).toBe(false);
    expect(clock.closedReason).toBe("completed");
  });

  it("remembers the closed reason across a restart", async () => {
    const fs = memoryStore();
    const before = clockAt(at(300), { fs });
    await before.close("failed");
    const after = await ReportClock.restore("run-0001", T0, DEFAULT_REPORT_INTERVAL_MS, {
      now: () => at(400),
      store: fileStore(fs, "/var/runner/clocks"),
    });
    expect(after.closedReason).toBe("failed");
    expect(await after.take(at(900))).toEqual([]);
  });
});

describe("RP-R02 the state on disk is enough to resume", () => {
  it("round-trips through the parser", () => {
    const state = emptyState("run-0001", T0, DEFAULT_REPORT_INTERVAL_MS);
    expect(parseClockState(JSON.parse(JSON.stringify(state)))).toEqual(state);
  });

  it("refuses state from another version or with a made-up key", () => {
    const state = emptyState("run-0001", T0, DEFAULT_REPORT_INTERVAL_MS);
    expect(parseClockState({ ...state, version: 99 })).toBeNull();
    const broken: ClockState = {
      ...state,
      slots: [
        {
          slotKey: "not-a-key",
          kind: "period",
          index: 1,
          dueAtMs: 0,
          observedAtMs: 0,
          attempts: 0,
          state: "pending",
          lastError: null,
        },
      ],
    };
    expect(parseClockState(broken)).toBeNull();
    expect(parseClockState("nope")).toBeNull();
  });

  it("writes before it returns", async () => {
    const fs = memoryStore();
    const clock = clockAt(at(300), { fs });
    await clock.take(at(300));
    expect(fs.saves).toHaveLength(1);
    expect(fs.files.get(clockPath("/var/runner/clocks", "run-0001"))).toBeDefined();
  });

  it("resumes at the index the server already has", async () => {
    const fs = memoryStore();
    const clock = await ReportClock.restore("run-0001", T0, DEFAULT_REPORT_INTERVAL_MS, {
      now: () => at(900),
      store: fileStore(fs, "/var/runner/clocks"),
      resumeFromIndex: 2,
    });
    // 服务端说"我已经有到 p2 了"，那下一个就是 p3（10:15）。
    const due = await clock.take(at(900));
    expect(due.map((slot) => slot.slotKey)).toEqual(["run-0001@p3"]);
  });

  it("starts fresh when the file is unreadable", async () => {
    const fs = memoryStore({ [clockPath("/var/runner/clocks", "run-0001")]: "{ truncated" });
    const clock = await ReportClock.restore("run-0001", T0, DEFAULT_REPORT_INTERVAL_MS, {
      now: () => at(300),
      store: fileStore(fs, "/var/runner/clocks"),
    });
    // 坏文件按"没有状态"处理，从锚点重来——但要能继续跑。
    expect((await clock.take(at(300)))[0]?.slotKey).toBe("run-0001@p1");
  });

  it("serialises concurrent saves instead of racing the file", async () => {
    const fs = memoryStore();
    const clock = clockAt(at(420), { fs });
    await Promise.all([
      clock.take(at(300)),
      clock.recordMilestone("a", at(420)),
      clock.noteActivity(at(420)),
    ]);
    expect(fs.saves.length).toBeGreaterThanOrEqual(2);
    // 最后落盘的一定是完整 JSON。
    const body = fs.files.get(clockPath("/var/runner/clocks", "run-0001")) ?? "";
    expect(() => JSON.parse(body)).not.toThrow();
  });
});

describe("RP-R02 the clock refuses nonsense", () => {
  it("rejects a run id that is not a safe path segment", () => {
    expect(() => reportClock({ runId: "../etc", serverStartedAt: T0 })).toThrow(ReportClockError);
    expect(() => reportClock({ runId: "", serverStartedAt: T0 })).toThrow(ReportClockError);
  });

  it("rejects an anchor that is not a moment", () => {
    expect(() =>
      reportClock({ runId: "run-0001", serverStartedAt: new Date("nope") }),
    ).toThrow(ReportClockError);
  });

  it("rejects a fractional interval", () => {
    expect(() =>
      reportClock({ runId: "run-0001", serverStartedAt: T0, intervalMs: 300_000.5 }),
    ).toThrow(ReportClockError);
  });

  it("carries a machine-readable reason on every refusal", () => {
    try {
      reportClock({ runId: "..", serverStartedAt: T0 });
    } catch (error) {
      expect((error as ReportClockError).reason).toBe("invalid-input");
      expect((error as ReportClockError).details).toMatchObject({ field: "runId" });
    }
  });

  it("reports an unknown slot to fail() instead of throwing", async () => {
    const clock = clockAt(at(300));
    expect(await clock.fail("run-0001@p9", "x")).toBeNull();
  });

  it("does not reopen a confirmed slot on fail()", async () => {
    const clock = clockAt(at(300));
    await clock.take(at(300));
    await clock.ack("run-0001@p1");
    // 回执早就到了，后来的失败通知不能把已经确认的槽拉回队里。
    expect(await clock.fail("run-0001@p1", "late nack")).toBe("acked");
  });
});

describe("RP-R02 status", () => {
  it("says what is next and how much is waiting", async () => {
    const clock = clockAt(at(900));
    await clock.take(at(900));
    const status = clock.status(at(900));
    expect(status.nextIndex).toBe(4);
    expect(status.pending).toBe(3);
    expect(status.acked).toBe(0);
    expect(status.nextDueAt?.toISOString()).toBe("2026-11-30T10:20:00.000Z");
  });

  it("counts what was abandoned", async () => {
    const clock = clockAt(at(300));
    for (let attempt = 1; attempt <= MAX_SLOT_ATTEMPTS; attempt += 1) {
      await clock.take(at(300));
      await clock.fail("run-0001@p1", "offline");
    }
    expect(clock.status(at(300)).abandoned).toBe(1);
  });
});
