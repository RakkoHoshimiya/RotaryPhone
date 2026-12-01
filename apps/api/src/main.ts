/**
 * 生产入口：把「哪些东西必须一起上线」写成代码。
 *
 * 这个文件只做装配，不做业务判断。它存在的理由是把三件在测试里各自
 * 通过、在部署时最容易错位的事绑在一起：
 *
 *  1. **迁移先于服务。** 逻辑先上线、表后补的那几十秒里，每一个请求都
 *     会撞上一个「列不存在」，而那是 500 而不是一次可重试的失败。所以
 *     进程在 listen 之前先跑迁移；迁移失败就退出，不去服务一个半成品库。
 *
 *  2. **身份在边上，一次。** `identityPlugin` 用
 *     `Symbol.for("skip-override")` 关掉封装，所以它给的 `onRequest` 覆盖
 *     整台实例，而不是它自己那层作用域。少了这一句，只有插件内部声明的
 *     路由受保护，而外面注册的三组路由全都是匿名可访问的——这种错误在
 *     「只跑单元测试」时完全看不出来。
 *
 *  3. **路由组注册在一个实例上。** 项目面、调度面、证据面共用 `/api/v1`
 *     前缀，路径冲突只有装在一起才暴露（`findRouteConflict`）。分开注册
 *     再各自测试，会在生产里以「后注册的顶掉先注册的」这种形式出现。
 *
 * ## 为什么后台作业不能并行地跑
 *
 * 这里的三个后台作业（预测重算、过期租约扫描、协调派工）各自都是幂等的，
 * 但它们**一起动**的时候并不是。派工读到的是「工单 ready 且没有活动运行」，
 * 而重算刚推进过工单状态；扫描会把过期租约标成 held，而派工正在算槽位。
 * 让它们在同一时刻跑，就是把跨模块的事务顺序交给运气。所以作业**串行**：
 * 一个周期里按注册顺序一件一件跑，慢的那件会把后面的推后——这比「数据对不上
 * 但每次都跑得很快」好得多。
 *
 * ## 关闭顺序
 *
 * 先停 HTTP（不再接新请求），再停调度器（不再开新作业），然后等已经开始的
 * 作业排空，最后关连接池。反过来的话，最后几个请求会在一个已经关掉的池上
 * 等到超时，而日志里只会看到「连接已关闭」。
 */

import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";

import { buildApi } from "./app.ts";
import { identityPlugin } from "./auth/identity-plugin.ts";
import type { HumanVerifierConfig, IdentityConfig, ServiceCredentialConfig } from "./auth/principal.ts";
import type { IntegrationBinding, ServiceGrant } from "./auth/project-guard.ts";
import { createPool } from "./db/pool.ts";
import { migrate, readMigrations } from "./db/migrate.ts";
import { registerProjectRoutes } from "./wiring/project-routes.ts";
import { registerDispatchRoutes } from "./wiring/dispatch-routes.ts";
import { registerEvidenceRoutes, storeFromEnvironment } from "./wiring/evidence-routes.ts";
import {
  createBackgroundScheduler,
  registerOpsRoutes,
  type BackgroundJob,
  type BackgroundJobReport,
  type BackgroundScheduler,
  type BackgroundStopSummary,
} from "./wiring/background-jobs.ts";
import { checkReadiness, metricsText, readReadiness } from "./ops/readiness.ts";
import { markExpired } from "./dispatch/reconcile.ts";
import { recompute } from "./scheduling/recompute.ts";

/* ------------------------------------------------------------------ */
/* 配置                                                                */
/* ------------------------------------------------------------------ */

export class ApiConfigError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(message);
    this.name = "ApiConfigError";
    this.field = field;
  }
}

export interface ApiSettings {
  readonly port: number;
  readonly host: string;
  readonly databaseUrl: string | undefined;
  readonly migrationsDir: string;
  readonly backupRoot: string | null;
  readonly artifactRoot: string | null;
  readonly identity: IdentityConfig;
  readonly grants: readonly ServiceGrant[];
  readonly integrations: readonly IntegrationBinding[];
  readonly instanceAdmins: readonly string[];
  /** 后台作业用的协调服务身份。授权清单按这个名字查。 */
  readonly coordinatorId: string;
  /** 后台作业的开关。关掉一个不是「不跑」，而是「这次部署里没有它」。 */
  readonly jobs: {
    readonly recompute: boolean;
    readonly sweep: boolean;
    readonly dispatch: boolean;
  };
  readonly intervals: {
    readonly recomputeMs: number;
    readonly sweepMs: number;
    readonly dispatchMs: number;
  };
  readonly stopGraceMs: number;
}

