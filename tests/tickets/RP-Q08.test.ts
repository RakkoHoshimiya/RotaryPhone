import { describe, expect, it } from "vitest";

import {
  ACTIVE_RUN_EXISTS,
  DEFAULT_DISPATCH_BUDGET,
  DEFAULT_FATAL_CODES,
  dispatchCommandKey,
  needsAttention,
  nextCycleDelayMs,
  runDispatchCycle,
  summarizeCycle,
  type DispatchCycleApi,
  type DispatchOutcome,
  type DispatchPackagePage,
  type DispatchPackageSummary,
  type DispatchPackageView,
  type DispatchOrderFacts,
  type DispatchRequest,
} from "@rotaryphone/coordinator";

/**
 * 协调循环的行为，用一个假的 API 来测。
 *
 * 这里刻意不接数据库也不接 HTTP：本工单交付的是「给定授权端口和时钟，
 * 一个周期该做什么」。把它变成端到端测试，失败时分不清是循环错了还是
 * 服务端错了；而循环错起来的样子很具体——多派一条、少派一条、把阻塞当成
 * 失败、或者把限流当成重试。
 *
 * 假 API 只实现 DispatchCycleApi 的三个方法。少一个方法编译就过不去，
 * 所以「协调进程不取 Runner 令牌」这条约束不是靠自觉，是靠类型。
 */

const NOW = new Date("2026-11-30T02:00:00.000Z");
const clock = { now: () => NOW };

const ALPHA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BETA = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PKG_1 = "11111111-1111-4111-8111-111111111111";
const PKG_2 = "22222222-2222-4222-8222-222222222222";
const WO_1 = "w1w1w1w1-w1w1-4w1w-8w1w-w1w1w1w1w1w1";
const WO_2 = "w2w2w2w2-w2w2-4w2w-8w2w-w2w2w2w2w2w2";
const WO_3 = "w3w3w3w3-w3w3-4w3w-8w3w-w3w3w3w3w3w3";

function order(overrides: Partial<DispatchOrderFacts> & { workOrderId: string }): DispatchOrderFacts {
  return {
    number: 1,
    state: "ready",
    version: 2,
    generation: 1,
    dispatchable: true,
    blockers: [],
    activeRunId: null,
    ...overrides,
  };
}

interface FakeOptions {
  projects?: readonly { projectId: string }[];
  packages?: Record<string, readonly DispatchPackageSummary[]>;
  views?: Record<string, DispatchPackageView>;
  /** 每次 dispatch 的行为；返回结果或抛错。 */
  dispatchBehaviour?: (request: DispatchRequest) => DispatchOutcome | Error;
  /** 列表分页时每页实际给多少条（默认全部给一页）。 */
  pageSplit?: number;
  listError?: Error;
}

interface Fake extends DispatchCycleApi {
  calls: {
    listProjects: number;
    listPackages: DispatchRequest[] | { projectId: string; cursor?: string | null }[];
    readRevision: { projectId: string; packageId: string; revision: number }[];
    dispatch: DispatchRequest[];
  };
  dispatches: DispatchRequest[];
}

