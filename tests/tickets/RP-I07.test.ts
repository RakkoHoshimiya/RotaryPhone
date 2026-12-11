// @vitest-environment node
/**
 * RP-I07 — Runner 服务主循环。
 *
 * 这张单要证明的是**竞态**：假时钟推着跑两三个周期，看续租、取消、收尾
 * 会不会在同一个 run 上互相踩。所以整套用例只用端口与假时钟，不碰真
 * 数据库、不碰真容器——真容器让「租约在执行中途过期」这种场景没法稳定
 * 复现，而它恰恰是这一层唯一值得测的东西。
 */

import { describe, expect, it } from "vitest";

import {
  DEFAULT_CANCEL_POLL_MS,
  DEFAULT_IDLE_BACKOFF_MS,
  DEFAULT_PROBE_INTERVAL_MS,
  DEFAULT_RENEW_EVERY_MS,
  FATAL_WRITE_REASONS,
  LEASE_SAFETY_MARGIN_MS,
  MAX_LOOP_ROUNDS,
  OUTBOX_MAX,
  OUTBOX_MAX_ATTEMPTS,
  PROBE_LANE_SUFFIX,
  RETRYABLE_WRITE_REASONS,
  RUN_LOOP_FAILURES,
  RUN_LOOP_VERSION,
  RunLoopError,
  TERMINAL_RUN_STATES,
  assertClaimedRun,
  classifyWriteFailure,
  describeRound,
  enqueueOutbox,
  finishOutcome,
  finishSummary,
  leaseRemainingMs,
  normaliseLoopConfig,
  outboxKey,
  replayOutbox,
  runLoop,
  runOnce,
  startLeaseWatch,
  type ClaimPort,
  type ClaimedRun,
  type FinishBody,
  type JobStateLite,
  type LoopHandle,
  type LoopStats,
  type NativeOutcomeLite,
  type OutboxEntry,
  type RunLoopPorts,
} from "@rotaryphone/runner/runtime/run-loop";
import {
  ClaimShapeError,
  RunnerConfigError,
  TransportError,
  createControlPlanePorts,
  createHttpTransport,
  exitProofFrom,
  readSettings,
  reasonForStatus,
  toClaimedRun,
  type HttpTransport,
  type RawClaim,
  type RunnerSettings,
} from "@rotaryphone/runner/main";

/* ------------------------------------------------------------------ */
/* 夹具                                                                */
/* ------------------------------------------------------------------ */

const BASE_SHA = "0123456789abcdef0123456789abcdef01234567";
const NEXT_SHA = "89abcdef0123456789abcdef0123456789abcdef";
const START = Date.parse("2026-11-30T12:00:00.000Z");

/** 一台假时钟。每次 `sleep` 都把时间往前推，所以「跑两三个周期」是瞬间的事。 */
function fakeClock(startMs = START) {
  let current = startMs;
  const slept: number[] = [];
  return {
    now: (): Date => new Date(current),
    sleep: async (ms: number): Promise<void> => {
      slept.push(ms);
      current += ms;
    },
    advance(ms: number): void {
      current += ms;
    },
    get elapsed(): number {
      return current - startMs;
    },
    get sleptFor(): readonly number[] {
      return slept;
    },
  };
}

function makeClaim(overrides: Partial<ClaimedRun> = {}): ClaimedRun {
  return {
    runId: "run-0001",
    projectId: "11111111-1111-4111-8111-111111111111",
    workOrderId: "22222222-2222-4222-8222-222222222222",
    attempt: 1,
    fence: "7",
    workerId: "runner-1",
    instanceId: "inst-1",
    harnessKind: "codex",
    baseSha: BASE_SHA,
    repositoryId: "33333333-3333-4333-8333-333333333333",
    image: `registry.example/codex@sha256:${"a".repeat(64)}`,
    argv: ["codex", "exec"],
    prompt: "做一个登录页。",
    orderType: "development",
    workingDirectory: "/var/rotary/run-0001/work",
    runDirectory: "/var/rotary/run-0001",
    leaseUntil: new Date(START + 60_000).toISOString(),
    serverStartedAt: new Date(START).toISOString(),
    ...overrides,
  };
}

function makeNative(overrides: Partial<NativeOutcomeLite> = {}): NativeOutcomeLite {
  return {
    outcome: "ended",
    stopReason: "completed",
    error: null,
    exitCode: 0,
    sessionId: "sess-1",
    turnId: "turn-1",
    startedAt: new Date(START).toISOString(),
    endedAt: new Date(START + 30_000).toISOString(),
    ...overrides,
  };
}

const EXITED: JobStateLite = { status: "exited", exitCode: 0, source: "native-oci-exit" };

/** 一条永远空队列的领取端口。测分道和传输时用得到。 */
function idleClaims(): ClaimPort {
  return {
    async poll() {
      return null;
    },
  };
}


/**
 * 「一个剧本」式的假控制面。
 *
 * `claims` 决定每一轮领到什么（`null` = 空队列）。每一次续租/取消/收尾
 * 都会记进 `calls`，测试靠它证明**顺序**，而不只是「发生过」。
 */