const DEFAULT_PORT = 8080;
const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_RECOMPUTE_MS = 15 * 60_000;
const DEFAULT_SWEEP_MS = 60_000;
const DEFAULT_DISPATCH_MS = 30_000;
const DEFAULT_STOP_GRACE_MS = 20_000;

function envText(env: NodeJS.ProcessEnv, name: string): string | null {
  const raw = env[name];
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed === "" ? null : trimmed;
}

function envBool(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = envText(env, name);
  if (raw === null) return fallback;
  if (raw === "1" || raw.toLowerCase() === "true") return true;
  if (raw === "0" || raw.toLowerCase() === "false") return false;
  throw new ApiConfigError(name, `应当是 0/1 或 true/false，收到 ${JSON.stringify(raw)}`);
}

function envMs(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = envText(env, name);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new ApiConfigError(name, `应当是正数毫秒，收到 ${JSON.stringify(raw)}`);
  }
  return Math.trunc(value);
}

/** 逗号分隔的列表。空项被丢掉——`a,,b` 是一个手误，不是两个元素加一个空。 */
function envList(env: NodeJS.ProcessEnv, name: string): readonly string[] {
  const raw = envText(env, name);
  if (raw === null) return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

/**
 * JSON 环境变量。
 *
 * 解析失败就报错退出，不吞成空数组：一个被静默丢掉的授权清单，
 * 会让所有服务请求都以 `FORBIDDEN` 结束，而原因在配置里。
 */
function envJson<T>(env: NodeJS.ProcessEnv, name: string, fallback: T): T {
  const raw = envText(env, name);
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    throw new ApiConfigError(name, `不是合法 JSON：${(error as Error).message}`);
  }
}

/**
 * 身份配置。
 *
 * 没有人的校验配置就**拒绝启动**，而不是「所有人都是匿名的」。一个配错的
 * 身份源最坏的结果是「谁都进不来」，那看得见；最好的结果是「谁都能进」，
 * 那看不见。
 */
export function readApiSettings(env: NodeJS.ProcessEnv = process.env): ApiSettings {
  const portRaw = envText(env, "PORT") ?? envText(env, "ROTARYPHONE_API_PORT");
  let port = DEFAULT_PORT;
  if (portRaw !== null) {
    const parsed = Number(portRaw);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
      throw new ApiConfigError("PORT", `应当是 1-65535 的整数，收到 ${JSON.stringify(portRaw)}`);
    }
    port = parsed;
  }
  const host = envText(env, "ROTARYPHONE_API_HOST") ?? DEFAULT_HOST;

  const issuer = envText(env, "ROTARYPHONE_OIDC_ISSUER");
  const audience = envText(env, "ROTARYPHONE_OIDC_AUDIENCE");
  const humanSecret = envText(env, "ROTARYPHONE_OIDC_HS256_SECRET");
  if (issuer === null) throw new ApiConfigError("ROTARYPHONE_OIDC_ISSUER", "缺少身份源的 issuer；没有它就无法证明任何人的身份");
  if (audience === null) throw new ApiConfigError("ROTARYPHONE_OIDC_AUDIENCE", "缺少 audience");
  if (humanSecret === null) {
    throw new ApiConfigError(
      "ROTARYPHONE_OIDC_HS256_SECRET",
      "缺少人身份校验密钥；配置成「不校验」等于把控制面公开",
    );
  }
  const humans: HumanVerifierConfig = {
    issuer,
    audience,
    keys: { default: { alg: "HS256", key: humanSecret } },
  };

  const services: Record<string, ServiceCredentialConfig> = {};
  const runnerSecret = envText(env, "ROTARYPHONE_RUNNER_SECRET");
  const coordinatorSecret = envText(env, "ROTARYPHONE_COORDINATOR_SECRET");
  if (runnerSecret !== null) {
    const id = envText(env, "ROTARYPHONE_RUNNER_ID") ?? "runner";
    services[id] = { kind: "runner", secret: runnerSecret };
  }
  if (coordinatorSecret !== null) {
    const id = envText(env, "ROTARYPHONE_COORDINATOR_ID") ?? "coordinator";
    services[id] = { kind: "coordinator", secret: coordinatorSecret };
  }

  const migrationsDir =
    envText(env, "ROTARYPHONE_MIGRATIONS_DIR") ??
    // 从编译产物的位置往上找 `infra/migrations`。部署里通常显式给这一项；
    // 这里的默认值只服务于「在仓库里直接跑起来」。
    path.resolve(fileURLToPath(new URL("../../../infra/migrations", import.meta.url)));

  return {
    port,
    host,
    databaseUrl: envText(env, "ROTARYPHONE_DATABASE_URL") ?? undefined,
    migrationsDir,
    backupRoot: envText(env, "ROTARYPHONE_BACKUP_ROOT"),
    artifactRoot: envText(env, "ROTARYPHONE_ARTIFACT_ROOT"),
    identity: { humans, services },
    grants: envJson<readonly ServiceGrant[]>(env, "ROTARYPHONE_SERVICE_GRANTS", []),
    integrations: envJson<readonly IntegrationBinding[]>(env, "ROTARYPHONE_INTEGRATIONS", []),
    instanceAdmins: envList(env, "ROTARYPHONE_INSTANCE_ADMINS"),
    coordinatorId: envText(env, "ROTARYPHONE_COORDINATOR_ID") ?? "coordinator",
    jobs: {
      recompute: envBool(env, "ROTARYPHONE_JOB_RECOMPUTE", true),
      sweep: envBool(env, "ROTARYPHONE_JOB_SWEEP", true),
      dispatch: envBool(env, "ROTARYPHONE_JOB_DISPATCH", false),
    },
    intervals: {
      recomputeMs: envMs(env, "ROTARYPHONE_RECOMPUTE_INTERVAL_MS", DEFAULT_RECOMPUTE_MS),
      sweepMs: envMs(env, "ROTARYPHONE_SWEEP_INTERVAL_MS", DEFAULT_SWEEP_MS),
      dispatchMs: envMs(env, "ROTARYPHONE_DISPATCH_INTERVAL_MS", DEFAULT_DISPATCH_MS),
    },
    stopGraceMs: envMs(env, "ROTARYPHONE_STOP_GRACE_MS", DEFAULT_STOP_GRACE_MS),
  };
}

