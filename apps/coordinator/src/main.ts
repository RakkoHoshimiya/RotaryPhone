/**
 * 协调进程：那个「没有数据库连接」的循环。
 *
 * 这个进程只做一件事——反复跑派工周期。它不连库、不认识租约、不知道
 * 运行状态怎么变；它看到的全部世界就是控制面 HTTP 上的三个动作
 * （列已发布包、读修订、派工）。这个限制是刻意的：协调逻辑一旦能直连
 * 数据库，它就会开始「顺手」修正自己看见的东西，于是同一份状态有两条
 * 写入路径，而它们的事务顺序没人定义过。
 *
 * ## 为什么循环之间要留间隔，而不是「跑完就立刻再跑」
 *
 * 派工周期在无事可做时是**零成本**的（一次分页读）。但它在有事可做时
 * 会连续提交派工，而每一个派工都会让控制面写一行 run。跑得越快，越像
 * 一个压测工具。固定间隔（默认 30 秒）让「最坏情况下的派工速率」有一个
 * 上界，而这个上界是人能算出来的。
 *
 * ## 为什么限流是「等」，不是「跳过」
 *
 * 控制面用一个 429 加 `Retry-After` 说话时，它的意思是「我现在处理不了
 * 更多」。跳过这一轮再按固定间隔重试，会在整段时间里持续制造被拒绝的
 * 请求——那些请求仍然要过一次身份校验和一次数据库读。等到它说的时间点
 * 再继续，是唯一不加重它负担的做法。
 *
 * ## 关闭
 *
 * 停止标志在**两轮之间**与**单轮之内**都检查：一轮可能要派十几个工单，
 * 而部署时的体面退出窗口通常只有几十秒。已经提交的派工不会回滚——
 * 它们在队列里，runner 会去领，这本来就是正常路径。
 */

import {
  runDispatchCycle,
  needsAttention,
  nextCycleDelayMs,
  summarizeCycle,
  type DispatchCycleApi,
  type DispatchCycleReport,
  type DispatchPackagePage,
  type DispatchPackageView,
  type DispatchOutcome,
  type DispatchRequest,
} from "./dispatch-cycle.ts";

/* ------------------------------------------------------------------ */
/* 配置                                                                */
/* ------------------------------------------------------------------ */

export class CoordinatorConfigError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(message);
    this.name = "CoordinatorConfigError";
    this.field = field;
  }
}

export interface CoordinatorSettings {
  /** 控制面的基地址，例如 `http://127.0.0.1:8080`。 */
  readonly baseUrl: string;
  /** 服务身份：`Service <id>.<secret>`。 */
  readonly serviceId: string;
  readonly serviceSecret: string;
  readonly intervalMs: number;
  /** 单次请求超时。派工周期的读是分页的，一次卡住不该拖住整轮。 */
  readonly requestTimeoutMs: number;
  readonly budget: number;
  readonly pageSize: number;
  readonly maxPages: number;
  /** 只处理这些项目；空表示全部。 */
  readonly projectIds: readonly string[];
}

const DEFAULT_INTERVAL_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_BUDGET = 8;
const DEFAULT_PAGE_SIZE = 20;
const DEFAULT_MAX_PAGES = 20;

function envText(env: NodeJS.ProcessEnv, name: string): string | null {
  const raw = env[name];
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed === "" ? null : trimmed;
}

function envInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = envText(env, name);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new CoordinatorConfigError(name, `应当是正整数，收到 ${JSON.stringify(raw)}`);
  }
  return value;
}