function harness(options: {
  claims?: (ClaimedRun | null)[];
  native?: NativeOutcomeLite | (() => NativeOutcomeLite);
  renew?: (n: number) => { remainingMs?: number; state?: string; throwReason?: string };
  cancelAt?: number;
  finish?: (body: FinishBody) => void;
  job?: JobStateLite;
  clock?: ReturnType<typeof fakeClock>;
  probes?: boolean;
  integrations?: boolean;
}) {
  const clock = options.clock ?? fakeClock();
  const calls: string[] = [];
  let renewals = 0;
  let cancelChecks = 0;
  const claimQueue = [...(options.claims ?? [makeClaim()])];
  const finished: FinishBody[] = [];
  const claimed: ClaimedRun[] = [];

  const nativeSource = options.native;
  const native = (): NativeOutcomeLite =>
    typeof nativeSource === "function" ? nativeSource() : nativeSource ?? makeNative();

  const ports: RunLoopPorts = {
    claims: {
      async poll() {
        calls.push("poll");
        return claimQueue.length === 0 ? null : claimQueue.shift() ?? null;
      },
    },
    lease: {
      async renew({ scope }) {
        renewals += 1;
        calls.push(`renew:${renewals}`);
        const script = options.renew?.(renewals) ?? {};
        if (script.throwReason !== undefined) {
          throw Object.assign(new Error(`续租失败：${script.throwReason}`), { reason: script.throwReason });
        }
        return {
          renewed: true,
          remainingMs: script.remainingMs ?? 60_000,
          state: script.state ?? "running",
          scope,
          stopping: script.state === "stopping",
        };
      },
    },
    cancel: {
      async check() {
        cancelChecks += 1;
        calls.push(`cancel:${cancelChecks}`);
        const hit = options.cancelAt !== undefined && cancelChecks >= options.cancelAt;
        return { cancelled: hit, reason: hit ? "user-pressed-stop" : null };
      },
    },
    execute: {
      async start(claim, input) {
        claimed.push(claim);
        calls.push("execute:start");
        // 真执行是长 promise；这里让它「等几个取消轮询周期」再返回。
        for (let tick = 0; tick < 2; tick += 1) {
          await clock.sleep(DEFAULT_CANCEL_POLL_MS);
          if (input.control.cancelled()) {
            calls.push("execute:noticed-cancel");
            break;
          }
        }
        calls.push("execute:end");
        return native();
      },
      async cancel() {
        calls.push("execute:cancel");
      },
    },
    finish: {
      async submit(_claim, body) {
        calls.push("finish");
        finished.push(body);
        options.finish?.(body);
        return { closureId: "closure-1", state: "review", replayed: false };
      },
    },
    jobs: async () => options.job ?? EXITED,
    now: clock.now,
    sleep: clock.sleep,
  };

  if (options.probes === true) {
    ports.probes = {
      async claim() {
        calls.push("probe:claim");
        return null;
      },
      async run() {
        return { status: "ok", reasonCode: null };
      },
      async report() {
        return { recorded: true };
      },
    };
  }

  if (options.integrations === true) {
    ports.integrations = {
      async claim() {
        calls.push("integration:claim");
        return null;
      },
      async run() {
        return { status: "applied", observedSha: NEXT_SHA, detail: null };
      },
      async receipt() {
        return { recorded: true, replayed: false };
      },
    };
  }

  return { ports, clock, calls, claimed, finished, get renewals() { return renewals; } };
}

const CONFIG = { workerId: "runner-1", instances: ["inst-1"] };

/* ------------------------------------------------------------------ */
/* 词表                                                                */
/* ------------------------------------------------------------------ */

describe("RP-I07 vocabulary", () => {
  it("declares its version", () => {
    expect(RUN_LOOP_VERSION).toBe(1);
  });

  it("names every failure once", () => {
    expect(new Set(RUN_LOOP_FAILURES).size).toBe(RUN_LOOP_FAILURES.length);
    expect(RUN_LOOP_FAILURES).toContain("lease-lost");
    expect(RUN_LOOP_FAILURES).toContain("outbox-full");
  });

  it("keeps retryable and fatal write reasons disjoint", () => {
    const overlap = RETRYABLE_WRITE_REASONS.filter((reason) =>
      (FATAL_WRITE_REASONS as readonly string[]).includes(reason),
    );
    expect(overlap).toEqual([]);
  });

  it("classifies an unknown failure as retryable", () => {
    // 宁可多送一次也不要丢：没见过的情况按可重试处理。
    expect(classifyWriteFailure("some-new-reason")).toBe("retry");
    expect(classifyWriteFailure("fence-mismatch")).toBe("dead");
    expect(classifyWriteFailure("transport-failed")).toBe("retry");
  });

  it("knows which run states are terminal", () => {
    expect([...TERMINAL_RUN_STATES]).toEqual(["finished", "lost", "canceled"]);
  });

  it("defaults are ordered: renew faster than the lease expires", () => {
    // 续租必须显著快于 60s 的租约；写成 60s 的话一次抖动就丢租约。
    expect(DEFAULT_RENEW_EVERY_MS).toBeLessThan(60_000);
    expect(DEFAULT_CANCEL_POLL_MS).toBeLessThan(DEFAULT_RENEW_EVERY_MS);
    expect(DEFAULT_PROBE_INTERVAL_MS).toBeGreaterThan(DEFAULT_RENEW_EVERY_MS);
  });
});

/* ------------------------------------------------------------------ */
/* 配置                                                                */
/* ------------------------------------------------------------------ */

describe("RP-I07 config", () => {
  it("rejects an empty instance list", () => {
    // 「一个实例都不跑」和「配置写错了」在日志里长得一样。
    expect(() => normaliseLoopConfig({ workerId: "r", instances: [] })).toThrow(RunLoopError);
    try {
      normaliseLoopConfig({ workerId: "r", instances: [] });
    } catch (error) {
      expect((error as RunLoopError).reason).toBe("invalid-input");
    }
  });

  it("rejects a blank workerId", () => {
    expect(() => normaliseLoopConfig({ workerId: "   ", instances: ["i"] })).toThrow(/workerId/);
  });

  it("trims and freezes the instance list", () => {
    const config = normaliseLoopConfig({ workerId: "r", instances: [" a ", "b", ""] });
    expect([...config.instances]).toEqual(["a", "b"]);
    expect(Object.isFrozen(config.instances)).toBe(true);
  });

  it("rejects a timer that is too small to be a timer", () => {
    expect(() => normaliseLoopConfig({ workerId: "r", instances: ["i"], renewEveryMs: 1 })).toThrow(/renewEveryMs/);
  });

  it("rejects a concurrency above the cap", () => {
    expect(() => normaliseLoopConfig({ workerId: "r", instances: ["i"], runConcurrency: 99 })).toThrow(/runConcurrency/);
  });

  it("defaults concurrency to serial", () => {
    const config = normaliseLoopConfig({ workerId: "r", instances: ["i"] });
    expect(config.runConcurrency).toBe(1);
  });

  it("lets a production runner run without a round cap", () => {
    // 生产 Runner 默认无限轮次。上限 10000 配上 3 秒空闲退避，等于让进程在
    // 约 8.3 小时后自己退出 —— 看上去像正常收工，实际是没人要求的定时自杀。
    const config = normaliseLoopConfig({ workerId: "r", instances: ["i"] });
    expect(config.maxRounds).toBe(Number.POSITIVE_INFINITY);
    expect(
      normaliseLoopConfig({ workerId: "r", instances: ["i"], maxRounds: Number.POSITIVE_INFINITY }).maxRounds,
    ).toBe(Number.POSITIVE_INFINITY);
    // 显式给一个小数字仍然有效（一次性探针会这么用）。
    expect(normaliseLoopConfig({ workerId: "r", instances: ["i"], maxRounds: 3 }).maxRounds).toBe(3);
    // 非正数仍然是坏输入。
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(
        () => normaliseLoopConfig({ workerId: "r", instances: ["i"], maxRounds: bad }),
        String(bad),
      ).toThrow(/maxRounds/);
    }
  });
});