/* ------------------------------------------------------------------ */
/* 作业                                                                */
/* ------------------------------------------------------------------ */

export interface JobDeps {
  /** 只给 `query`，因为这里只列项目 id。 */
  readonly pool: { query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }> };
  readonly now?: () => Date;
}

/**
 * 列出要重算的项目。
 *
 * 直接查表，不走 `listProjects`：那一个是给人看的分页接口，对非人身份返回
 * 空页（RP-F02 的决定）。后台作业用它会得到「什么都没发生」，而且是静默的。
 */
async function listProjectIds(deps: JobDeps): Promise<readonly string[]> {
  const result = await deps.pool.query(
    "SELECT id FROM projects ORDER BY created_at ASC, id ASC",
  );
  const rows = result.rows as readonly { id?: unknown }[];
  return rows.map((row) => String(row.id)).filter((id) => id !== "undefined" && id !== "");
}

/**
 * 预测重算。每个项目一轮，单项目失败不影响其他项目。
 *
 * 幂等靠 `recompute` 自己的 `(input_version, input_hash, as_of_bucket)`：同一个
 * 时间桶里重启之后再跑一遍，得到的是 `reused: true` 而不是新的一版预测。所以
 * 这个作业**不需要**「上次跑到哪了」的记忆——那份额外的状态正是崩溃之后
 * 最容易对不上的东西。
 */
export function recomputeJob(options: {
  readonly deps: JobDeps;
  readonly runForProject: (projectId: string, trigger: "periodic") => Promise<{ reused: boolean }>;
}): BackgroundJob {
  return {
    name: "forecast-recompute",
    intervalMs: 0,
    async run(context): Promise<BackgroundJobReport> {
      if (context.signal.aborted) return { ok: false, detail: "开始前被中止", summary: {} };
      const projects = await listProjectIds(options.deps);
      let recomputed = 0;
      let reused = 0;
      const failures: string[] = [];
      for (const projectId of projects) {
        if (context.signal.aborted) {
          // 中止之后不再开新的项目，但已经算完的那些是事实，照实报告。
          return {
            ok: failures.length === 0,
            summary: { projects: projects.length, recomputed, reused, aborted: true },
            detail: failures.length === 0 ? "被中止，未跑完" : failures.join("; "),
          } satisfies BackgroundJobReport;
        }
        try {
          const outcome = await options.runForProject(projectId, "periodic");
          if (outcome.reused) reused += 1;
          else recomputed += 1;
        } catch (error) {
          failures.push(`${projectId}: ${(error as Error).message}`);
        }
      }
      return {
        ok: failures.length === 0,
        summary: { projects: projects.length, recomputed, reused, aborted: false },
        detail: failures.length === 0 ? null : failures.join("; "),
      } satisfies BackgroundJobReport;
    },
  };
}

