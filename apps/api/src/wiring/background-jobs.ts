/**
 * 后台定时作业的注册表与调度器。
 *
 * 这一层只管**什么时候允许跑、以及不许同时跑两份**。作业自己该做什么，
 * 由各自的工单维护（预测重算在 `scheduling/recompute`，过期租约对账在
 * `dispatch/reconcile`）。这里一句业务判断都没有，原因有三条：
 *
 *  1. **重复写的防护必须在作业里，不在调度器里。**
 *     调度器能保证「同一个进程里不会有两个副本同时在跑」，它保证不了
 *     「重启之后不会重算一遍」。后者靠的是作业自身的幂等键（预测按
 *     `(input_version, input_hash, as_of_bucket)` 去重、派工按
 *     `dispatch:<项目>:<工单>:g<代次>` 的命令键、对账按租约号）。如果
 *     调度器假装自己提供了这个保证，运维就会以为重启是安全的，而它并不。
 *
 *  2. **停止必须是「不再开始」，不是「立刻杀掉」。**
 *     收到关闭信号时正在写库的那一次作业，要么写成了要么没写成，两种
 *     都是事实。在它写到一半时把进程掐掉，留下的半截事务会让下一次
 *     启动看到「有人开过头但没写完」。所以 `stop()` 先关闭入口，再等
 *     已经开始的那些结束。
 *
 *  3. **超时不是「放手」，是「标记」。**
 *     `timeoutMs` 触发时会中止信号并把这次记为 `timed-out`，但**名额仍然
 *     占着**，直到那次作业自己返回或抛错。理由是：一个忽略中止信号的
 *     作业如果真的还在写，让下一份立刻开跑就是它最不想要的结果——
 *     那正是「同一件事被写两遍」。名额被卡住的症状是作业不再运行，
 *     这比数据被写坏容易发现得多。
 */

import type { FastifyInstance } from "fastify";

/* ------------------------------------------------------------------ */
/* 状态与记录                                                          */
/* ------------------------------------------------------------------ */

export const BACKGROUND_JOB_STATUSES = [
  "ok",
  "failed",
  "timed-out",
  "aborted",
  "skipped",
] as const;
export type BackgroundJobStatus = (typeof BACKGROUND_JOB_STATUSES)[number];

/** 一次运行最多这么久；到时中止信号并记为 `timed-out`。 */
export const DEFAULT_JOB_TIMEOUT_MS = 5 * 60_000;

/** 关闭时等已经开始的作业最多这么久，超时只报告不等待。 */
export const DEFAULT_STOP_GRACE_MS = 10_000;

/** 调度器自己多久看一次表。与作业的间隔无关，只影响开始时刻的抖动。 */
export const DEFAULT_TICK_MS = 1_000;

/**
 * 作业结果的摘要。
 *
 * 只允许标量：它会原样进结构化日志，而日志是要长期保存的。工单标题、
 * 报告正文、仓库地址都不该出现在这里。
 */
export type JobSummary = Readonly<Record<string, string | number | boolean | null>>;

export interface BackgroundJobReport {
  readonly ok: boolean;
  readonly summary?: JobSummary;
  readonly detail?: string | null;
}

export interface BackgroundJobContext {
  readonly jobName: string;
  /** 本次运行是本进程里该作业的第几次，从 1 开始。 */
  readonly runIndex: number;
  readonly startedAt: Date;
  /**
   * 中止信号。作业应当把它传给下游（查询、HTTP 调用），
   * 但**不必**因为收到它就立刻返回一个「成功」。
   */
  readonly signal: AbortSignal;
}

export interface BackgroundJob {
  readonly name: string;
  /** 两次开始之间的最小间隔。从上次**结束**算起，避免慢作业堆积补跑。 */
  readonly intervalMs: number;
  readonly timeoutMs?: number;
  run(context: BackgroundJobContext): Promise<BackgroundJobReport>;
}

/** 一次运行的落地记录。`finishedAt === null` 表示还在跑。 */
export interface BackgroundJobRecord {
  readonly jobName: string;
  readonly runIndex: number;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly durationMs: number | null;
  readonly status: BackgroundJobStatus | "running";
  readonly detail: string | null;
  readonly summary: JobSummary;
}

export interface BackgroundStats {
  readonly jobName: string;
  readonly runs: number;
  readonly failures: number;
  readonly skipped: number;
  readonly lastStatus: BackgroundJobStatus | null;
  readonly lastStartedAt: string | null;
  readonly lastFinishedAt: string | null;
  readonly nextDueAt: string;
  readonly inFlight: boolean;
}