function fakeApi(options: FakeOptions = {}): Fake {
  const projects = options.projects ?? [{ projectId: ALPHA }];
  const packageMap = options.packages ?? {};
  const viewMap = options.views ?? {};
  const split = options.pageSplit ?? 0;
  const dispatches: DispatchRequest[] = [];
  const listCalls: { projectId: string; cursor?: string | null }[] = [];
  const readCalls: { projectId: string; packageId: string; revision: number }[] = [];

  const api: Fake = {
    calls: {
      listProjects: 0,
      listPackages: listCalls,
      readRevision: readCalls,
      dispatch: dispatches,
    },
    dispatches,
    async listProjects() {
      api.calls.listProjects += 1;
      if (options.listError !== undefined) throw options.listError;
      return projects;
    },
    async listPublishedPackages(input: { projectId: string; cursor?: string | null }) {
      listCalls.push(input);
      const all = packageMap[input.projectId] ?? [];
      if (split <= 0) {
        return { packages: all, nextCursor: null, hasMore: false } satisfies DispatchPackagePage;
      }
      const start = input.cursor === undefined || input.cursor === null ? 0 : Number(input.cursor);
      const slice = all.slice(start, start + split);
      const nextIndex = start + slice.length;
      const hasMore = nextIndex < all.length;
      return {
        packages: slice,
        nextCursor: hasMore ? String(nextIndex) : null,
        hasMore,
      } satisfies DispatchPackagePage;
    },
    async readDispatchRevision(input: { projectId: string; packageId: string; revision: number }) {
      readCalls.push(input);
      const view = viewMap[`${input.packageId}@${input.revision}`];
      if (view === undefined) {
        const error = new Error("该任务包还没有发布记录") as Error & { code: string };
        error.code = "NOT_FOUND";
        throw error;
      }
      return view;
    },
    async dispatch(request: DispatchRequest) {
      dispatches.push(request);
      const behaviour = options.dispatchBehaviour;
      if (behaviour !== undefined) {
        const outcome = behaviour(request);
        if (outcome instanceof Error) throw outcome;
        return outcome;
      }
      return { runId: `run-${dispatches.length}`, workOrderId: request.workOrderId, state: "queued", reused: false };
    },
  };
  return api;
}

/* ================================================================== */
/* 1. 词表与键                                                         */
/* ================================================================== */