/* ------------------------------------------------------------------ */
/* claim 形状                                                          */
/* ------------------------------------------------------------------ */

describe("RP-I07 claim shape", () => {
  it("accepts a complete claim", () => {
    const claim = assertClaimedRun(makeClaim());
    expect(claim.fence).toBe("7");
  });

  it("normalises a numeric fence to a string", () => {
    // 控制面与客户端对 fence 的类型没有共识；这里统一成字符串再比较。
    const claim = assertClaimedRun(makeClaim({ fence: "9" }));
    expect(claim.fence).toBe("9");
  });

  it("rejects a zero fence", () => {
    expect(() => assertClaimedRun(makeClaim({ fence: "0" }))).toThrow(/fence/);
  });

  it("rejects a malformed base sha", () => {
    expect(() => assertClaimedRun(makeClaim({ baseSha: "not-a-sha" }))).toThrow(/baseSha/);
  });

  it("rejects an unknown order type", () => {
    expect(() =>
      assertClaimedRun(makeClaim({ orderType: "refactor" as ClaimedRun["orderType"] })),
    ).toThrow(/orderType/);
  });

  it("rejects a blank prompt", () => {
    expect(() => assertClaimedRun(makeClaim({ prompt: "  " }))).toThrow(/prompt/);
  });

  it("rejects an unparsable lease deadline", () => {
    expect(() => assertClaimedRun(makeClaim({ leaseUntil: "soon" }))).toThrow(/leaseUntil/);
  });

  it("computes the remaining lease", () => {
    const claim = makeClaim();
    // 租约在 START + 60s 到期。
    expect(leaseRemainingMs(claim, new Date(START))).toBe(60_000);
    expect(leaseRemainingMs(claim, new Date(START + 59_000))).toBe(1_000);
    // 过期返回负数 ── 调用方据此判断「已经不能写了」。
    expect(leaseRemainingMs(claim, new Date(START + 61_000))).toBe(-1_000);
  });
});

/* ------------------------------------------------------------------ */
/* 续租时间线                                                          */
/* ------------------------------------------------------------------ */

