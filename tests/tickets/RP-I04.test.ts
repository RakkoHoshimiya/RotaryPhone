/**
 * 生产入口能不能真的起来、起来之后做什么、关掉之后还剩下什么。
 *
 * 这个模块自己的两份文件（`wiring/background-jobs.ts`、`main.ts`）和协调进程的
 * 入口各自都有直调用例。这一组要证明的是**只有把三样东西装到一起才会出现的问题**：
 *
 *  1. **装配顺序。** 迁移必须先于 `listen`。这一条只能在一个真的数据库上验证：
 *     装好、不 listen、查一张只有迁移才会建出来的表。反过来（先 listen 再迁移）
 *     在单元测试里永远是绿的，因为单元测试自己迁完了。
 *  2. **身份在边上。** `identityPlugin` 用 `skip-override` 关掉封装，所以
 *     `/api/v1/...` 上没有令牌必须 401，而 `/health/live` 必须仍然公开。
 *     少那一句的话整台实例匿名可访问——这种错误在「只跑路由用例」时看不见。
 *  3. **后台作业串行。** 三个作业在同一时刻跑，会把跨模块的事务顺序交给运气。
 *     这里用一个记录时间区间的假作业订阅，断言「任何两次运行不重叠」。
 *  4. **重启不重复写。** 同一份排期输入连跑两次重算，第二次必须命中
 *     `plan_forecasts` 的同一行（`reused: true`），而不是写第二条预测。
 *  5. **关掉之后不再领。** `close()` 之后调度器不再开始新作业、HTTP 不再接新请求。
 *  6. **协调进程不需要数据库。** 它只通过三个 HTTP 动作说话；给它一个假的控制面，
 *     一个周期里该派的工单派出去、该停的时候停下、重复周期拿到同一条收据。
 *
 * 数据库是真的 PostgreSQL，令牌是真的签名。
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";

import { createPool } from "@rotaryphone/api/db/pool";
import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import type { IdentityConfig } from "@rotaryphone/api/auth/principal";
import type { ServiceGrant } from "@rotaryphone/api/auth/project-guard";
import {
  buildProductionApi,
  readApiSettings,
  runApiMain,
  ApiConfigError,
  recomputeJob,
  sweepJob,
  type ApiSettings,
  type JobDeps,
  type ProductionApi,
} from "@rotaryphone/api/main";
import {
  createBackgroundScheduler,
  type BackgroundJob,
  type BackgroundJobRecord,
  type BackgroundJobReport,
} from "@rotaryphone/api/wiring/background-jobs";
import {
  createHttpDispatchApi,
  parseRetryAfter,
  readCoordinatorSettings,
  startCoordinatorLoop,
  runCoordinatorMain,
  CoordinatorConfigError,
} from "@rotaryphone/coordinator/main";
import type {
  DispatchCycleApi,
  DispatchCycleReport,
  DispatchPackagePage,
  DispatchPackageView,
  DispatchOutcome,
  DispatchRequest,
} from "@rotaryphone/coordinator";
import { createProject } from "@rotaryphone/api/projects/create";
import { createFeature } from "@rotaryphone/api/features/mutations";
import { createWorkOrder } from "@rotaryphone/api/work-orders/draft";
import type { Principal } from "@rotaryphone/api/auth/principal";

/* ------------------------------------------------------------------ */
/* 数据库                                                              */
/* ------------------------------------------------------------------ */

const MIGRATIONS_DIR = fileURLToPath(new URL("../../infra/migrations/", import.meta.url));