/**
 * 过期租约扫描。
 *
 * 只标记，不撤销（RP-Q06 的决定）：撤销会把座位卖第二次。所以这个作业
 * 跑得再频繁也不会伤到正在被领取的 run，它只是让「有的人已经不在了」这件事
 * 显式出来，剩下的交给人对账。
 */
export function sweepJob(options: {
  readonly deps: JobDeps;
  readonly sweep: () => Promise<{ scanned: number; held: readonly unknown[]; skipped: readonly unknown[] }>;
}): BackgroundJob {
  return {
    name: "expired-lease-sweep",
    intervalMs: 0,
    async run(context): Promise<BackgroundJobReport> {
      if (context.signal.aborted) return { ok: false, detail: "开始前被中止", summary: {} };
      const result = await options.sweep();
      return {
        ok: true,
        summary: {
          scanned: result.scanned,
          newlyHeld: result.held.length,
          skipped: result.skipped.length,
        },
        detail: null,
      };
    },
  };
}

/* ------------------------------------------------------------------ */
/* 装配                                                                */
/* ------------------------------------------------------------------ */

export interface ProductionApi {
  readonly app: FastifyInstance;
  readonly scheduler: BackgroundScheduler;
  readonly settings: ApiSettings;
  /** 开始监听。迁移已经在这里面跑完了。 */
  listen(): Promise<{ url: string }>;
  /** 幂等。返回的摘要说明等到几个作业、有没有等超。 */
  close(): Promise<{ background: BackgroundStopSummary }>;
}

export interface BuildProductionApiOptions {
  readonly settings: ApiSettings;
  readonly logger?: boolean;
  /** 注入时钟，测试用。 */
  readonly now?: () => Date;
  /** 注入 id 源，测试用。 */
  readonly newId?: () => string;
  /** 覆盖协调派工的入口，测试与首次部署用。省略则不注册该作业。 */
  readonly dispatchCycle?: () => Promise<unknown>;
}

/**
 * 把一台生产实例拼起来。**不**监听、**不**跑迁移——`listen()` 才做。
 *
 * 分开的原因是测试需要一台装好的实例却不想占端口；而迁移失败要能让
 * 调用方看见一个干净的退出码，不是在 `build` 里抛一个被 Fastify 包过的错。
 */