export interface BackgroundStopSummary {
  readonly stoppedAt: string;
  /** 停止时还在跑的作业数。 */
  readonly drained: number;
  /** 等它们结束实际花了多久。 */
  readonly waitedMs: number;
  /** true 表示宽限期内没等到全部结束；这些作业仍然在跑。 */
  readonly timedOut: boolean;
  readonly reason: string;
}

/* ------------------------------------------------------------------ */
/* 调度器                                                              */
/* ------------------------------------------------------------------ */

interface JobState {
  readonly job: BackgroundJob;
  nextDueAt: number;
  inFlight: Promise<BackgroundJobRecord> | null;
  controller: AbortController | null;
  runIndex: number;
  runs: number;
  failures: number;
  skipped: number;
  last: BackgroundJobRecord | null;
}

export interface BackgroundSchedulerOptions {
  readonly jobs: readonly BackgroundJob[];
  readonly now?: () => Date;
  readonly stopGraceMs?: number;
  /** 每次运行结束后的回调，用于写日志。它抛错不会影响调度。 */
  readonly onRecord?: (record: BackgroundJobRecord) => void;
}

export interface BackgroundScheduler {
  /** 看一次表：把到点的作业放出去，把不该放的记成 `skipped`。 */
  tick(now?: Date): Promise<readonly BackgroundJobRecord[]>;
  /** 开始自动看表。返回的句柄 `stop()` 会摘掉定时器。 */
  start(tickMs?: number): { stop(): void };
  /** 关入口 → 中止在跑的 → 等它们结束。可重复调用。 */
  stop(reason?: string): Promise<BackgroundStopSummary>;
  stats(): readonly BackgroundStats[];
  readonly stopped: boolean;
  /** 已经注册的作业名，顺序即执行顺序。 */
  readonly names: readonly string[];
}

function toRecord(
  jobName: string,
  runIndex: number,
  startedAt: Date,
  status: BackgroundJobStatus | "running",
  finishedAt: Date | null,
  detail: string | null,
  summary: JobSummary,
): BackgroundJobRecord {
  return {
    jobName,
    runIndex,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt === null ? null : finishedAt.toISOString(),
    durationMs: finishedAt === null ? null : Math.max(0, finishedAt.getTime() - startedAt.getTime()),
    status,
    detail,
    summary,
  };
}

function asMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * 建一个调度器。
 *
 * 作业列表即执行顺序，而且是**注册时定死**的：在一个周期里新加作业
 * 意味着运行中的进程会换一套行为，而它跑的是哪一套就说不清了。
 */