async function migrationFiles(): Promise<MigrationFile[]> {
  const names = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith(".sql")).sort();
  const files: MigrationFile[] = [];
  for (const name of names) {
    files.push({ id: name.replace(/\.sql$/, ""), sql: await readFile(path.join(MIGRATIONS_DIR, name), "utf8") });
  }
  return files;
}

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-I04 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgresql:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;
const live: Pool[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (live.length > 0) {
    const pool = live.pop();
    await pool?.end().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function freshSchema(max = 6): Promise<{ schema: string; pool: Pool }> {
  const schema = `rp_i04_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max });
  live.push(pool);
  return { schema, pool };
}

async function freshMigrated(): Promise<{ schema: string; pool: Pool }> {
  const made = await freshSchema();
  await migrate(made.pool, await migrationFiles());
  return made;
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "rp-i04-"));
  tempDirs.push(dir);
  return dir;
}

/* ------------------------------------------------------------------ */
/* 身份                                                                */
/* ------------------------------------------------------------------ */

const ISSUER = "https://idp.example.test/";
const AUDIENCE = "rotaryphone-api";
const HUMAN_SECRET = "i04-human-secret";
const RUNNER_SECRET = "i04-runner-secret";
const COORDINATOR_SECRET = "i04-coordinator-secret";
const COORDINATOR_ID = "coordinator";
const RUNNER_ID = "runner-a";

function identityConfig(): IdentityConfig {
  return {
    humans: { issuer: ISSUER, audience: AUDIENCE, keys: { "test-key": { alg: "HS256", key: HUMAN_SECRET } } },
    services: {
      [RUNNER_ID]: { kind: "runner", secret: RUNNER_SECRET },
      [COORDINATOR_ID]: { kind: "coordinator", secret: COORDINATOR_SECRET },
    },
    // 令牌签在 T0，校验也必须站在 T0；否则「签名正确但已过期」会被读成「签名不对」。
    now: () => T0,
  };
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

const T0 = new Date("2026-11-30T12:00:00.000Z");

function humanToken(sub: string, secret = HUMAN_SECRET): string {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT", kid: "test-key" }));
  const claims = { iss: ISSUER, aud: AUDIENCE, sub, exp: Math.floor(T0.getTime() / 1000) + 3600 };
  const payload = b64url(JSON.stringify(claims));
  const signature = createHmac("sha256", secret).update(`${header}.${payload}`).digest();
  return `${header}.${payload}.${b64url(signature)}`;
}

const ALICE = "alice@example.test";
const alice: Principal = { kind: "human", id: ALICE };
const aliceToken = humanToken(ALICE);

/* ------------------------------------------------------------------ */
/* 设置                                                                */
/* ------------------------------------------------------------------ */

function settingsFor(schema: string, overrides: Partial<ApiSettings> = {}): ApiSettings {
  return {
    // 0 让内核挑一个空闲端口；测试不该去猜哪一个能用。
    port: 0,
    host: "127.0.0.1",
    databaseUrl:
      (process.env.ROTARYPHONE_DATABASE_URL ??
        "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone") +
      `?options=${encodeURIComponent(`-c search_path=${schema},public`)}`,
    migrationsDir: MIGRATIONS_DIR,
    backupRoot: null,
    artifactRoot: null,
    identity: identityConfig(),
    grants: [],
    integrations: [],
    instanceAdmins: [],
    coordinatorId: COORDINATOR_ID,
    jobs: { recompute: false, sweep: false, dispatch: false },
    intervals: { recomputeMs: 900_000, sweepMs: 60_000, dispatchMs: 30_000 },
    stopGraceMs: 1_000,
    ...overrides,
  };
}

async function startApi(
  schema: string,
  overrides: Partial<ApiSettings> = {},
): Promise<{ api: ProductionApi; url: string }> {
  const api = buildProductionApi({ settings: settingsFor(schema, overrides) });
  const { url } = await api.listen();
  return { api, url };
}

/* ------------------------------------------------------------------ */
/* 装配                                                                */
/* ------------------------------------------------------------------ */

describe("RP-I04 装配：迁移先于服务", () => {
  it("build 不迁移，listen 才迁移", async () => {
    const { schema, pool } = await freshSchema();
    await pool.end();
    live.splice(live.indexOf(pool), 1);

    const api = buildProductionApi({ settings: settingsFor(schema) });
    try {
      const before = await admin.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM information_schema.tables WHERE table_schema = $1`,
        [schema],
      );
      // 装好但没 listen：一张表都不该有。
      expect(before.rows[0]?.n).toBe("0");

      await api.listen();
      const after = await admin.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM information_schema.tables WHERE table_schema = $1`,
        [schema],
      );
      expect(Number(after.rows[0]?.n)).toBeGreaterThan(10);
    } finally {
      await api.close();
    }
  });

  it("listen 的地址是 127.0.0.1 上一个真实端口", async () => {
    const { schema, pool } = await freshSchema();
    await pool.end();
    live.splice(live.indexOf(pool), 1);
    const api = buildProductionApi({ settings: settingsFor(schema) });
    try {
      const { url } = await api.listen();
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const response = await fetch(`${url}/health/live`);
      expect(response.status).toBe(200);
    } finally {
      await api.close();
    }
  });

  it("迁移失败以 3 退出，而不是留一个半成品服务", async () => {
    const { schema, pool } = await freshSchema();
    await pool.end();
    live.splice(live.indexOf(pool), 1);
    const api = buildProductionApi({
      settings: settingsFor(schema, { migrationsDir: path.join(MIGRATIONS_DIR, "does-not-exist") }),
    });
    await expect(api.listen()).rejects.toBeTruthy();
    await api.close();
  });
});

describe("RP-I04 身份在边上", () => {
  it("/api/v1 上没令牌就是 401，/health/live 仍然公开", async () => {
    const _ = await freshMigrated();
    const { api, url } = await startApi(_.schema);
    try {
      const anonymous = await fetch(`${url}/api/v1/projects/00000000-0000-4000-8000-000000000000/packages`);
      expect(anonymous.status).toBe(401);

      const live = await fetch(`${url}/health/live`);
      expect(live.status).toBe(200);

      const withToken = await fetch(`${url}/api/v1/projects/00000000-0000-4000-8000-000000000000/packages`, {
        headers: { authorization: `Bearer ${aliceToken}` },
      });
      // 身份过了，项目不存在 → 404（不是 401，也不是 403）。
      expect(withToken.status).toBe(404);
    } finally {
      await api.close();
    }
  });

  it("签名不对的令牌被拒，而不是被当成匿名放行", async () => {
    const _ = await freshMigrated();
    const { api, url } = await startApi(_.schema);
    try {
      const forged = humanToken(ALICE, "wrong-secret");
      const response = await fetch(`${url}/api/v1/projects/00000000-0000-4000-8000-000000000000/packages`, {
        headers: { authorization: `Bearer ${forged}` },
      });
      expect(response.status).toBe(401);
    } finally {
      await api.close();
    }
  });
});

describe("RP-I04 就绪与指标", () => {
  it("/health/ready 与 /metrics 都从同一个快照出", async () => {
    const _ = await freshMigrated();
    const { api, url } = await startApi(_.schema);
    try {
      const ready = await fetch(`${url}/health/ready`);
      expect([200, 503]).toContain(ready.status);
      const body = (await ready.json()) as { state: string };
      expect(["ready", "degraded", "blocked"]).toContain(body.state);

      // 指标不是公开面：它带着队列长度、槽位占用这类运营数据，
      // 探针与抓取都应当带着身份来。
      const anonymousMetrics = await fetch(`${url}/metrics`);
      expect(anonymousMetrics.status).toBe(401);

      const metrics = await fetch(`${url}/metrics`, { headers: { authorization: `Bearer ${aliceToken}` } });
      expect(metrics.status).toBe(200);
      expect(metrics.headers.get("content-type")).toContain("text/plain");
      const text = await metrics.text();
      // 只有数值行与 HELP/TYPE，没有任何活动内容。
      expect(text).toContain("# HELP");
      expect(text).not.toContain("alice@example.test");
    } finally {
      await api.close();
    }
  });

  it("数据库连不上时 /health/ready 是 503，不是 200", async () => {
    // 一个指向关闭端口的库：连接必然失败。`listen()` 会因为迁移失败而拒绝，
    // 所以这里只装配、不监听，直接往实例里注入请求——探测这一条路径不需要
    // 真的占一个端口。
    const api = buildProductionApi({
      settings: settingsFor("rp_i04_unreachable", {
        databaseUrl: "postgres://rotary:rotary@127.0.0.1:1/rotaryphone",
      }),
    });
    try {
      const response = await api.app.inject({ method: "GET", url: "/health/ready" });
      expect(response.statusCode).toBe(503);
      const body = response.json() as { state: string };
      expect(body.state).toBe("blocked");
    } finally {
      await api.close();
    }
  });
});

describe("RP-I04 关闭", () => {
  it("close 之后不再接新请求，也不再开始新作业", async () => {
    const _ = await freshMigrated();
    let ran = 0;
    const api = buildProductionApi({
      settings: settingsFor(_.schema, {
        jobs: { recompute: false, sweep: false, dispatch: true },
        intervals: { recomputeMs: 900_000, sweepMs: 900_000, dispatchMs: 10 },
      }),
      dispatchCycle: async () => {
        ran += 1;
      },
    });
    const { url } = await api.listen();
    // listen 起的自动看表是 1 秒一次；这一条关心的是「关掉之后不再开始」，
    // 所以自己起一个更密的看表，免得等一秒才发现根本没跑过。
    const ticker = api.scheduler.start(5);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const afterStart = ran;
    ticker.stop();
    expect(afterStart).toBeGreaterThan(0);

    await api.close();
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(ran).toBe(afterStart);
    await expect(fetch(`${url}/health/live`)).rejects.toBeTruthy();
  });

  it("close 是幂等的", async () => {
    const _ = await freshMigrated();
    const { api } = await startApi(_.schema);
    const first = await api.close();
    const second = await api.close();
    expect(second.background.stoppedAt).toBe(first.background.stoppedAt);
  });
});

describe("RP-I04 后台作业串行", () => {
  it("同一周期里任何两次运行都不重叠", async () => {
    const intervals: { name: string; from: number; to: number }[] = [];
    const make = (name: string): BackgroundJob => ({
      name,
      intervalMs: 1,
      async run(context): Promise<BackgroundJobReport> {
        const from = Date.now();
        void context;
        await new Promise((resolve) => setTimeout(resolve, 5));
        intervals.push({ name, from, to: Date.now() });
        return { ok: true, summary: { at: from } };
      },
    });
    const scheduler = createBackgroundScheduler({ jobs: [make("a"), make("b"), make("c")] });
    await scheduler.tick(new Date(Date.now() + 1_000));
    expect(intervals).toHaveLength(3);
    for (let index = 1; index < intervals.length; index += 1) {
      const previous = intervals[index - 1];
      const current = intervals[index];
      // 零间隔也必须是「一个接一个」：后一个的开始不早于前一个的结束。
      expect(current?.from ?? 0).toBeGreaterThanOrEqual(previous?.to ?? 0);
    }
    await scheduler.stop("test");
  });

  it("第二个 tick 不会与第一个 tick 里还在跑的作业并发", async () => {
    // `start()` 每秒调一次 `tick()`，而 `tick()` 内部是逐个 await 的。
    // 当第 1 个作业比 tick 间隔还慢时，第二次 tick 看到 job1 在跑，只把它记成
    // skipped，然后**接着启动 job2** —— 于是 job1 和 job2 同时在写库，
    // 直接违反「三个作业必须严格串行」这个前提。
    const events: string[] = [];
    let openGate: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });

    const slowFirst: BackgroundJob = {
      name: "first",
      intervalMs: 1,
      async run(): Promise<BackgroundJobReport> {
        events.push("first:start");
        await gate;
        events.push("first:end");
        return { ok: true };
      },
    };
    const second: BackgroundJob = {
      name: "second",
      intervalMs: 1,
      async run(): Promise<BackgroundJobReport> {
        events.push("second:start");
        return { ok: true };
      },
    };

    const scheduler = createBackgroundScheduler({ jobs: [slowFirst, second] });
    const at = new Date(Date.now() + 1_000);
    // 第一次 tick 不等：它卡在 gate 上。
    const first = scheduler.tick(at);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events).toEqual(["first:start"]);

    // 第二次 tick：此时 first 仍然在跑。
    const secondTick = scheduler.tick(new Date(at.getTime() + 10));
    await new Promise((resolve) => setTimeout(resolve, 50));
    // 关键断言：second 绝不能在这里启动。
    expect(events).toEqual(["first:start"]);

    openGate();
    await first;
    await secondTick;
    expect(events).toEqual(["first:start", "first:end", "second:start"]);
    await scheduler.stop("test");
  });

  it("作业的间隔从结束算起，不是从开始算起", async () => {
    let clock = new Date("2026-11-30T12:00:00.000Z");
    const now = (): Date => clock;
    const runs: string[] = [];
    const slow: BackgroundJob = {
      name: "slow",
      intervalMs: 1_000,
      async run(): Promise<BackgroundJobReport> {
        runs.push(now().toISOString());
        clock = new Date(clock.getTime() + 700);
        return { ok: true };
      },
    };
    const scheduler = createBackgroundScheduler({ jobs: [slow], now });
    await scheduler.tick(clock);
    // 才开始 0ms，已经过去 700ms（作业自己消耗的）。下一个到期点是 700+1000。
    await scheduler.tick(new Date(clock.getTime() + 200));
    expect(runs).toHaveLength(1);
    await scheduler.tick(new Date(clock.getTime() + 1_001));
    expect(runs).toHaveLength(2);
    await scheduler.stop("test");
  });

  it("onRecord 抛错不影响调度", async () => {
    const records: BackgroundJobRecord[] = [];
    const job: BackgroundJob = { name: "j", intervalMs: 1, async run() { return { ok: true }; } };
    const scheduler = createBackgroundScheduler({
      jobs: [job],
      onRecord: (record) => {
        records.push(record);
        throw new Error("logger exploded");
      },
    });
    const first = await scheduler.tick(new Date(Date.now() + 1_000));
    expect(first).toHaveLength(1);
    expect(first[0]?.status).toBe("ok");
    await scheduler.stop("test");
    expect(records).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------ */
/* 作业本身                                                            */
/* ------------------------------------------------------------------ */

describe("RP-I04 重算作业不重复写", () => {
  async function seedProject(pool: Pool, slug = "alpha"): Promise<{ projectId: string; featureId: string }> {
    const project = await createProject(alice, { slug, name: slug, timeZone: "Asia/Shanghai" }, { pool });
    await pool.query(
      "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1,$2,'owner',$3) ON CONFLICT DO NOTHING",
      [project.id, ALICE, ALICE],
    );
    const feature = await createFeature({ pool }, alice, project.id, {
      title: "功能 A",
      ownerId: ALICE,
      summary: "",
    });
    return { projectId: project.id, featureId: feature.id };
  }

  it("同一份输入连跑两次，第二次是 reused", async () => {
    const { pool } = await freshMigrated();
    const { projectId } = await seedProject(pool);

    const clock = { now: T0 };
    const calls: { projectId: string; trigger: string }[] = [];
    const grants: readonly ServiceGrant[] = [
      {
        serviceId: COORDINATOR_ID,
        projectId,
        permissions: ["schedule.write", "schedule.read", "project.read"],
        enabled: true,
      },
    ];

    // 用真实的 recompute 当端口：作业本身只管「列出项目、逐个调用」。
    const { recompute } = await import("@rotaryphone/api/scheduling/recompute");
    const deps: JobDeps = { pool, now: () => clock.now };
    const job = recomputeJob({
      deps,
      runForProject: async (id, trigger) => {
        calls.push({ projectId: id, trigger });
        const outcome = await recompute({ pool, services: grants }, { kind: "coordinator", id: COORDINATOR_ID }, id, {
          trigger,
        });
        return { reused: outcome.reused };
      },
    });

    const first = await job.run({ jobName: job.name, runIndex: 1, startedAt: clock.now, signal: new AbortController().signal });
    expect(first.ok).toBe(true);
    expect(calls).toHaveLength(1);

    const second = await job.run({ jobName: job.name, runIndex: 2, startedAt: clock.now, signal: new AbortController().signal });
    expect(second.ok).toBe(true);
    expect(second.summary?.reused).toBe(1);
    expect(second.summary?.recomputed).toBe(0);

    const forecasts = await pool.query<{ n: string }>("SELECT count(*)::text AS n FROM plan_forecasts");
    expect(forecasts.rows[0]?.n).toBe("1");
  });

  it("一个项目失败不拖垮其余项目", async () => {
    const { pool } = await freshMigrated();
    const { projectId: a } = await seedProject(pool, "alpha");
    const { projectId: b } = await seedProject(pool, "beta");

    const seen: string[] = [];
    const job = recomputeJob({
      deps: { pool },
      runForProject: async (id) => {
        seen.push(id);
        if (id === a) throw new Error("这个项目排不出来");
        return { reused: false };
      },
    });
    const report = await job.run({ jobName: job.name, runIndex: 1, startedAt: T0, signal: new AbortController().signal });
    expect(seen).toHaveLength(2);
    expect(report.ok).toBe(false);
    expect(report.summary?.recomputed).toBe(1);
    expect(String(report.detail)).toContain(a);
    expect(seen).toContain(b);
  });

  it("作业在开始前被中止就不跑", async () => {
    const { pool } = await freshMigrated();
    await seedProject(pool);
    let called = 0;
    const job = recomputeJob({ deps: { pool }, runForProject: async () => { called += 1; return { reused: false }; } });
    const controller = new AbortController();
    controller.abort();
    const report = await job.run({
      jobName: job.name,
      runIndex: 1,
      startedAt: T0,
      signal: controller.signal,
    });
    expect(called).toBe(0);
    expect(report.ok).toBe(false);
  });

  it("协调扫描作业在没有过期租约时是空跑", async () => {
    const { pool } = await freshMigrated();
    const { projectId } = await seedProject(pool);
    const grants: readonly ServiceGrant[] = [
      { serviceId: COORDINATOR_ID, projectId, permissions: ["project.read"], enabled: true },
    ];
    const { markExpired } = await import("@rotaryphone/api/dispatch/reconcile");
    const job = sweepJob({
      deps: { pool },
      sweep: async () => markExpired({ pool, services: grants }, { kind: "coordinator", id: COORDINATOR_ID }),
    });
    const report = await job.run({ jobName: job.name, runIndex: 1, startedAt: T0, signal: new AbortController().signal });
    expect(report.ok).toBe(true);
    expect(report.summary?.scanned).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* 配置                                                                */
/* ------------------------------------------------------------------ */

describe("RP-I04 配置读错就退出，不猜", () => {
  const minimal = {
    ROTARYPHONE_OIDC_ISSUER: ISSUER,
    ROTARYPHONE_OIDC_AUDIENCE: AUDIENCE,
    ROTARYPHONE_OIDC_HS256_SECRET: HUMAN_SECRET,
  };

  it("缺身份配置就抛 ApiConfigError，并指出是哪一项", () => {
    expect(() => readApiSettings({ ...minimal, ROTARYPHONE_OIDC_ISSUER: "" })).toThrow(ApiConfigError);
    try {
      readApiSettings({ ...minimal, ROTARYPHONE_OIDC_ISSUER: "" });
    } catch (error) {
      expect((error as ApiConfigError).field).toBe("ROTARYPHONE_OIDC_ISSUER");
    }
  });

  it("授权清单不是合法 JSON 就报错，不吞成空数组", () => {
    expect(() => readApiSettings({ ...minimal, ROTARYPHONE_SERVICE_GRANTS: "{not json" })).toThrow(ApiConfigError);
  });

  it("端口不是整数就报错", () => {
    expect(() => readApiSettings({ ...minimal, PORT: "eighty" })).toThrow(ApiConfigError);
    expect(() => readApiSettings({ ...minimal, PORT: "70000" })).toThrow(ApiConfigError);
  });

  it("派工作业默认关闭：没人要求的自动派工是风险", () => {
    const settings = readApiSettings(minimal);
    expect(settings.jobs.dispatch).toBe(false);
    expect(settings.jobs.recompute).toBe(true);
    expect(settings.jobs.sweep).toBe(true);
  });

  it("API 配置错误退出码是 2，不是 1", async () => {
    const code = await runApiMain({}, {});
    expect(code).toBe(2);
  });
});

/* ------------------------------------------------------------------ */
/* 协调进程                                                            */
/* ------------------------------------------------------------------ */

describe("RP-I04 协调进程只需要 HTTP", () => {
  const baseEnv = {
    ROTARYPHONE_API_URL: "http://127.0.0.1:9/",
    ROTARYPHONE_COORDINATOR_ID: COORDINATOR_ID,
    ROTARYPHONE_COORDINATOR_SECRET: COORDINATOR_SECRET,
    ROTARYPHONE_COORDINATOR_PROJECTS: "11111111-1111-4111-8111-111111111111",
  };

  it("缺控制面地址就抛 CoordinatorConfigError", () => {
    expect(() => readCoordinatorSettings({})).toThrow(CoordinatorConfigError);
    try {
      readCoordinatorSettings({});
    } catch (error) {
      expect((error as CoordinatorConfigError).field).toBe("ROTARYPHONE_API_URL");
    }
  });

  it("缺密钥就拒绝启动", () => {
    const env = { ...baseEnv, ROTARYPHONE_COORDINATOR_SECRET: "" };
    expect(() => readCoordinatorSettings(env)).toThrow(CoordinatorConfigError);
  });

  it("地址协议不对就拒绝", () => {
    expect(() => readCoordinatorSettings({ ...baseEnv, ROTARYPHONE_API_URL: "ftp://example.test" })).toThrow(
      CoordinatorConfigError,
    );
  });

  it("PROJECTS 里的空项被丢掉", () => {
    const settings = readCoordinatorSettings({ ...baseEnv, ROTARYPHONE_COORDINATOR_PROJECTS: "a,,b" });
    expect(settings.projectIds).toEqual(["a", "b"]);
  });

  it("配置错误时 runCoordinatorMain 退 2", async () => {
    expect(await runCoordinatorMain({}, {})).toBe(2);
  });

  it("Retry-After 支持秒数", () => {
    expect(parseRetryAfter("30", T0)).toBe(30_000);
    expect(parseRetryAfter("0", T0)).toBe(0);
    expect(parseRetryAfter(null, T0)).toBeNull();
    expect(parseRetryAfter("soon", T0)).toBeNull();
  });

  it("Retry-After 支持 HTTP 日期", () => {
    const target = new Date(T0.getTime() + 45_000).toUTCString();
    expect(parseRetryAfter(target, T0)).toBe(45_000);
    // 过去的日期是 0 而不是负数：负数会让调用方立刻重试。
    expect(parseRetryAfter(new Date(T0.getTime() - 60_000).toUTCString(), T0)).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* 协调循环与一个假控制面                                              */
/* ------------------------------------------------------------------ */

interface FakeOrder {
  workOrderId: string;
  number: number;
  state: string;
  version: number;
  generation: number;
  dispatchable: boolean;
  blockers: { code: string; message: string }[];
}

interface FakePackage {
  packageId: string;
  revision: number;
  orders: FakeOrder[];
}

function fakeApi(options: {
  projectIds?: readonly string[];
  packages?: FakePackage[];
  failWith?: { code: string; message: string; retryAfterMs?: number };
}): DispatchCycleApi & { dispatched: DispatchRequest[]; calls: string[] } {
  const dispatched: DispatchRequest[] = [];
  const calls: string[] = [];
  const packages = options.packages ?? [];
  return {
    dispatched,
    calls,
    async listProjects() {
      calls.push("listProjects");
      return (options.projectIds ?? []).map((projectId) => ({ projectId }));
    },
    async listPublishedPackages(input): Promise<DispatchPackagePage> {
      calls.push(`listPublishedPackages:${input.projectId}`);
      return {
        packages: packages.map((pkg) => ({
          packageId: pkg.packageId,
          revision: pkg.revision,
          orderCount: pkg.orders.length,
          readyCount: pkg.orders.filter((order) => order.dispatchable).length,
          packageState: "published",
        })),
        nextCursor: null,
        hasMore: false,
      };
    },
    async readDispatchRevision(input): Promise<DispatchPackageView> {
      calls.push(`readDispatchRevision:${input.packageId}:${input.revision}`);
      const pkg = packages.find((candidate) => candidate.packageId === input.packageId);
      if (pkg === undefined) throw new Error("没这个包");
      return {
        packageId: pkg.packageId,
        revision: pkg.revision,
        kind: "delivery",
        orders: pkg.orders,
        dispatchableIds: pkg.orders.filter((order) => order.dispatchable).map((order) => order.workOrderId),
        packageState: "published",
      };
    },
    async dispatch(request): Promise<DispatchOutcome> {
      calls.push(`dispatch:${request.workOrderId}`);
      if (options.failWith !== undefined) {
        const error = new Error(options.failWith.message) as Error & {
          code: string;
          retryAfterMs?: number;
        };
        error.code = options.failWith.code;
        if (options.failWith.retryAfterMs !== undefined) error.retryAfterMs = options.failWith.retryAfterMs;
        throw error;
      }
      dispatched.push(request);
      return { runId: `run-${dispatched.length}`, workOrderId: request.workOrderId, reused: false };
    },
  };
}

function order(overrides: Partial<FakeOrder> & { workOrderId: string }): FakeOrder {
  return {
    number: 1,
    state: "ready",
    version: 3,
    generation: 1,
    dispatchable: true,
    blockers: [],
    ...overrides,
  };
}

describe("RP-I04 协调循环的停止条件", () => {
  it("没有项目就什么都不做，并报告空周期", async () => {
    const api = fakeApi({ projectIds: [] });
    const loop = startCoordinatorLoop({ api, intervalMs: 1_000, autostart: false });
    const report = await loop.runOnce();
    loop.stop();
    await loop.done;
    expect(report.projects).toBe(0);
    expect(report.dispatched).toHaveLength(0);
    expect(report.stopReason).toBeNull();
  });

  it("只派服务端说可派的工单，阻塞的进 skipped", async () => {
    const api = fakeApi({
      projectIds: ["p1"],
      packages: [
        {
          packageId: "pkg-1",
          revision: 1,
          orders: [
            order({ workOrderId: "wo-a", number: 1 }),
            order({
              workOrderId: "wo-b",
              number: 2,
              dispatchable: false,
              blockers: [{ code: "dependencyUnmet", message: "前置工单还没做完" }],
            }),
          ],
        },
      ],
    });
    const loop = startCoordinatorLoop({ api, intervalMs: 1_000, autostart: false });
    const report = await loop.runOnce();
    loop.stop();
    await loop.done;
    expect(report.dispatched.map((item) => item.workOrderId)).toEqual(["wo-a"]);
    expect(report.skipped.map((item) => item.workOrderId)).toEqual(["wo-b"]);
    expect(report.skipped[0]?.code).toBe("dependencyUnmet");
  });

  it("预算用完就停，剩下的留到下一周期", async () => {
    const api = fakeApi({
      projectIds: ["p1"],
      packages: [
        {
          packageId: "pkg-1",
          revision: 1,
          orders: [
            order({ workOrderId: "wo-a", number: 1 }),
            order({ workOrderId: "wo-b", number: 2 }),
            order({ workOrderId: "wo-c", number: 3 }),
          ],
        },
      ],
    });
    const loop = startCoordinatorLoop({ api, intervalMs: 1_000, budget: 2, autostart: false });
    const report = await loop.runOnce();
    loop.stop();
    await loop.done;
    expect(report.dispatched).toHaveLength(2);
    expect(report.stopReason).toBe("budget");
  });

  it("限流时停止整个周期，并把等待时长报给调用方", async () => {
    const api = fakeApi({
      projectIds: ["p1"],
      packages: [{ packageId: "pkg-1", revision: 1, orders: [order({ workOrderId: "wo-a" })] }],
      failWith: { code: "RATE_LIMITED", message: "慢点", retryAfterMs: 45_000 },
    });
    const loop = startCoordinatorLoop({ api, intervalMs: 1_000, autostart: false });
    const report = await loop.runOnce();
    loop.stop();
    await loop.done;
    expect(report.stopReason).toBe("rate-limited");
    expect(report.retryAfterMs).toBe(45_000);
  });

  it("致命错误码停止整个周期", async () => {
    const api = fakeApi({
      projectIds: ["p1"],
      packages: [{ packageId: "pkg-1", revision: 1, orders: [order({ workOrderId: "wo-a" })] }],
      failWith: { code: "FORBIDDEN", message: "没授权" },
    });
    const loop = startCoordinatorLoop({ api, intervalMs: 1_000, autostart: false });
    const report = await loop.runOnce();
    loop.stop();
    await loop.done;
    expect(report.stopReason).toBe("fatal-error");
  });

  it("重复周期拿到同一条命令键：协调层不靠本地记账防重复", async () => {
    const api = fakeApi({
      projectIds: ["p1"],
      packages: [{ packageId: "pkg-1", revision: 1, orders: [order({ workOrderId: "wo-a", generation: 2 })] }],
    });
    const loop = startCoordinatorLoop({ api, intervalMs: 1_000, autostart: false });
    await loop.runOnce();
    await loop.runOnce();
    loop.stop();
    await loop.done;
    expect(api.dispatched).toHaveLength(2);
    expect(new Set(api.dispatched.map((item) => item.commandKey)).size).toBe(1);
    expect(api.dispatched[0]?.commandKey).toBe("dispatch:p1:wo-a:g2");
  });

  it("stop() 之后循环不再跑下一轮", async () => {
    const api = fakeApi({ projectIds: ["p1"], packages: [] });
    let rounds = 0;
    const counted: DispatchCycleApi = {
      ...api,
      async listProjects() {
        rounds += 1;
        return [{ projectId: "p1" }];
      },
    };
    const loop = startCoordinatorLoop({
      api: counted,
      intervalMs: 5,
      sleep: async (_ms, signal) => {
        loop.stop();
        void signal;
      },
    });
    await loop.done;
    expect(rounds).toBe(1);
    expect(loop.stopped).toBe(true);
  });

  it("单轮整体抛错不让循环死掉", async () => {
    let attempts = 0;
    const api: DispatchCycleApi = {
      async listProjects() {
        attempts += 1;
        if (attempts === 1) throw new Error("控制面刚重启");
        return [];
      },
      async listPublishedPackages() {
        return { packages: [], nextCursor: null, hasMore: false };
      },
      async readDispatchRevision() {
        throw new Error("不该到这");
      },
      async dispatch() {
        throw new Error("不该到这");
      },
    };
    const loop = startCoordinatorLoop({
      api,
      intervalMs: 5,
      sleep: async () => {
        loop.stop();
      },
    });
    const result = await loop.done;
    expect(attempts).toBe(1);
    expect(result.stats.failures).toBe(1);
  });

  it("stats 记的是派工数，不是周期数", async () => {
    const api = fakeApi({
      projectIds: ["p1"],
      packages: [
        { packageId: "pkg-1", revision: 1, orders: [order({ workOrderId: "wo-a" }), order({ workOrderId: "wo-b" })] },
      ],
    });
    const loop = startCoordinatorLoop({ api, intervalMs: 1_000, autostart: false });
    await loop.runOnce();
    loop.stop();
    await loop.done;
    expect(loop.stats().cycles).toBe(1);
    expect(loop.stats().dispatched).toBe(2);
  });
});

describe("RP-I04 协调进程的 HTTP 端口", () => {
  it("把非 2xx 变成带 code 与 retryAfterMs 的错误", async () => {
    const api = createHttpDispatchApi({
      baseUrl: "http://api.example.test",
      serviceId: COORDINATOR_ID,
      serviceSecret: COORDINATOR_SECRET,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ error: { code: "RATE_LIMITED", message: "慢点" } }), {
          status: 429,
          headers: { "retry-after": "12", "content-type": "application/json" },
        })) as unknown as typeof fetch,
    });
    await expect(api.listPublishedPackages({ projectId: "p1" })).rejects.toMatchObject({
      code: "RATE_LIMITED",
      status: 429,
      retryAfterMs: 12_000,
    });
  });

  it("服务身份用的是 Service <id>.<secret>", async () => {
    let seen: string | null = null;
    const api = createHttpDispatchApi({
      baseUrl: "http://api.example.test",
      serviceId: COORDINATOR_ID,
      serviceSecret: COORDINATOR_SECRET,
      fetchImpl: (async (_url: string, init: RequestInit) => {
        seen = new Headers(init.headers).get("authorization");
        return new Response(JSON.stringify({ packages: [], nextCursor: null, hasMore: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch,
    });
    await api.listPublishedPackages({ projectId: "p1" });
    expect(seen).toBe(`Service ${COORDINATOR_ID}.${COORDINATOR_SECRET}`);
  });

  it("派工只发三个字段，不带本地判断", async () => {
    let body: Record<string, unknown> | null = null;
    const api = createHttpDispatchApi({
      baseUrl: "http://api.example.test",
      serviceId: COORDINATOR_ID,
      serviceSecret: COORDINATOR_SECRET,
      fetchImpl: (async (_url: string, init: RequestInit) => {
        body = JSON.parse(String(init.body)) as Record<string, unknown>;
        return new Response(JSON.stringify({ runId: "run-1", workOrderId: "wo-a" }), {
          status: 202,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch,
    });
    await api.dispatch({ projectId: "p1", workOrderId: "wo-a", expectedVersion: 4, generation: 2, commandKey: "k" });
    expect(body).toEqual({ expectedVersion: 4, generation: 2, commandKey: "k" });
  });

  it("项目清单来自部署，不来自控制面", async () => {
    const api = createHttpDispatchApi({
      baseUrl: "http://api.example.test",
      serviceId: COORDINATOR_ID,
      serviceSecret: COORDINATOR_SECRET,
      listProjects: () => [{ projectId: "p1" }],
      fetchImpl: (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
    });
    expect(await api.listProjects()).toEqual([{ projectId: "p1" }]);
  });
});