export function buildProductionApi(options: BuildProductionApiOptions): ProductionApi {
  const { settings } = options;
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? (() => randomUUID());

  const pool = createPool(
    settings.databaseUrl === undefined ? {} : { connectionString: settings.databaseUrl },
  );
  const store = storeFromEnvironment(
    {
      ...(settings.artifactRoot === null ? {} : { ROTARYPHONE_ARTIFACT_ROOT: settings.artifactRoot }),
    } as NodeJS.ProcessEnv,
    process.cwd(),
  );

  const app = buildApi({
    logger: options.logger ?? false,
    services: { newRequestId: newId, now },
    plugins: [identityPlugin({ config: settings.identity })],
  });

  const routeServices = {
    pool,
    services: settings.grants,
    integrations: settings.integrations,
    newId,
    now,
    instanceAdmins: settings.instanceAdmins,
  };
  registerProjectRoutes(app, routeServices);
  registerDispatchRoutes(app, routeServices);
  registerEvidenceRoutes(app, { ...routeServices, store });

  const readyDeps = {
    pool,
    now,
    backupRoot: settings.backupRoot,
    diskPath: settings.artifactRoot ?? process.cwd(),
  };
  registerOpsRoutes(app, {
    ready: async () => {
      const report = await checkReadiness(readyDeps);
      return { state: report.state, alerts: report.alerts };
    },
    metrics: async () => metricsText(await readReadiness(readyDeps)),
  });

  const jobs: BackgroundJob[] = [];
  const jobDeps: JobDeps = { pool, now };

  // 作业用的身份。名字与 `ROTARYPHONE_COORDINATOR_ID` 对齐，因为授权清单
  // 按服务 id 查——一个名字对不上的作业会被判成「项目不存在或无权访问」，
  // 而那句话会被误读成「这个项目没了」。
  const schedulerPrincipal = { kind: "coordinator" as const, id: settings.coordinatorId };

  if (settings.jobs.recompute) {
    const job = recomputeJob({
      deps: jobDeps,
      runForProject: async (projectId, trigger) => {
        const outcome = await recompute({ pool, services: settings.grants, integrations: settings.integrations, newId, now }, schedulerPrincipal, projectId, {
          trigger,
        });
        return { reused: outcome.reused };
      },
    });
    jobs.push({ ...job, intervalMs: settings.intervals.recomputeMs });
  }

  if (settings.jobs.sweep) {
    const job = sweepJob({
      deps: jobDeps,
      sweep: async () =>
        markExpired({ pool, services: settings.grants, integrations: settings.integrations, newId, now }, schedulerPrincipal),
    });
    jobs.push({ ...job, intervalMs: settings.intervals.sweepMs });
  }

  if (settings.jobs.dispatch && options.dispatchCycle !== undefined) {
    const cycle = options.dispatchCycle;
    jobs.push({
      name: "dispatch-cycle",
      intervalMs: settings.intervals.dispatchMs,
      async run(context): Promise<BackgroundJobReport> {
        if (context.signal.aborted) return { ok: false, detail: "开始前被中止", summary: {} };
        await cycle();
        return { ok: true, summary: {}, detail: null };
      },
    });
  }

  const scheduler = createBackgroundScheduler({ jobs, now, stopGraceMs: settings.stopGraceMs });

  let listening: Promise<{ url: string }> | null = null;
  let closing: Promise<{ background: BackgroundStopSummary }> | null = null;
  let ticker: { stop(): void } | null = null;

  async function listen(): Promise<{ url: string }> {
    if (listening !== null) return listening;
    listening = (async () => {
      // 迁移必须在这里：`build` 只装配，`listen` 是把「可以对外服务了」
      // 这句话兑现的那一刻，而兑现的前提是库的结构已经对了。
      await migrate(pool, await readMigrations(settings.migrationsDir));
      const url = await app.listen({ port: settings.port, host: settings.host });
      ticker = scheduler.start();
      return { url };
    })();
    return listening;
  }

  async function close(): Promise<{ background: BackgroundStopSummary }> {
    if (closing !== null) return closing;
    closing = (async () => {
      ticker?.stop();
      ticker = null;
      // 顺序：HTTP 先停（新请求立刻被拒），再停作业，再排空，最后关池。
      await app.close().catch(() => undefined);
      const background = await scheduler.stop("api shutdown");
      await pool.end().catch(() => undefined);
      return { background };
    })();
    return closing;
  }

  return { app, scheduler, settings, listen, close };
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

/**
 * `node dist/main.js` 的入口。
 *
 * 配置问题以 2 退出（要人去改配置），迁移失败以 3 退出（要看数据库），
 * 其余意外以 1 退出。分开的理由是：自动重启策略应当只对 1 重试，
 * 对一个配错的密钥重试一万次没有意义。
 */
export async function runApiMain(
  env: NodeJS.ProcessEnv = process.env,
  hooks: {
    logger?: boolean;
    onReady?: (api: ProductionApi) => void;
  } = {},
): Promise<number> {
  let settings: ApiSettings;
  try {
    settings = readApiSettings(env);
  } catch (error) {
    if (error instanceof ApiConfigError) {
      process.stderr.write(`api: 配置错误（${error.field}）：${error.message}\n`);
      return 2;
    }
    throw error;
  }

  const api = buildProductionApi({ settings, logger: hooks.logger ?? false });
  try {
    const { url } = await api.listen();
    hooks.onReady?.(api);
    process.stdout.write(`api: listening on ${url}\n`);
  } catch (error) {
    await api.close().catch(() => undefined);
    process.stderr.write(`api: 启动失败：${(error as Error).message}\n`);
    return 3;
  }

  await new Promise<void>((resolve) => {
    const stop = (): void => resolve();
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  });

  const summary = await api.close();
  if (summary.background.timedOut) {
    process.stderr.write(
      `api: 关闭时仍有 ${summary.background.drained} 个作业没在宽限期内结束，进程退出但那些作业可能还在写\n`,
    );
  }
  return 0;
}