describe("RP-Q08 the cycle's vocabulary", () => {
  it("derives the command key from identity alone, never from time", () => {
    const key = dispatchCommandKey({ projectId: ALPHA, workOrderId: WO_1, generation: 1 });
    // 同样的输入在任何时刻、任何进程里都必须得到同样的键：这正是「多次循环
    // 不重复派工」能成立的原因，而不需要协调进程自己记账。
    expect(key).toBe(dispatchCommandKey({ projectId: ALPHA, workOrderId: WO_1, generation: 1 }));
    expect(key).not.toBe(dispatchCommandKey({ projectId: ALPHA, workOrderId: WO_1, generation: 2 }));
    expect(key).not.toBe(dispatchCommandKey({ projectId: BETA, workOrderId: WO_1, generation: 1 }));
    expect(key).not.toBe(dispatchCommandKey({ projectId: ALPHA, workOrderId: WO_2, generation: 1 }));
    expect(key).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  it("treats authorization failures as fatal and everything else as skippable", () => {
    expect([...DEFAULT_FATAL_CODES].sort()).toEqual(["FORBIDDEN", "UNAUTHENTICATED"]);
    // 限流与版本冲突不是致命错误：一个是稍后再来，一个是重新读一遍。
    expect(DEFAULT_FATAL_CODES).not.toContain("STALE_VERSION");
    expect(DEFAULT_FATAL_CODES).not.toContain(ACTIVE_RUN_EXISTS);
  });
});

/* ================================================================== */
/* 2. 混合测试集只提交合法工单                                          */
/* ================================================================== */

describe("RP-Q08 only legitimate orders are dispatched", () => {
  it("submits the dispatchable order and skips the rest with their reasons", async () => {
    const view: DispatchPackageView = {
      packageId: PKG_1,
      revision: 1,
      orders: [
        order({ workOrderId: WO_1, number: 1, dispatchable: true }),
        order({
          workOrderId: WO_2,
          number: 2,
          dispatchable: false,
          blockers: [{ code: "noHarness", message: "工单尚未选择执行实例" }],
        }),
        order({
          workOrderId: WO_3,
          number: 3,
          dispatchable: false,
          blockers: [{ code: "packageSuperseded", message: "任务包已被新修订替代" }],
        }),
      ],
    };
    const api = fakeApi({
      packages: { [ALPHA]: [{ packageId: PKG_1, revision: 1 }] },
      views: { [`${PKG_1}@1`]: view },
    });

    const report = await runDispatchCycle(api, clock);

    expect(report.dispatched.map((row) => row.workOrderId)).toEqual([WO_1]);
    expect(report.skipped.map((row) => row.workOrderId)).toEqual([WO_2, WO_3]);
    expect(report.skipped.map((row) => row.code)).toEqual(["noHarness", "packageSuperseded"]);
    expect(report.skipped[0]?.message).toBe("工单尚未选择执行实例");
    expect(report.failures).toEqual([]);
    expect(report.candidates).toBe(1);
  });

  it("sends the version and generation the view reported, not its own guess", async () => {
    const api = fakeApi({
      packages: { [ALPHA]: [{ packageId: PKG_1, revision: 4 }] },
      views: {
        [`${PKG_1}@4`]: {
          packageId: PKG_1,
          revision: 4,
          orders: [order({ workOrderId: WO_1, version: 7, generation: 3 })],
        },
      },
    });

    await runDispatchCycle(api, clock);

    expect(api.dispatches).toHaveLength(1);
    const sent = api.dispatches[0]!;
    // 比较并设置的前提是「我提交的是我看到的那个版本」。猜一个，或者把
    // 版本加一当成「快要改了」，都会让服务端的检查失去意义。
    expect(sent.expectedVersion).toBe(7);
    expect(sent.generation).toBe(3);
    expect(sent.commandKey).toBe(dispatchCommandKey({ projectId: ALPHA, workOrderId: WO_1, generation: 3 }));
    expect(sent.projectId).toBe(ALPHA);
  });

  it("does not treat an order that already has a run as a failure", async () => {
    const api = fakeApi({
      packages: { [ALPHA]: [{ packageId: PKG_1, revision: 1 }] },
      views: {
        [`${PKG_1}@1`]: {
          packageId: PKG_1,
          revision: 1,
          orders: [order({ workOrderId: WO_1, activeRunId: "run-existing" })],
        },
      },
    });

    const report = await runDispatchCycle(api, clock);

    expect(api.dispatches).toEqual([]);
    expect(report.failures).toEqual([]);
    expect(report.alreadyQueued).toHaveLength(1);
    expect(report.alreadyQueued[0]?.code).toBe(ACTIVE_RUN_EXISTS);
  });

  it("records a conflict reported by the server as already queued, not as an error", async () => {
    const conflict = new Error("该工单已有活动运行") as Error & { code: string };
    conflict.code = ACTIVE_RUN_EXISTS;
    const api = fakeApi({
      packages: { [ALPHA]: [{ packageId: PKG_1, revision: 1 }] },
      views: {
        [`${PKG_1}@1`]: {
          packageId: PKG_1,
          revision: 1,
          orders: [order({ workOrderId: WO_1 }), order({ workOrderId: WO_2, number: 2 })],
        },
      },
      dispatchBehaviour: (request) => {
        // 第一个工单被别处抢先派了；第二个应当照常派出，不因前一个冲突而停。
        if (request.workOrderId === WO_1) return conflict;
        return { runId: "run-2", workOrderId: request.workOrderId, reused: false };
      },
    });

    const report = await runDispatchCycle(api, clock);

    expect(report.alreadyQueued.map((row) => row.workOrderId)).toEqual([WO_1]);
    expect(report.dispatched.map((row) => row.workOrderId)).toEqual([WO_2]);
    expect(report.failures).toEqual([]);
  });

  it("skips a stale view and lets the next cycle reread it", async () => {
    const stale = new Error("工单已被修改（当前版本 9），请刷新后重试") as Error & { code: string };
    stale.code = "STALE_VERSION";
    const api = fakeApi({
      packages: { [ALPHA]: [{ packageId: PKG_1, revision: 1 }] },
      views: { [`${PKG_1}@1`]: { packageId: PKG_1, revision: 1, orders: [order({ workOrderId: WO_1 })] } },
      dispatchBehaviour: () => stale,
    });

    const report = await runDispatchCycle(api, clock);

    expect(report.failures).toHaveLength(1);
    expect(report.failures[0]).toMatchObject({ code: "STALE_VERSION", retryable: true, workOrderId: WO_1 });
    // 已经提交过的那一次不会回滚，但报告要说清楚它没成。
    expect(report.dispatched).toEqual([]);
    expect(report.stopReason).toBeNull();
  });
});

/* ================================================================== */
/* 3. 多次循环不会重复有效派工                                          */
/* ================================================================== */

describe("RP-Q08 repeated cycles do not dispatch twice", () => {
  it("uses the same command key on a second cycle over the same order", async () => {
    let seen = 0;
    const api = fakeApi({
      packages: { [ALPHA]: [{ packageId: PKG_1, revision: 1 }] },
      views: { [`${PKG_1}@1`]: { packageId: PKG_1, revision: 1, orders: [order({ workOrderId: WO_1 })] } },
      dispatchBehaviour: (request) => {
        // 第一次真写入，第二次同键同负载由服务端回放同一条运行。
        seen += 1;
        return {
          runId: "run-1",
          workOrderId: request.workOrderId,
          state: "queued",
          reused: seen > 1,
        };
      },
    });

    const first = await runDispatchCycle(api, clock);
    const second = await runDispatchCycle(api, clock);

    expect(first.dispatched).toHaveLength(1);
    expect(second.dispatched).toHaveLength(1);
    expect(first.dispatched[0]?.commandKey).toBe(second.dispatched[0]?.commandKey);
    expect(first.dispatched[0]?.runId).toBe(second.dispatched[0]?.runId);
    // 第二次是回放，报告要如实标出来：否则运维看到「派了两条」会去查一个
    // 并不存在的重复运行。
    expect(first.dispatched[0]?.replayed).toBe(false);
    expect(second.dispatched[0]?.replayed).toBe(true);
  });

  it("mints a new key only when the generation moved", async () => {
    const first = fakeApi({
      packages: { [ALPHA]: [{ packageId: PKG_1, revision: 1 }] },
      views: {
        [`${PKG_1}@1`]: { packageId: PKG_1, revision: 1, orders: [order({ workOrderId: WO_1, generation: 1 })] },
      },
    });
    const second = fakeApi({
      packages: { [ALPHA]: [{ packageId: PKG_1, revision: 2 }] },
      views: {
        [`${PKG_1}@2`]: { packageId: PKG_1, revision: 2, orders: [order({ workOrderId: WO_1, generation: 2 })] },
      },
    });

    await runDispatchCycle(first, clock);
    await runDispatchCycle(second, clock);

    // 返工推进代次，于是这是一次新的物理尝试，键不同是对的。
    expect(first.dispatches[0]?.commandKey).not.toBe(second.dispatches[0]?.commandKey);
  });

  it("keeps the cycle idempotent across projects with the same order id", async () => {
    const api = fakeApi({
      projects: [{ projectId: ALPHA }, { projectId: BETA }],
      packages: {
        [ALPHA]: [{ packageId: PKG_1, revision: 1 }],
        [BETA]: [{ packageId: PKG_2, revision: 1 }],
      },
      views: {
        [`${PKG_1}@1`]: { packageId: PKG_1, revision: 1, orders: [order({ workOrderId: WO_1 })] },
        [`${PKG_2}@1`]: { packageId: PKG_2, revision: 1, orders: [order({ workOrderId: WO_1 })] },
      },
    });

    await runDispatchCycle(api, clock);

    expect(api.dispatches).toHaveLength(2);
    // 项目是键的一部分：两个项目里的同名工单是两条不同的运行。
    expect(api.dispatches[0]?.commandKey).not.toBe(api.dispatches[1]?.commandKey);
  });
});

/* ================================================================== */
/* 4. 限流遵守 Retry-After                                            */
/* ================================================================== */

describe("RP-Q08 rate limiting", () => {
  it("stops the cycle on Retry-After and hands the wait to the caller", async () => {
    const limited = new Error("请求过于频繁") as Error & { code: string; retryAfterMs: number };
    limited.code = "CONFLICT";
    limited.retryAfterMs = 5_000;

    const api = fakeApi({
      packages: { [ALPHA]: [{ packageId: PKG_1, revision: 1 }] },
      views: {
        [`${PKG_1}@1`]: {
          packageId: PKG_1,
          revision: 1,
          orders: [order({ workOrderId: WO_1 }), order({ workOrderId: WO_2, number: 2 })],
        },
      },
      dispatchBehaviour: (request) => {
        if (request.workOrderId === WO_1) return { runId: "run-1", workOrderId: request.workOrderId };
        return limited;
      },
    });

    const report = await runDispatchCycle(api, clock);

    // 第一个照常派出，第二个撞上限流，周期就此停下。
    expect(report.dispatched.map((row) => row.workOrderId)).toEqual([WO_1]);
    expect(report.stopReason).toBe("rate-limited");
    expect(report.retryAfterMs).toBe(5_000);
    expect(nextCycleDelayMs(report)).toBe(5_000);
    // 没有第三个请求：限流期间继续打只会更长地限流。
    expect(api.dispatches).toHaveLength(2);
    expect(report.failures[0]?.retryable).toBe(false);
  });

  it("reports zero delay when nothing asked to wait", async () => {
    const api = fakeApi({
      packages: { [ALPHA]: [{ packageId: PKG_1, revision: 1 }] },
      views: { [`${PKG_1}@1`]: { packageId: PKG_1, revision: 1, orders: [] } },
    });

    const report = await runDispatchCycle(api, clock);

    expect(report.stopReason).toBeNull();
    expect(report.retryAfterMs).toBeNull();
    expect(nextCycleDelayMs(report)).toBe(0);
  });

  it("stops before dispatching anything when the listing itself is limited", async () => {
    const limited = new Error("请求过于频繁") as Error & { code: string; retryAfterMs: number };
    limited.code = "CONFLICT";
    limited.retryAfterMs = 1_200;

    const api = fakeApi({ packages: {} });
    api.listPublishedPackages = async () => {
      throw limited;
    };

    const report = await runDispatchCycle(api, clock);

    expect(report.dispatched).toEqual([]);
    expect(report.stopReason).toBe("rate-limited");
    expect(report.retryAfterMs).toBe(1_200);
    expect(report.failures).toHaveLength(1);
    expect(report.failures[0]?.packageId).toBeNull();
  });

  it("stops the whole cycle on a revoked authorization instead of failing every order", async () => {
    const forbidden = new Error("当前项目角色无权执行该操作") as Error & { code: string };
    forbidden.code = "FORBIDDEN";

    const api = fakeApi({
      packages: { [ALPHA]: [{ packageId: PKG_1, revision: 1 }] },
      views: { [`${PKG_1}@1`]: { packageId: PKG_1, revision: 1, orders: [order({ workOrderId: WO_1 })] } },
      dispatchBehaviour: () => forbidden,
    });

    const report = await runDispatchCycle(api, clock);

    expect(report.stopReason).toBe("fatal-error");
    expect(report.failures).toHaveLength(1);
    expect(report.failures[0]?.retryable).toBe(false);
    expect(needsAttention(report)).toBe(true);
  });
});

/* ================================================================== */
/* 5. 预算、分页与排序                                                  */
/* ================================================================== */

describe("RP-Q08 budget, paging and order", () => {
  it("stops at the budget and says so", async () => {
    const orders = Array.from({ length: 5 }, (_, index) =>
      order({ workOrderId: `0000000${index}-0000-4000-8000-00000000000${index}`, number: index + 1 }),
    );
    const api = fakeApi({
      packages: { [ALPHA]: [{ packageId: PKG_1, revision: 1 }] },
      views: { [`${PKG_1}@1`]: { packageId: PKG_1, revision: 1, orders } },
    });

    const report = await runDispatchCycle(api, clock, { budget: 2 });

    expect(report.dispatched).toHaveLength(2);
    expect(report.stopReason).toBe("budget");
    expect(api.dispatches).toHaveLength(2);
  });

  it("defaults to a small budget rather than draining the queue", async () => {
    const orders = Array.from({ length: 20 }, (_, index) =>
      order({ workOrderId: `0000000${index}-0000-4000-8000-00000000000${index}`, number: index + 1 }),
    );
    const api = fakeApi({
      packages: { [ALPHA]: [{ packageId: PKG_1, revision: 1 }] },
      views: { [`${PKG_1}@1`]: { packageId: PKG_1, revision: 1, orders } },
    });

    const report = await runDispatchCycle(api, clock);

    // 默认预算存在的意义：一次循环不该把整个队列推给 Runner，否则限流和
    // 故障都会成倍放大。
    expect(report.dispatched).toHaveLength(DEFAULT_DISPATCH_BUDGET);
    expect(report.stopReason).toBe("budget");
  });

  it("walks every page before deciding there is nothing left", async () => {
    const api = fakeApi({
      packages: {
        [ALPHA]: [
          { packageId: PKG_1, revision: 1 },
          { packageId: PKG_2, revision: 1 },
          { packageId: PKG_1, revision: 2 },
        ],
      },
      views: {
        [`${PKG_1}@1`]: { packageId: PKG_1, revision: 1, orders: [order({ workOrderId: WO_1 })] },
        [`${PKG_2}@1`]: { packageId: PKG_2, revision: 1, orders: [order({ workOrderId: WO_2 })] },
        [`${PKG_1}@2`]: { packageId: PKG_1, revision: 2, orders: [order({ workOrderId: WO_3 })] },
      },
      pageSplit: 1,
    });

    const report = await runDispatchCycle(api, clock, { pageSize: 1 });

    expect(report.packages).toBe(3);
    expect(report.dispatched.map((row) => row.workOrderId).sort()).toEqual([WO_1, WO_2, WO_3].sort());
    expect(report.stopReason).toBeNull();
  });

  it("stops at the page limit and names it instead of pretending the list ended", async () => {
    const api = fakeApi({
      packages: {
        [ALPHA]: [
          { packageId: PKG_1, revision: 1 },
          { packageId: PKG_2, revision: 1 },
        ],
      },
      views: {
        [`${PKG_1}@1`]: { packageId: PKG_1, revision: 1, orders: [] },
        [`${PKG_2}@1`]: { packageId: PKG_2, revision: 1, orders: [] },
      },
      pageSplit: 1,
    });

    const report = await runDispatchCycle(api, clock, { pageSize: 1, maxPages: 1 });

    expect(report.packages).toBe(1);
    expect(report.stopReason).toBe("page-limit");
    expect(needsAttention(report)).toBe(true);
  });

  it("keeps a stable order across cycles so two coordinators agree", async () => {
    const shuffled = [
      order({ workOrderId: WO_3, number: 3 }),
      order({ workOrderId: WO_1, number: 1 }),
      order({ workOrderId: WO_2, number: 2 }),
    ];
    const api = fakeApi({
      packages: { [ALPHA]: [{ packageId: PKG_1, revision: 1 }] },
      views: { [`${PKG_1}@1`]: { packageId: PKG_1, revision: 1, orders: shuffled } },
    });

    const report = await runDispatchCycle(api, clock, { budget: 10 });

    // 编号升序，与视图给的顺序无关。两个协调进程并行时，这条让它们的
    // 预算花在同一批工单上，而不是各花各的。
    expect(report.dispatched.map((row) => row.workOrderId)).toEqual([WO_1, WO_2, WO_3]);
  });

  it("only touches the projects it was scoped to", async () => {
    const api = fakeApi({
      projects: [{ projectId: ALPHA }, { projectId: BETA }],
      packages: {
        [ALPHA]: [{ packageId: PKG_1, revision: 1 }],
        [BETA]: [{ packageId: PKG_2, revision: 1 }],
      },
      views: {
        [`${PKG_1}@1`]: { packageId: PKG_1, revision: 1, orders: [order({ workOrderId: WO_1 })] },
        [`${PKG_2}@1`]: { packageId: PKG_2, revision: 1, orders: [order({ workOrderId: WO_2 })] },
      },
    });

    const report = await runDispatchCycle(api, clock, { projectIds: [BETA] });

    expect(report.projects).toBe(1);
    expect(api.dispatches.map((row) => row.projectId)).toEqual([BETA]);
  });
});

/* ================================================================== */
/* 6. 报告                                                             */
/* ================================================================== */

describe("RP-Q08 the report", () => {
  it("carries both clock readings so a caller can see its own latency", async () => {
    const api = fakeApi({
      packages: { [ALPHA]: [{ packageId: PKG_1, revision: 1 }] },
      views: { [`${PKG_1}@1`]: { packageId: PKG_1, revision: 1, orders: [] } },
    });

    const report = await runDispatchCycle(api, clock);

    // 用的是注入的时钟：测试可以断言这两次读数，而实现不依赖系统时间。
    expect(report.startedAt).toBe(NOW.toISOString());
    expect(report.finishedAt).toBe(NOW.toISOString());
    expect(report.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("summarises a quiet cycle without alarm", async () => {
    const api = fakeApi({
      packages: { [ALPHA]: [{ packageId: PKG_1, revision: 1 }] },
      views: { [`${PKG_1}@1`]: { packageId: PKG_1, revision: 1, orders: [] } },
    });

    const report = await runDispatchCycle(api, clock);
    const line = summarizeCycle(report);

    expect(line).toContain("派工 0");
    expect(line).toContain("失败 0");
    expect(needsAttention(report)).toBe(false);
  });

  it("says why nothing happened when the package list itself failed", async () => {
    const unauthenticated = new Error("缺少凭证") as Error & { code: string };
    unauthenticated.code = "UNAUTHENTICATED";
    const api = fakeApi({ listError: unauthenticated });

    const report = await runDispatchCycle(api, clock);

    expect(report.projects).toBe(0);
    expect(report.failures[0]?.code).toBe("UNAUTHENTICATED");
    expect(report.failures[0]?.retryable).toBe(false);
    // 凭据失效时连「覆盖了几个项目」都不该编一个数字出来。
    expect(summarizeCycle(report)).toContain("覆盖 0 个项目");
  });

  it("keeps one project's bad revision from stopping the others", async () => {
    const api = fakeApi({
      projects: [{ projectId: ALPHA }, { projectId: BETA }],
      packages: {
        [ALPHA]: [{ packageId: PKG_1, revision: 1 }],
        [BETA]: [{ packageId: PKG_2, revision: 1 }],
      },
      views: {
        // alpha 的修订读不到（已删除或撤权），beta 的正常。
        [`${PKG_2}@1`]: { packageId: PKG_2, revision: 1, orders: [order({ workOrderId: WO_2 })] },
      },
    });

    const report = await runDispatchCycle(api, clock);

    expect(report.failures.map((row) => row.code)).toEqual(["NOT_FOUND"]);
    expect(report.failures[0]?.packageId).toBe(PKG_1);
    expect(report.dispatched.map((row) => row.projectId)).toEqual([BETA]);
    expect(report.stopReason).toBeNull();
  });
});