export function createBackgroundScheduler(options: BackgroundSchedulerOptions): BackgroundScheduler {
  const now = options.now ?? (() => new Date());
  const stopGraceMs = Math.max(0, options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS);

  const seen = new Set<string>();
  /** 正在进行的那一轮 tick；`null` 表示空闲。见 `tick()` 里的说明。 */
  let ticking: Promise<readonly BackgroundJobRecord[]> | null = null;
  const states: JobState[] = options.jobs.map((job) => {
    if (job.name.trim() === "") {
      throw new Error("后台作业必须有一个非空名字；日志和统计都按名字归类");
    }
    if (seen.has(job.name)) {
      throw new Error(`后台作业重名：${job.name}；统计会把它的一次失败记到另一个头上`);
    }
    seen.add(job.name);
    if (!Number.isFinite(job.intervalMs) || job.intervalMs <= 0) {
      throw new Error(`后台作业 ${job.name} 的间隔必须是正数毫秒`);
    }
    return {
      job,
      // 第一个周期立刻可以跑：启动之后等一个完整间隔才开始，会让
      // 「刚部署完发现什么都没发生」变成需要解释的现象。
      nextDueAt: Number.NEGATIVE_INFINITY,
      inFlight: null,
      controller: null,
      runIndex: 0,
      runs: 0,
      failures: 0,
      skipped: 0,
      last: null,
    };
  });

  let stopped = false;
  let stopPromise: Promise<BackgroundStopSummary> | null = null;

  function settle(state: JobState, record: BackgroundJobRecord): void {
    state.last = record;
    state.inFlight = null;
    state.controller = null;
    // 从**结束**时刻重算下一个到点时间。从开始算的话，一次跑过头的作业
    // 会让下一份立刻开跑，而它正是最不该立刻开跑的那一个。
    const base = record.finishedAt === null ? now().getTime() : Date.parse(record.finishedAt);
    const from = Number.isFinite(base) ? base : now().getTime();
    state.nextDueAt = from + state.job.intervalMs;
    try {
      options.onRecord?.(record);
    } catch {
      // 记录失败不能反过来影响调度：日志写不进去是日志的问题。
    }
  }

  function startRun(state: JobState, startedAt: Date): BackgroundJobRecord {
    state.runIndex += 1;
    state.runs += 1;
    const runIndex = state.runIndex;
    const jobName = state.job.name;
    const pending = toRecord(jobName, runIndex, startedAt, "running", null, null, {});
    const controller = new AbortController();
    state.controller = controller;

    const timeoutMs = state.job.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
    let timer: NodeJS.Timeout | null = null;
    let timedOut = false;
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error(`作业 ${jobName} 超过 ${timeoutMs}ms`));
      }, timeoutMs);
      // 定时器不能把进程钉住：作业超时是作业的事，不是进程的事。
      if (typeof timer.unref === "function") timer.unref();
    }

    const context: BackgroundJobContext = {
      jobName,
      runIndex,
      startedAt,
      signal: controller.signal,
    };

    state.inFlight = (async () => {
      try {
        if (controller.signal.aborted) throw new Error("开始前就被中止");
        const report = await state.job.run(context);
        const finishedAt = now();
        const detail = report.detail ?? null;
        const summary = report.summary ?? {};
        // 被中止的作业即使自己报了成功，也记成 `aborted`：它的结论建立在
        // 一个「已经被告知停止」的执行上，不能拿去当下一轮的输入。
        const status: BackgroundJobStatus = controller.signal.aborted
          ? timedOut
            ? "timed-out"
            : "aborted"
          : report.ok
            ? "ok"
            : "failed";
        if (status !== "ok") state.failures += 1;
        const record = toRecord(jobName, runIndex, startedAt, status, finishedAt, detail, summary);
        settle(state, record);
        return record;
      } catch (error) {
        const finishedAt = now();
        const status: BackgroundJobStatus = timedOut
          ? "timed-out"
          : controller.signal.aborted
            ? "aborted"
            : "failed";
        state.failures += 1;
        const record = toRecord(jobName, runIndex, startedAt, status, finishedAt, asMessage(error), {});
        settle(state, record);
        return record;
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    })();

    return pending;
  }

  async function tick(nowInput?: Date): Promise<readonly BackgroundJobRecord[]> {
    const at = nowInput ?? now();
    const atMs = at.getTime();
    if (Number.isNaN(atMs)) throw new Error("tick 收到的时间点无效");
    const out: BackgroundJobRecord[] = [];
    if (stopped) return out;

    // 调度器级互斥：任何时刻整个调度器只跑一个 tick。
    //
    // 这正是 `start()` 每秒触发一次的原因 —— 它不等上一次结束。只靠每个作业
    // 自己的 `inFlight` 是不够的：当作业 1 比 tick 间隔还慢时，第二次 tick 看到
    // 它在跑，把它记成 skipped，然后**接着启动作业 2**，两个作业就同时在写库了。
    // 文件顶部「三个作业必须串行」的契约是这样被悄悄破掉的。
    if (ticking !== null) {
      return [
        toRecord(
          "(scheduler)",
          -1,
          at,
          "skipped",
          at,
          "上一轮 tick 还没跑完；整个调度器同一时刻只跑一轮",
          {},
        ),
      ];
    }
    ticking = runTick(at, atMs, out);
    try {
      return await ticking;
    } finally {
      ticking = null;
    }
  }

  async function runTick(
    at: Date,
    atMs: number,
    out: BackgroundJobRecord[],
  ): Promise<readonly BackgroundJobRecord[]> {

    // **一个接一个**，不是一起。三个作业（重算 / 扫描 / 派工）各自幂等，但
    // 同时跑并不幂等：派工看的是「工单 ready 且没有活动运行」，而重算正在推进
    // 工单状态、扫描正在把过期租约标成 held。让它们并行，就是把跨模块的事务
    // 顺序交给运气。注册顺序即执行顺序，慢的会把后面的推后——这比「数据对不上
    // 但每次都很快」好得多。
    const started: Promise<BackgroundJobRecord>[] = [];
    for (const state of states) {
      const name = state.job.name;
      if (state.inFlight !== null) {
        state.skipped += 1;
        const record = toRecord(
          name,
          state.runIndex,
          at,
          "skipped",
          at,
          "上一个周期还没结束；同一件事不并发跑两份",
          {},
        );
        state.last = state.last;
        out.push(record);
        continue;
      }
      if (atMs < state.nextDueAt) continue;
      startRun(state, at);
      const inFlight = state.inFlight;
      if (inFlight !== null) {
        // 等它结束再放下一件：串行是这一层的语义，不是调用方的选择。
        const settled = await inFlight;
        started.push(Promise.resolve(settled));
      }
    }

    // 这里 await 是为了让调用方能确定「这一轮已经跑完了哪几件」。
    // 代价是这个 tick 会随着作业一起变慢——但 `start()` 用的是自己的
    // 定时器，重叠正是靠上面的 `inFlight` 判出来的，不靠 tick 变慢。
    const settled = await Promise.all(started);
    return [...out.filter((record) => record.status !== "running"), ...settled];
  }

  function start(tickMsInput?: number): { stop(): void } {
    const tickMs = Math.max(10, tickMsInput ?? DEFAULT_TICK_MS);
    stopped = false;
    let closed = false;
    const timer = setInterval(() => {
      if (closed) return;
      void tick().catch(() => {
        // 单个作业的失败已经在记录里了；这里只兜住「记不下来」的意外。
      });
    }, tickMs);
    if (typeof timer.unref === "function") timer.unref();
    return {
      stop(): void {
        closed = true;
        clearInterval(timer);
      },
    };
  }

  async function stop(reason = "shutdown"): Promise<BackgroundStopSummary> {
    if (stopPromise !== null) {
      const summary = await stopPromise;
      return { ...summary, reason: summary.reason };
    }
    stopPromise = (async () => {
      const at = now();
      const startedMs = new Date().getTime();
      // 顺序要紧：先关入口，再中止。反过来的话，两个 tick 之间开出来的
      // 那一份会听见一个早已中止的信号，而调度器以为它跑完了。
      stopped = true;
      const inFlight = states
        .map((state) => state.inFlight)
        .filter((pending): pending is Promise<BackgroundJobRecord> => pending !== null);
      for (const state of states) {
        state.controller?.abort(new Error(`调度器停止：${reason}`));
      }
      if (inFlight.length === 0) {
        return {
          stoppedAt: at.toISOString(),
          drained: 0,
          waitedMs: 0,
          timedOut: false,
          reason,
        };
      }
      let timedOut = false;
      let timer: NodeJS.Timeout | null = null;
      const guard = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, stopGraceMs);
        if (typeof timer.unref === "function") timer.unref();
      });
      await Promise.race([Promise.allSettled(inFlight).then(() => undefined), guard]);
      if (timer !== null) clearTimeout(timer);
      return {
        stoppedAt: at.toISOString(),
        drained: inFlight.length,
        waitedMs: new Date().getTime() - startedMs,
        timedOut,
        reason,
      };
    })();
    return stopPromise;
  }

  function stats(): readonly BackgroundStats[] {
    return states.map((state) => {
      const last = state.last;
      return {
        jobName: state.job.name,
        runs: state.runs,
        failures: state.failures,
        skipped: state.skipped,
        lastStatus: last === null ? null : (last.status as BackgroundJobStatus),
        lastStartedAt: last === null ? null : last.startedAt,
        lastFinishedAt: last === null ? null : last.finishedAt,
        nextDueAt: Number.isFinite(state.nextDueAt)
          ? new Date(state.nextDueAt).toISOString()
          : new Date(0).toISOString(),
        inFlight: state.inFlight !== null,
      };
    });
  }

  return {
    tick,
    start,
    stop,
    stats,
    get stopped() {
      return stopped;
    },
    names: states.map((state) => state.job.name),
  };
}