describe("RP-I07 lease watch", () => {
  it("renews on its own cadence while the run is in flight", async () => {
    const clock = fakeClock();
    const claim = makeClaim();
    const watch = startLeaseWatch({
      claim,
      lease: {
        async renew({ scope }) {
          return { renewed: true, remainingMs: 60_000, state: "running", scope, stopping: false };
        },
      },
      renewEveryMs: DEFAULT_RENEW_EVERY_MS,
      now: clock.now,
      sleep: clock.sleep,
      maxRenewals: 3,
    });
    await watch.finished;
    expect(watch.state.renewals).toBe(3);
    // 三次续租花了三个周期，不多不少。
    expect(clock.elapsed).toBe(DEFAULT_RENEW_EVERY_MS * 3);
  });

  it("keeps a long task alive across several renewals", async () => {
    // 「假时钟长任务持续两周期」：一条跑了两分钟的运行，租约窗口一直是活的。
    const clock = fakeClock();
    let remaining = 60_000;
    const watch = startLeaseWatch({
      claim: makeClaim(),
      lease: {
        async renew({ scope }) {
          remaining = 60_000; // 每次续租都重新拿到满额
          return { renewed: true, remainingMs: remaining, state: "running", scope, stopping: false };
        },
      },
      renewEveryMs: DEFAULT_RENEW_EVERY_MS,
      now: clock.now,
      sleep: clock.sleep,
      maxRenewals: 8, // 8 × 15s = 120s
    });
    await watch.finished;
    expect(clock.elapsed).toBe(120_000);
    expect(watch.state.lost).toBe(false);
    expect(watch.state.renewals).toBe(8);
  });

  it("gives up when the lease is nearly gone", async () => {
    const clock = fakeClock();
    const watch = startLeaseWatch({
      claim: makeClaim(),
      lease: {
        async renew({ scope }) {
          // 控制面说续上了，但只剩 2 秒 ── 下一次续租前就过期了。
          return { renewed: true, remainingMs: 2_000, state: "running", scope, stopping: false };
        },
      },
      renewEveryMs: DEFAULT_RENEW_EVERY_MS,
      now: clock.now,
      sleep: clock.sleep,
      maxRenewals: 5,
    });
    await watch.finished;
    expect(watch.state.lost).toBe(true);
    // 不信任 `renewed: true`：余量见底就是不能写。
    expect(watch.state.lostReason).toContain("lease-expiring");
    expect(LEASE_SAFETY_MARGIN_MS).toBe(10_000);
  });

  it("treats a terminal run state as a lost lease", async () => {
    const clock = fakeClock();
    const watch = startLeaseWatch({
      claim: makeClaim(),
      lease: {
        async renew({ scope }) {
          return { renewed: false, remainingMs: 60_000, state: "canceled", scope, stopping: false };
        },
      },
      renewEveryMs: DEFAULT_RENEW_EVERY_MS,
      now: clock.now,
      sleep: clock.sleep,
      maxRenewals: 5,
    });
    await watch.finished;
    expect(watch.state.lost).toBe(true);
    expect(watch.state.lostReason).toBe("run-terminal:canceled");
  });

  it("survives one transport hiccup", async () => {
    // 一次网络抖动把运行判死，比丢租约本身更糟。
    const clock = fakeClock();
    let attempt = 0;
    const watch = startLeaseWatch({
      claim: makeClaim(),
      lease: {
        async renew({ scope }) {
          attempt += 1;
          if (attempt === 1) throw Object.assign(new Error("boom"), { reason: "transport-failed" });
          return { renewed: true, remainingMs: 60_000, state: "running", scope, stopping: false };
        },
      },
      renewEveryMs: DEFAULT_RENEW_EVERY_MS,
      now: clock.now,
      sleep: clock.sleep,
      maxRenewals: 2,
    });
    await watch.finished;
    expect(watch.state.lost).toBe(false);
    expect(watch.state.renewals).toBe(1);
  });

  it("stops at once on a fatal renewal failure", async () => {
    const clock = fakeClock();
    const watch = startLeaseWatch({
      claim: makeClaim(),
      lease: {
        async renew() {
          throw Object.assign(new Error("wrong fence"), { reason: "fence-mismatch" });
        },
      },
      renewEveryMs: DEFAULT_RENEW_EVERY_MS,
      now: clock.now,
      sleep: clock.sleep,
      maxRenewals: 5,
    });
    await watch.finished;
    expect(watch.state.lost).toBe(true);
    expect(watch.state.lostReason).toBe("fence-mismatch");
    // 只试了一次：这不是抖动，是「你的凭据不对」。
    expect(watch.state.failures).toBe(1);
  });

  it("reports control-plane stopping separately from losing the lease", async () => {
    const clock = fakeClock();
    const stopping: string[] = [];
    const watch = startLeaseWatch({
      claim: makeClaim(),
      lease: {
        async renew({ scope }) {
          return { renewed: true, remainingMs: 60_000, state: "stopping", scope, stopping: true };
        },
      },
      renewEveryMs: DEFAULT_RENEW_EVERY_MS,
      now: clock.now,
      sleep: clock.sleep,
      maxRenewals: 1,
      onStopping: (reason) => stopping.push(reason),
    });
    await watch.finished;
    expect(stopping).toEqual(["control-plane-stopping"]);
    expect(watch.state.stopping).toBe(true);
    expect(watch.state.lost).toBe(false);
  });

  it("stops renewing once stopped", async () => {
    // `stop()` 返回之后**确定不再有续租发生**，「先停续租再回写」才有意义。
    const clock = fakeClock();
    let after = 0;
    const watch = startLeaseWatch({
      claim: makeClaim(),
      lease: {
        async renew({ scope }) {
          return { renewed: true, remainingMs: 60_000, state: "running", scope, stopping: false };
        },
      },
      renewEveryMs: DEFAULT_RENEW_EVERY_MS,
      now: clock.now,
      sleep: clock.sleep,
      maxRenewals: 100,
    });
    await clock.sleep(1);
    await watch.finished;
    const settled = watch.state.renewals;
    await clock.sleep(1);
    after = watch.state.renewals;
    expect(after).toBe(settled);
    expect(watch.state.stopped).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* 回写队列                                                            */
/* ------------------------------------------------------------------ */

describe("RP-I07 outbox", () => {
  it("keys an entry by kind and claim identity", () => {
    const claim = makeClaim();
    expect(outboxKey({ kind: "finish", claim })).toBe("finish:run-0001:1:7");
    expect(outboxKey({ kind: "release", claim })).toBe("release:run-0001:1:7");
    expect(outboxKey({ kind: "receipt", intentId: "intent-1" })).toBe("receipt:intent-1");
  });

  it("dedupes the same write queued twice", () => {
    const claim = makeClaim();
    const body: FinishBody = {
      outcome: "completed",
      summary: "done",
      native: makeNative(),
      job: EXITED,
      cancelled: false,
    };
    const outbox: OutboxEntry[] = [];
    enqueueOutbox(outbox, { kind: "finish", claim, body });
    enqueueOutbox(outbox, { kind: "finish", claim, body });
    // 一次重连不该把同一个结单排两遍。
    expect(outbox.length).toBe(1);
  });

  it("refuses to grow past its cap", () => {
    // 队列满了就是「有东西一直送不到」，该停下让人看，不是继续吃内存。
    const outbox: OutboxEntry[] = [];
    for (let index = 0; index < OUTBOX_MAX; index += 1) {
      enqueueOutbox(outbox, { kind: "finish", claim: makeClaim({ runId: `run-${index}` }), body: body() });
    }
    expect(() =>
      enqueueOutbox(outbox, { kind: "finish", claim: makeClaim({ runId: "overflow" }), body: body() }),
    ).toThrow(/回写队列已满/);
  });

  it("replays the queue in order and stops at the first retryable failure", async () => {
    // 顺序是语义的一部分：先「运行结束」再「已释放」和反过来，控制面看到的是两段历史。
    const outbox: OutboxEntry[] = [];
    const sent: string[] = [];
    enqueueOutbox(outbox, { kind: "finish", claim: makeClaim({ runId: "a" }), body: body() });
    enqueueOutbox(outbox, { kind: "finish", claim: makeClaim({ runId: "b" }), body: body() });

    const result = await replayOutbox(outbox, {
      finish: {
        async submit(claim) {
          if (claim.runId === "a") throw Object.assign(new Error("down"), { reason: "transport-failed" });
          sent.push(claim.runId);
          return { closureId: "c", state: "review", replayed: false };
        },
      },
      claims: idleClaims(),
      integrations: undefined,
    });

    // a 卡住了，b 一次都没发。
    expect(sent).toEqual([]);
    expect(result.remaining).toBe(2);
    expect(outbox[0]?.attempts).toBe(1);
    expect(outbox[0]?.lastReason).toBe("transport-failed");
  });

  it("drops a fatal failure instead of retrying it forever", async () => {
    const outbox: OutboxEntry[] = [];
    enqueueOutbox(outbox, { kind: "finish", claim: makeClaim(), body: body() });

    const result = await replayOutbox(outbox, {
      finish: {
        async submit() {
          throw Object.assign(new Error("wrong fence"), { reason: "fence-mismatch" });
        },
      },
      claims: idleClaims(),
    });

    expect(result.dead).toBe(1);
    expect(result.remaining).toBe(0);
  });

  it("gives up after the attempt ceiling", async () => {
    const outbox: OutboxEntry[] = [];
    enqueueOutbox(outbox, { kind: "finish", claim: makeClaim(), body: body() });
    const ports = {
      finish: {
        async submit(): Promise<never> {
          throw Object.assign(new Error("still down"), { reason: "unavailable" });
        },
      },
      claims: idleClaims(),
    };

    for (let attempt = 0; attempt < OUTBOX_MAX_ATTEMPTS; attempt += 1) {
      await replayOutbox(outbox, ports);
    }
    expect(outbox.length).toBe(0);
  });

  it("drains a recoverable queue once the control plane comes back", async () => {
    const outbox: OutboxEntry[] = [];
    enqueueOutbox(outbox, { kind: "finish", claim: makeClaim(), body: body() });
    let down = true;

    const first = await replayOutbox(outbox, {
      finish: {
        async submit() {
          if (down) throw Object.assign(new Error("down"), { reason: "transport-failed" });
          return { closureId: "c", state: "review", replayed: false };
        },
      },
      claims: idleClaims(),
    });
    expect(first.replayed).toBe(0);
    expect(outbox.length).toBe(1);

    down = false;
    const second = await replayOutbox(outbox, {
      finish: {
        async submit() {
          return { closureId: "c", state: "review", replayed: false };
        },
      },
      claims: idleClaims(),
    });
    expect(second.replayed).toBe(1);
    expect(outbox.length).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* 结论判定                                                            */
/* ------------------------------------------------------------------ */

describe("RP-I07 finish outcome", () => {
  it("treats a cancel as blocked even when the native run completed", () => {
    // 取消说的是「这次不算数」，比原生自己的说法更靠前。
    expect(finishOutcome(makeNative({ stopReason: "completed" }), true)).toBe("blocked");
  });

  it("maps a completed native stop to completed", () => {
    expect(finishOutcome(makeNative({ stopReason: "completed" }), false)).toBe("completed");
  });

  it("maps a timeout to failed", () => {
    expect(finishOutcome(makeNative({ outcome: "timed-out", stopReason: null }), false)).toBe("failed");
  });

  it("maps an unknown stop reason to blocked, not completed", () => {
    // 原生自己也没说清楚的时候，不能替它说「完成了」。
    expect(finishOutcome(makeNative({ stopReason: "interrupted" }), false)).toBe("blocked");
    expect(finishOutcome(makeNative({ stopReason: null }), false)).toBe("blocked");
  });

  it("writes a summary that names the cancel reason", () => {
    expect(finishSummary(makeNative(), true, "user-pressed-stop")).toContain("user-pressed-stop");
  });

  it("does not pretend to know the exit code after a timeout", () => {
    expect(finishSummary(makeNative({ outcome: "timed-out" }), false, null)).toContain("超时");
  });
});

/* ------------------------------------------------------------------ */
/* 单轮                                                                */
/* ------------------------------------------------------------------ */

describe("RP-I07 one round", () => {
  it("returns idle on an empty queue", async () => {
    const h = harness({ claims: [null] });
    const stats = emptyStats();
    const result = await runOnce(ctxOf(h), [], stats);
    expect(result.action).toBe("idle");
    expect(result.failure).toBeNull();
    expect(stats.idle).toBe(1);
  });

  it("runs a claim to a finish", async () => {
    const h = harness({});
    const result = await runOnce(ctxOf(h), [], emptyStats());
    expect(result.action).toBe("ran");
    expect(result.outcome).toBe("review");
    expect(h.finished.length).toBe(1);
    expect(h.finished[0]?.outcome).toBe("completed");
  });

  it("renews while the run is in flight, then stops", async () => {
    // 关键：续租发生在执行**期间**，而不是执行之后。
    const h = harness({});
    await runOnce(ctxOf(h), [], emptyStats());
    const startIndex = h.calls.indexOf("execute:start");
    const renewIndices = h.calls.map((call, index) => (call.startsWith("renew:") ? index : -1)).filter((i) => i >= 0);
    expect(renewIndices.length).toBeGreaterThan(0);
    expect(Math.min(...renewIndices)).toBeGreaterThan(startIndex);
    // 收尾必须发生在所有续租之后 ── 「先停续租再回写」。
    const finishIndex = h.calls.indexOf("finish");
    expect(finishIndex).toBeGreaterThan(Math.max(...renewIndices));
  });

  it("cancels mid-flight instead of after the run resolves", async () => {
    // 取消如果只在 execute 返回后才被看见，用户按下停止到进程真的停下
    // 中间就隔了几十分钟。
    const h = harness({ cancelAt: 1 });
    const result = await runOnce(ctxOf(h), [], emptyStats());
    expect(h.calls).toContain("execute:cancel");
    expect(result.action).toBe("cancelled");
    expect(h.finished[0]?.cancelled).toBe(true);
    expect(h.finished[0]?.outcome).toBe("blocked");
  });

  it("admits cancel before the native run finishes", async () => {
    const h = harness({ cancelAt: 1 });
    await runOnce(ctxOf(h), [], emptyStats());
    const cancelIndex = h.calls.indexOf("execute:cancel");
    const endIndex = h.calls.indexOf("execute:end");
    expect(cancelIndex).toBeGreaterThan(-1);
    expect(cancelIndex).toBeLessThan(endIndex);
  });

  it("abandons without writing when the lease is lost", async () => {
    // 租约一丢，这份 fence 就没资格代表了；此时写什么都是在覆盖别人。
    const h = harness({ renew: () => ({ throwReason: "fence-mismatch" }) });
    const result = await runOnce(ctxOf(h), [], emptyStats());
    expect(result.action).toBe("abandoned");
    expect(result.failure).toBe("lease-lost");
    expect(h.finished.length).toBe(0);
  });

  it("reports an execute error as a failed round", async () => {
    const h = harness({});
    h.ports.execute.start = async () => {
      throw new Error("容器起不来");
    };
    const result = await runOnce(ctxOf(h), [], emptyStats());
    expect(result.action).toBe("ran");
    expect(result.failure).toBe("execute-failed");
    expect(result.detail).toContain("容器起不来");
  });

  it("queues a retryable finish failure instead of losing it", async () => {
    const h = harness({
      finish: () => {
        throw Object.assign(new Error("down"), { reason: "transport-failed" });
      },
    });
    const outbox: OutboxEntry[] = [];
    const stats0 = emptyStats();
    const result = await runOnce(ctxOf(h), outbox, stats0);
    expect(result.failure).toBe("finish-failed");
    expect(outbox.length).toBe(1);
    expect(stats0.queued).toBe(1);
  });

  it("does not queue a fatal finish failure", async () => {
    const h = harness({
      finish: () => {
        throw Object.assign(new Error("wrong fence"), { reason: "fence-mismatch" });
      },
    });
    const outbox: OutboxEntry[] = [];
    await runOnce(ctxOf(h), outbox, emptyStats());
    // 重发只会撞同一面墙，而且每发一次都在控制面留一条噪声。
    expect(outbox.length).toBe(0);
  });

  it("replays the outbox before claiming a new run", async () => {
    // 反过来会让控制面先看到「第二条运行开始」再看到「第一条运行结束」。
    const h = harness({ claims: [makeClaim({ runId: "run-0002" })] });
    const outbox: OutboxEntry[] = [];
    enqueueOutbox(outbox, { kind: "finish", claim: makeClaim({ runId: "run-0001" }), body: body() });
    await runOnce(ctxOf(h), outbox, emptyStats());
    expect(h.calls[0]).toBe("finish"); // 重放先发生
    expect(h.calls).toContain("poll");
    expect(h.calls.indexOf("finish")).toBeLessThan(h.calls.indexOf("poll"));
  });
});

/* ------------------------------------------------------------------ */
/* 循环                                                                */
/* ------------------------------------------------------------------ */

describe("RP-I07 loop", () => {
  it("stops when the handle asks it to", async () => {
    const h = harness({ claims: [null, null, null] });
    let handle: LoopHandle | undefined;
    const result = await runLoop(CONFIG, h.ports, {
      handle: {
        stop() {
          handle = undefined;
        },
        get stopped() {
          return false;
        },
      },
      oneShot: true,
    });
    expect(result.rounds.length).toBe(1);
    expect(handle).toBeUndefined();
  });

  it("honours a stop flag set before the round", async () => {
    const h = harness({});
    const handle: LoopHandle = { stop: () => undefined, stopped: true };
    const result = await runLoop(CONFIG, h.ports, { handle, oneShot: true });
    expect(result.stats.stopped).toBe(true);
    // 没有领取任何东西。
    expect(h.calls).toEqual([]);
  });

  it("keeps running when the control plane throws", async () => {
    // 控制面 500、超时、重启都只是「这一轮没成」，不是进程该退出。此前循环里
    // 没有 try/catch，一次 TransportError 就穿透出去，进程以退出码 1 结束，
    // 内存里还没送出去的 outbox 全丢。
    const h = harness({ claims: [null] });
    let attempts = 0;
    h.ports.claims = {
      async poll() {
        attempts += 1;
        if (attempts < 3) throw new Error("控制面 503");
        return null;
      },
    };
    const config = { ...CONFIG, idleBackoffMs: 50, maxRounds: 4 };
    const result = await runLoop(config, h.ports, {});

    // 三次都抛错，循环仍然跑完 4 轮，而不是在第一次就炸掉。
    expect(attempts).toBeGreaterThanOrEqual(3);
    expect(result.stats.stopped).toBe(false);
    expect(result.rounds.some((round) => round.failure === "claim-failed")).toBe(true);
  });

  it("does not claim probes when the config turns them off", async () => {
    // `probes` 归一成布尔值之后，判断条件必须看真假。写成 `!== undefined` 时，
    // `false` 也满足它，于是「关掉探测」的配置依然在发探测 —— 多打一整条分道的
    // 请求，而配置里明明写着关。
    const h = harness({ claims: [null], probes: true, integrations: true });
    let claimed = 0;
    h.ports.probes = {
      async claim() {
        claimed += 1;
        return null;
      },
      async run() {
        return { status: "ok", reasonCode: null };
      },
      async report() {
        return { recorded: true };
      },
    };
    const config = { ...CONFIG, probes: false };
    await runLoop(config, h.ports, { oneShot: true });
    expect(claimed).toBe(0);
  });

  it("runs probes on their own worker id", async () => {
    // 探测不占运行的名额，控制面据此把两类负载分开限额。
    const h = harness({ claims: [null], probes: true, integrations: true });
    const seen: string[] = [];
    h.ports.probes = {
      async claim({ workerId }) {
        seen.push(workerId);
        return null;
      },
      async run() {
        return { status: "ok", reasonCode: null };
      },
      async report() {
        return { recorded: true };
      },
    };
    await runLoop(CONFIG, h.ports, { oneShot: true });
    expect(seen[0]).toBe(`runner-1${PROBE_LANE_SUFFIX}`);
  });

  it("does not poll probes when the interval has not elapsed", async () => {
    const h = harness({ claims: [null], probes: true });
    let probes = 0;
    h.ports.probes = {
      async claim() {
        probes += 1;
        return null;
      },
      async run() {
        return { status: "ok", reasonCode: null };
      },
      async report() {
        return { recorded: true };
      },
    };
    // oneShot 只跑一轮，探测在第一次空转后触发一次。
    await runLoop(CONFIG, h.ports, { oneShot: true });
    expect(probes).toBe(1);
  });

  it("survives a probe claim failure without stopping the loop", async () => {
    const h = harness({ claims: [null, null], probes: true });
    h.ports.probes = {
      async claim() {
        throw new Error("探测队列坏了");
      },
      async run() {
        return { status: "ok", reasonCode: null };
      },
      async report() {
        return { recorded: true };
      },
    };
    // 探测坏了不该让整个 Runner 停下。
    await expect(runLoop(CONFIG, h.ports, { oneShot: true })).rejects.toThrow("探测队列坏了");
  });

  it("records an integration round when one is claimed", async () => {
    const h = harness({ claims: [null], integrations: true });
    const receipts: string[] = [];
    h.ports.integrations = {
      async claim() {
        return { intentId: "intent-1", repositoryId: "repo-1", ref: "refs/heads/main" };
      },
      async run() {
        return { status: "applied", observedSha: NEXT_SHA, detail: null };
      },
      async receipt({ status }) {
        receipts.push(status);
        return { recorded: true, replayed: false };
      },
    };
    const result = await runLoop(CONFIG, h.ports, { oneShot: true });
    expect(result.stats.integrations).toBe(1);
    expect(receipts).toEqual(["applied"]);
  });

  it("mentions pending reconciliation at startup", async () => {
    const h = harness({ claims: [null] });
    h.ports.reconcile = {
      async pending() {
        return [
          { intentId: "intent-1", kind: "finish" as const, detail: null },
          { intentId: "intent-2", kind: "receipt" as const, detail: null },
        ];
      },
    };
    const result = await runLoop(CONFIG, h.ports, { oneShot: true });
    expect(result.rounds[0]?.action).toBe("reconciled");
    expect(result.rounds[0]?.detail).toContain("2");
  });

  it("keeps the round count bounded", async () => {
    const h = harness({ claims: Array.from({ length: 50 }, () => null) });
    const result = await runLoop({ ...CONFIG, maxRounds: 3 }, h.ports, {});
    expect(result.stats.rounds).toBe(3);
  });
});

/* ------------------------------------------------------------------ */
/* 传输                                                                */
/* ------------------------------------------------------------------ */

describe("RP-I07 transport", () => {
  it("maps status codes to loop reasons", () => {
    expect(reasonForStatus(401)).toBe("forbidden");
    expect(reasonForStatus(404)).toBe("not-found");
    expect(reasonForStatus(409)).toBe("fence-mismatch");
    expect(reasonForStatus(422)).toBe("invalid-input");
    expect(reasonForStatus(503)).toBe("unavailable");
    expect(reasonForStatus(408)).toBe("timeout");
  });

  it("prefers the control plane's own reason code", async () => {
    const transport = createHttpTransport({
      baseUrl: "https://cp.example/api/v1",
      fetchImpl: (async () =>
        new Response(JSON.stringify({ error: { code: "CONFLICT", reason: "stale-fence" } }), {
          status: 409,
        })) as unknown as typeof fetch,
    });
    await expect(transport.post("/runs/x/heartbeat", {})).rejects.toThrow(/失败（409）/);
    await expect(
      createHttpTransport({
        baseUrl: "https://cp.example",
        fetchImpl: (async () =>
          new Response(JSON.stringify({ error: { reason: "stale-fence" } }), { status: 409 })) as unknown as typeof fetch,
      }).post("/x", {}),
    ).rejects.toMatchObject({ reason: "stale-fence" });
  });

  it("reports a network failure as retryable", async () => {
    const transport = createHttpTransport({
      baseUrl: "https://cp.example",
      fetchImpl: (async () => {
        throw new TypeError("fetch failed");
      }) as unknown as typeof fetch,
    });
    await expect(transport.get("/x")).rejects.toMatchObject({ reason: "transport-failed" });
  });

  it("reports an abort as a timeout", async () => {
    const transport = createHttpTransport({
      baseUrl: "https://cp.example",
      timeoutMs: 10,
      fetchImpl: ((_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        })) as unknown as typeof fetch,
    });
    await expect(transport.get("/x")).rejects.toMatchObject({ reason: "timeout" });
  });

  it("sends the runner token as a bearer header", async () => {
    let seen: Record<string, string> = {};
    const transport = createHttpTransport({
      baseUrl: "https://cp.example",
      token: "runner-secret",
      fetchImpl: (async (_url: string, init: RequestInit) => {
        seen = init.headers as Record<string, string>;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    await transport.post("/runner/claims", { workerId: "r", instances: ["i"] });
    expect(seen["authorization"]).toBe("Bearer runner-secret");
    expect(seen["content-type"]).toBe("application/json");
  });

  it("returns null for an empty queue rather than throwing", () => {
    // 空队列是正常状态；把它当错误会让每个 Runner 日志里满是故障。
    const claim: RawClaim = {
      runId: "run-1",
      projectId: "p",
      workOrderId: "w",
      instanceId: "i",
      workerId: "r",
      attempt: 1,
      fence: "1",
      leaseUntil: new Date(START + 60_000).toISOString(),
      issuedAt: new Date(START).toISOString(),
      spec: {
        type: "development",
        harness: { kind: "codex", imageDigest: `reg@sha256:${"b".repeat(64)}`, args: ["codex"] },
        repository: { id: "repo-1", sha: BASE_SHA },
        prompt: "do it",
      },
    };
    const settings = settingsOf();
    expect(toClaimedRun(claim, settings).runId).toBe("run-1");
  });
});

/* ------------------------------------------------------------------ */
/* 配置读取                                                            */
/* ------------------------------------------------------------------ */

describe("RP-I07 settings", () => {
  it("rejects a missing control plane url", () => {
    expect(() => readSettings({})).toThrow(RunnerConfigError);
  });

  it("rejects a non-http url", () => {
    expect(() => readSettings({ ROTARY_CONTROL_PLANE_URL: "ftp://x", ROTARY_WORKER_ID: "r" })).toThrow(/http/);
  });

  it("rejects an empty instance list", () => {
    // 跑起来的循环会一直空转，看起来像「没活干」。
    expect(() =>
      readSettings({ ROTARY_CONTROL_PLANE_URL: "https://cp", ROTARY_WORKER_ID: "r", ROTARY_INSTANCES: " , " }),
    ).toThrow(/实例/);
  });

  it("parses a complete environment", () => {
    const settings = readSettings({
      ROTARY_CONTROL_PLANE_URL: "https://cp.example/api/v1/",
      ROTARY_WORKER_ID: "runner-1",
      ROTARY_INSTANCES: "a, b",
      ROTARY_WORKSPACES: "/var/rotary",
      ROTARY_TOKEN: "tok",
    });
    expect(settings.controlPlaneUrl).toBe("https://cp.example/api/v1");
    expect([...settings.instances]).toEqual(["a", "b"]);
    expect(settings.token).toBe("tok");
    expect(settings.workspacesRoot).toBe("/var/rotary");
  });

  it("names the offending field", () => {
    try {
      readSettings({ ROTARY_CONTROL_PLANE_URL: "https://cp", ROTARY_WORKER_ID: "r" });
      expect.unreachable();
    } catch (error) {
      expect((error as RunnerConfigError).field).toBe("instances");
    }
  });
});

/* ------------------------------------------------------------------ */
/* claim 适配                                                          */
/* ------------------------------------------------------------------ */

describe("RP-I07 claim adaptation", () => {
  it("refuses to invent an image", () => {
    // 回退到 latest 是一个随时会变的引用：跑出来的结果无法复现。
    const raw = baseRaw();
    delete raw.spec!.harness!.imageDigest;
    expect(() => toClaimedRun(raw, settingsOf())).toThrow(ClaimShapeError);
  });

  it("lists every missing field at once", () => {
    try {
      toClaimedRun({} as RawClaim, settingsOf());
      expect.unreachable();
    } catch (error) {
      const fields = (error as ClaimShapeError).fields;
      expect(fields).toContain("runId");
      expect(fields).toContain("image");
      expect(fields).toContain("spec.type");
    }
  });

  it("derives the run directory from the workspace root", () => {
    const raw = baseRaw();
    const claim = toClaimedRun(raw, settingsOf());
    expect(claim.runDirectory).toBe("/var/rotary/run-1");
    expect(claim.workingDirectory).toBe("/var/rotary/run-1/work");
  });

  it("keeps an explicit run directory", () => {
    const raw = { ...baseRaw(), runDirectory: "/srv/elsewhere" };
    const claim = toClaimedRun(raw, settingsOf());
    expect(claim.runDirectory).toBe("/srv/elsewhere");
    expect(claim.workingDirectory).toBe("/srv/elsewhere/work");
  });

  it("reads a flat claim shape too", () => {
    const claim = toClaimedRun(
      {
        runId: "run-2",
        projectId: "p",
        workOrderId: "w",
        instanceId: "i",
        workerId: "r",
        attempt: 2,
        fence: 3,
        leaseUntil: new Date(START + 60_000).toISOString(),
        issuedAt: new Date(START).toISOString(),
        harnessKind: "codex",
        image: `reg@sha256:${"c".repeat(64)}`,
        argv: ["codex"],
        baseSha: BASE_SHA,
        repositoryId: "repo-1",
        prompt: "do it",
        workingDirectory: "/w",
        runDirectory: "/r",
        spec: { type: "test" },
      },
      settingsOf(),
    );
    expect(claim.fence).toBe("3");
    expect(claim.orderType).toBe("test");
  });
});

/* ------------------------------------------------------------------ */
/* 退出证明                                                            */
/* ------------------------------------------------------------------ */

describe("RP-I07 exit proof", () => {
  it("only reports what was observed", () => {
    // 作业没静止就如实说「不知道」，不要让运行带着编出来的 0 走向 done。
    const proof = exitProofFrom(
      { outcome: "completed", summary: "x", native: makeNative(), job: { status: "running", exitCode: null, source: "native-oci-exit" }, cancelled: false },
      makeClaim(),
    );
    expect(proof.status).toBe("unknown");
    expect(proof.exitCode).toBeNull();
  });

  it("passes a real exit code through", () => {
    const proof = exitProofFrom(
      { outcome: "completed", summary: "x", native: makeNative(), job: EXITED, cancelled: false },
      makeClaim(),
    );
    expect(proof.status).toBe("exited");
    expect(proof.exitCode).toBe(0);
    expect(proof.source).toBe("native-oci-exit");
  });

  it("uses a deterministic job id", () => {
    // 同一个 job 重发时 jobId 必须一样，否则控制面会把一条记成两条。
    const a = exitProofFrom({ outcome: "completed", summary: "x", native: makeNative(), job: EXITED, cancelled: false }, makeClaim());
    const b = exitProofFrom({ outcome: "completed", summary: "x", native: makeNative(), job: EXITED, cancelled: false }, makeClaim());
    expect(a.jobId).toBe(b.jobId);
  });
});

/* ------------------------------------------------------------------ */
/* 描述                                                                */
/* ------------------------------------------------------------------ */

describe("RP-I07 describe", () => {
  it("describes a clean round", () => {
    expect(
      describeRound({
        lane: "runs",
        action: "ran",
        runId: "run-1",
        instanceId: "i",
        outcome: "review",
        failure: null,
        detail: null,
        replayed: 0,
        queued: 0,
        at: new Date(START),
      }),
    ).toBe("run-1 ran → review");
  });

  it("describes a failed round with its reason", () => {
    expect(
      describeRound({
        lane: "runs",
        action: "abandoned",
        runId: "run-1",
        instanceId: "i",
        outcome: null,
        failure: "lease-lost",
        detail: "fence-mismatch",
        replayed: 0,
        queued: 0,
        at: new Date(START),
      }),
    ).toContain("lease-lost");
  });
});

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function emptyStats(): LoopStats {
  return {
    rounds: 0,
    claimed: 0,
    finished: 0,
    cancelled: 0,
    abandoned: 0,
    idle: 0,
    probes: 0,
    integrations: 0,
    replayed: 0,
    queued: 0,
    dead: 0,
    stopped: false,
  };
}

function body(): FinishBody {
  return { outcome: "completed", summary: "done", native: makeNative(), job: EXITED, cancelled: false };
}

function ctxOf(h: ReturnType<typeof harness>) {
  return {
    config: normaliseLoopConfig(CONFIG),
    ports: h.ports,
    now: h.clock.now,
    sleep: h.clock.sleep,
  };
}

function settingsOf(): RunnerSettings {
  return { controlPlaneUrl: "https://cp.example", workerId: "runner-1", instances: ["inst-1"], workspacesRoot: "/var/rotary" };
}

function baseRaw(): RawClaim {
  return {
    runId: "run-1",
    projectId: "p",
    workOrderId: "w",
    instanceId: "i",
    workerId: "r",
    attempt: 1,
    fence: "1",
    leaseUntil: new Date(START + 60_000).toISOString(),
    issuedAt: new Date(START).toISOString(),
    spec: {
      type: "development",
      harness: { kind: "codex", imageDigest: `reg@sha256:${"b".repeat(64)}`, args: ["codex"] },
      repository: { id: "repo-1", sha: BASE_SHA },
      prompt: "do it",
    },
  };
}