export function readCoordinatorSettings(env: NodeJS.ProcessEnv = process.env): CoordinatorSettings {
  const baseUrl = envText(env, "ROTARYPHONE_API_URL");
  const serviceId = envText(env, "ROTARYPHONE_COORDINATOR_ID");
  const serviceSecret = envText(env, "ROTARYPHONE_COORDINATOR_SECRET");
  if (baseUrl === null) throw new CoordinatorConfigError("ROTARYPHONE_API_URL", "缺少控制面地址，协调进程无处可派");
  if (serviceId === null) throw new CoordinatorConfigError("ROTARYPHONE_COORDINATOR_ID", "缺少服务身份 id");
  if (serviceSecret === null) {
    throw new CoordinatorConfigError(
      "ROTARYPHONE_COORDINATOR_SECRET",
      "缺少服务密钥；没有它协调进程能读到什么取决于运气",
    );
  }
  // 提前把 URL 解析一次：一个拼错的地址应当在启动时报出来，
  // 而不是在第一个周期里变成一个被 catch 住的失败。
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new CoordinatorConfigError("ROTARYPHONE_API_URL", `${JSON.stringify(baseUrl)} 不是合法 URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new CoordinatorConfigError("ROTARYPHONE_API_URL", `只支持 http/https，收到 ${parsed.protocol}`);
  }

  const projectIds = (envText(env, "ROTARYPHONE_COORDINATOR_PROJECTS") ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");

  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    serviceId,
    serviceSecret,
    intervalMs: envInt(env, "ROTARYPHONE_COORDINATOR_INTERVAL_MS", DEFAULT_INTERVAL_MS),
    requestTimeoutMs: envInt(env, "ROTARYPHONE_COORDINATOR_TIMEOUT_MS", DEFAULT_REQUEST_TIMEOUT_MS),
    budget: envInt(env, "ROTARYPHONE_COORDINATOR_BUDGET", DEFAULT_BUDGET),
    pageSize: envInt(env, "ROTARYPHONE_COORDINATOR_PAGE_SIZE", DEFAULT_PAGE_SIZE),
    maxPages: envInt(env, "ROTARYPHONE_COORDINATOR_MAX_PAGES", DEFAULT_MAX_PAGES),
    projectIds,
  };
}

/* ------------------------------------------------------------------ */
/* HTTP 端口                                                           */
/* ------------------------------------------------------------------ */

/**
 * 控制面地址的边界。
 *
 * 每个方法只做三件事：发请求、把非 2xx 变成带 `code`/`retryAfterMs` 的错误、
 * 把响应体原样交出去。**不**在这里做业务判断：视图里 `dispatchable: false`
 * 应当由 `runDispatchCycle` 跳过并报告原因，而不是被这一层静默丢掉。
 */
export interface HttpPortOptions {
  readonly baseUrl: string;
  readonly serviceId: string;
  readonly serviceSecret: string;
  readonly timeoutMs?: number;
  /** 注入 fetch，测试用。 */
  readonly fetchImpl?: typeof fetch;
  /**
   * 这个周期要覆盖的项目。
   *
   * 必须由部署给：控制面的项目列表接口对服务身份返回空页（RP-F02），
   * 而「协调进程自己猜有哪些项目」是另一种错误来源。
   */
  readonly listProjects?: () => readonly { projectId: string; name?: string }[];
}

interface ApiErrorBody {
  error?: { code?: unknown; message?: unknown };
}

function errorWithCode(message: string, code: string, status: number, retryAfterMs: number | null): Error {
  const error = new Error(message) as Error & {
    code: string;
    status: number;
    retryAfterMs: number | null;
  };
  error.code = code;
  error.status = status;
  error.retryAfterMs = retryAfterMs;
  return error;
}

/** `Retry-After` 既可以是秒数也可以是 HTTP 日期。两种都要认。 */
export function parseRetryAfter(value: string | null, now: Date = new Date()): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.trunc(seconds * 1000);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - now.getTime());
}

export function createHttpDispatchApi(options: HttpPortOptions): DispatchCycleApi {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const authorization = `Service ${options.serviceId}.${options.serviceSecret}`;

  async function call<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("请求超时")), timeoutMs);
    try {
      const response = await fetchImpl(`${options.baseUrl}${path}`, {
        method: init.method ?? "GET",
        headers: {
          authorization,
          accept: "application/json",
          ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) {
        let code = `HTTP_${response.status}`;
        let message = text.trim() === "" ? response.statusText : text.trim();
        try {
          const parsed = JSON.parse(text) as ApiErrorBody;
          const body = parsed.error;
          if (body !== undefined) {
            if (typeof body.code === "string") code = body.code;
            if (typeof body.message === "string") message = body.message;
          }
        } catch {
          // 不是 JSON 就把原始文本当消息；被包装过的错误信息比状态码有用。
        }
        throw errorWithCode(message, code, response.status, parseRetryAfter(response.headers.get("retry-after")));
      }
      if (text.trim() === "") return undefined as T;
      return JSON.parse(text) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async listProjects() {
      // 这一项走的是**人**的接口，而服务身份拿到的是一张空页（RP-F02）。
      // 所以协调进程自己不知道有哪些项目，只有部署时给的清单。
      return options.listProjects?.() ?? [];
    },
    async listPublishedPackages(input) {
      const query = new URLSearchParams();
      if (input.cursor !== null && input.cursor !== undefined) query.set("cursor", input.cursor);
      if (input.limit !== undefined) query.set("limit", String(input.limit));
      const suffix = query.toString() === "" ? "" : `?${query.toString()}`;
      const body = await call<Record<string, unknown>>(
        `/api/v1/projects/${encodeURIComponent(input.projectId)}/packages${suffix}`,
      );
      return body as unknown as DispatchPackagePage;
    },
    async readDispatchRevision(input) {
      const body = await call<Record<string, unknown>>(
        `/api/v1/projects/${encodeURIComponent(input.projectId)}/packages/${encodeURIComponent(
          input.packageId,
        )}/revisions/${input.revision}`,
      );
      return body as unknown as DispatchPackageView;
    },
    async dispatch(request: DispatchRequest): Promise<DispatchOutcome> {
      const body = await call<Record<string, unknown>>(
        `/api/v1/projects/${encodeURIComponent(request.projectId)}/work-orders/${encodeURIComponent(
          request.workOrderId,
        )}/dispatch`,
        {
          method: "POST",
          body: {
            expectedVersion: request.expectedVersion,
            generation: request.generation,
            commandKey: request.commandKey,
          },
        },
      );
      return body as unknown as DispatchOutcome;
    },
  };
}

/* ------------------------------------------------------------------ */
/* 循环                                                                */
/* ------------------------------------------------------------------ */

export interface CoordinatorLoop {
  /** 依次跑完所有周期；`stop()` 之后当前这一轮跑完就返回。 */
  readonly done: Promise<{ cycles: number; stats: CoordinatorStats }>;
  /** 立刻跑一轮（测试与手工触发用）。 */
  runOnce(): Promise<DispatchCycleReport>;
  stop(): void;
  readonly stopped: boolean;
  stats(): CoordinatorStats;
}

export interface CoordinatorStats {
  readonly cycles: number;
  readonly dispatched: number;
  readonly failures: number;
  readonly lastStopReason: string | null;
  readonly lastStartedAt: string | null;
}

export interface CoordinatorLoopOptions {
  readonly api: DispatchCycleApi;
  readonly now?: () => Date;
  readonly intervalMs: number;
  readonly budget?: number;
  readonly pageSize?: number;
  readonly maxPages?: number;
  readonly projectIds?: readonly string[];
  /** 每一轮结束后的回调，用于写日志。它抛错不影响循环。 */
  readonly onReport?: (report: DispatchCycleReport) => void;
  /** 可选的睡眠端口，测试用假时钟。 */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /**
   * 是否在构造时就开始跑。
   *
   * 生产入口要它立刻派第一轮（部署完就等着，没理由再空转一个间隔），
   * 而测试经常只想手工 `runOnce()` 几轮再检查报告。关掉它之后 `done`
   * 立即完成，`runOnce()` 仍然可用。
   */
  readonly autostart?: boolean;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function startCoordinatorLoop(options: CoordinatorLoopOptions): CoordinatorLoop {
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? defaultSleep;
  const controller = new AbortController();
  let cycles = 0;
  let dispatched = 0;
  let failures = 0;
  let lastStopReason: string | null = null;
  let lastStartedAt: string | null = null;

  const cycleOptions = {
    budget: options.budget,
    pageSize: options.pageSize,
    maxPages: options.maxPages,
    ...(options.projectIds === undefined || options.projectIds.length === 0
      ? {}
      : { projectIds: options.projectIds }),
  };

  async function runOnce(): Promise<DispatchCycleReport> {
    lastStartedAt = now().toISOString();
    const report = await runDispatchCycle(options.api, { now }, cycleOptions);
    cycles += 1;
    dispatched += report.dispatched.length;
    failures += report.failures.length;
    lastStopReason = report.stopReason;
    try {
      options.onReport?.(report);
    } catch {
      // 日志写不进去是日志的问题，不是循环的问题。
    }
    return report;
  }

  const done: Promise<{ cycles: number; stats: CoordinatorStats }> =
    options.autostart === false
      ? Promise.resolve().then(() => ({ cycles, stats: stats() }))
      : (async () => {
    while (!controller.signal.aborted) {
      let report: DispatchCycleReport | null = null;
      try {
        report = await runOnce();
      } catch (error) {
        // 一轮整体抛错（端口实现崩了）不能让循环死掉：下一轮可能就好了，
        // 而一个已经退出的协调进程不会自己回来。
        failures += 1;
        lastStopReason = "fatal-error";
        void error;
      }
      if (controller.signal.aborted) break;
      const wait = report === null ? options.intervalMs : Math.max(options.intervalMs, nextCycleDelayMs(report));
      await sleep(wait, controller.signal);
    }
    return { cycles, stats: stats() };
  })();

  function stats(): CoordinatorStats {
    return { cycles, dispatched, failures, lastStopReason, lastStartedAt };
  }

  return {
    done,
    runOnce,
    stop(): void {
      controller.abort(new Error("协调循环停止"));
    },
    get stopped() {
      return controller.signal.aborted;
    },
    stats,
  };
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

export interface CoordinatorRunOptions {
  readonly logger?: { write(chunk: string): boolean };
}

/**
 * `node dist/main.js` 的入口。
 *
 * 配置问题退 2（要人改），其余退 0 或 1。这是**长期运行**的进程，
 * 所以除了 SIGTERM/SIGINT 之外它不会自己退出；一个退出码 0 意味着
 * 它是被要求停下来的。
 */
export async function runCoordinatorMain(
  env: NodeJS.ProcessEnv = process.env,
  options: CoordinatorRunOptions = {},
): Promise<number> {
  const out = options.logger ?? process.stdout;
  let settings: CoordinatorSettings;
  try {
    settings = readCoordinatorSettings(env);
  } catch (error) {
    if (error instanceof CoordinatorConfigError) {
      process.stderr.write(`coordinator: 配置错误（${error.field}）：${error.message}\n`);
      return 2;
    }
    throw error;
  }

  const api = createHttpDispatchApi({
    baseUrl: settings.baseUrl,
    serviceId: settings.serviceId,
    serviceSecret: settings.serviceSecret,
    timeoutMs: settings.requestTimeoutMs,
    listProjects: () => settings.projectIds.map((projectId) => ({ projectId })),
  });

  const loop = startCoordinatorLoop({
    api,
    intervalMs: settings.intervalMs,
    budget: settings.budget,
    pageSize: settings.pageSize,
    maxPages: settings.maxPages,
    projectIds: settings.projectIds,
    onReport: (report) => {
      out.write(`coordinator: ${summarizeCycle(report)}${needsAttention(report) ? "（需关注）" : ""}\n`);
    },
  });

  const onStop = (): void => loop.stop();
  process.once("SIGTERM", onStop);
  process.once("SIGINT", onStop);

  const result = await loop.done;
  out.write(
    `coordinator: 退出，共 ${result.stats.cycles} 轮，派工 ${result.stats.dispatched}，失败 ${result.stats.failures}\n`,
  );
  return 0;
}