/* ------------------------------------------------------------------ */
/* 就绪与指标                                                          */
/* ------------------------------------------------------------------ */

/**
 * 挂 `/health/ready` 与 `/metrics`。
 *
 * 两件事都从同一个快照出，所以「探针说就绪但指标说积压」不可能同时成立。
 * 探测失败返回 503 而不是 200 + `{"state":"blocked"}`：编排层只看状态码，
 * 一个永远 200 的就绪端点等于没有。
 */
export function registerOpsRoutes(
  app: FastifyInstance,
  options: {
    readonly ready: () => Promise<{ state: string; alerts: readonly unknown[] }>;
    readonly metrics: () => Promise<string>;
  },
): void {
  app.get("/health/ready", async (_request, reply) => {
    try {
      const report = await options.ready();
      const code = report.state === "blocked" ? 503 : 200;
      void reply.code(code);
      return report;
    } catch (error) {
      void reply.code(503);
      return { state: "blocked", alerts: [], error: asMessage(error) };
    }
  });

  app.get("/metrics", async (_request, reply) => {
    try {
      const body = await options.metrics();
      void reply.code(200).type("text/plain; version=0.0.4; charset=utf-8");
      return body;
    } catch (error) {
      void reply.code(503).type("text/plain; charset=utf-8");
      return `# metrics unavailable\n# ${asMessage(error).split("\n").join(" ")}\n`;
    }
  });
}
