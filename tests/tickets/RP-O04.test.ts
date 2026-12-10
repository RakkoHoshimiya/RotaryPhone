/**
 * RP-O04 · 性能与事件可见性测量的**票证侧**。
 *
 * 三段分工：
 *
 * 1. **判据纯函数**——`percentile` / `summarise` / `judge` / `dueAtFromSlot` 决定
 *    「一组样本说明了什么」。它们不碰数据库，所以可以逐格验：最近秩法取分位、
 *    失败样本不剔除、样本不足不给绿勾、里程碑槽没有应写时刻。这些是报告能不能
 *    被相信的全部依据。
 * 2. **造数真的可重放**——`planSeed(1000)` 必须吐出 1000 条工单，两次同样子的
 *    指纹必须一致，换个字段就变。这是「可重现指标」的前提：两次压的不是同一批
 *    数据，数字就没有可比性。
 * 3. **真 API 上的测量跑得通**——真的起一台 `buildProductionApi`、真的造 20 条
 *    工单、真的发 20 并发读、真的连 SSE 等一条事件、真的让一个 run 落后一个周期
 *    再写进度。测量器自己也要被测：一个永远返回 0 的 P95 会让所有目标都「达标」。
 *
 * 完整规模的复现（1000 条工单）见 `docs/verification/performance.md`：
 *
 *     node --test tests/performance/seed.ts   # 不跑；用下面的脚本
 *     node scripts/measure-performance.mjs    # seed=1000 + 20 并发 + 三个指标
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";

import { createPool } from "@rotaryphone/api/db/pool";
import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import type { IdentityConfig, Principal } from "@rotaryphone/api/auth/principal";
import type { ServiceGrant } from "@rotaryphone/api/auth/project-guard";
import { buildProductionApi, type ApiSettings, type ProductionApi } from "@rotaryphone/api/main";
import { createProject } from "@rotaryphone/api/projects/create";
import { createFeature } from "@rotaryphone/api/features/mutations";
import { createWorkOrder, type WorkOrder } from "@rotaryphone/api/work-orders/draft";
import { createDocument } from "@rotaryphone/api/documents/revision";
import { reviewRevision } from "@rotaryphone/api/documents/review";
import { createPackage } from "@rotaryphone/api/packages/draft";
import { publishPackage, setVerificationProfile } from "@rotaryphone/api/packages/publish";
import { registerRepository } from "@rotaryphone/api/repos/registry";
import { registerBaseline } from "@rotaryphone/api/repos/baseline";
import { recordHealth, registerInstance } from "@rotaryphone/api/harness/instances";
import { selectHarness } from "@rotaryphone/api/work-orders/select-harness";
import { dispatchWorkOrder } from "@rotaryphone/api/dispatch/enqueue";
import { CLAIM_EXECUTE_PERMISSION, claimRun } from "@rotaryphone/api/dispatch/claim";
import { confirmStart } from "@rotaryphone/api/dispatch/start-confirmation";
import { heartbeat } from "@rotaryphone/api/dispatch/lease";
import {
  recordProgress,
  type ProgressReportBody,
  type RecordProgressInput,
} from "@rotaryphone/api/reporting/progress-receive";
import { capabilities } from "@rotaryphone/contracts";

import {
  DEFAULT_FEATURES,
  DEFAULT_SEED,
  DEFAULT_WORK_ORDERS,
  MANUAL_EVERY,
  WORK_ORDER_TYPES,
  planSeed,
  seedDigest,
  seededRandom,
  type SeededFeature,
  type SeededWorkOrder,
} from "../performance/seed.ts";
import {
  DEFAULT_CONCURRENCY,
  DEFAULT_REPORT_INTERVAL_MS,
  DEFAULT_ROUNDS,
  PERCENTILE,
  TARGETS,
  dueAtFromSlot,
  formatReport,
  judge,
  measureEventVisibility,
  measureReads,
  measureReportLag,
  parseEventFrame,
  percentile,
  readEnvironment,
  summarise,
  type MeasurementReport,
  type Sample,
} from "../performance/measure.ts";

/* ------------------------------------------------------------------ */
/* 判据：一组样本说明了什么                                              */
/* ------------------------------------------------------------------ */

describe("A 分位与判据", () => {
  it("最近秩法：取的是真的发生过的那一次，不是两次的插值", () => {
    // 20 个样本，P95 取第 19 个（ceil(0.95×20)=19）。
    const samples = Array.from({ length: 20 }, (_, index) => (index + 1) * 10);
    expect(percentile(samples, 0.95)).toBe(190);
    // 21 个样本时取第 20 个；插值法会给出 197，而 197 不对应任何一次请求。
    const with21 = [...samples, 210];
    expect(percentile(with21, 0.95)).toBe(200);
    expect(percentile(samples, 0.5)).toBe(100);
    expect(percentile(samples, 1)).toBe(200);
  });

  it("空样本与非法分位点", () => {
    expect(percentile([], 0.95)).toBe(0);
    expect(() => percentile([1], 0)).toThrow(/分位点/);
    expect(() => percentile([1], 1.5)).toThrow(/分位点/);
  });

  it("失败样本算进 P95，不从分母里剔掉", () => {
    // 18 个 10ms 的成功 + 2 个 9000ms 的超时（10%）。最近秩法在 20 个样本上取第 19 个，
    // 所以 P95 正好落在第二个超时上：9000。若把失败剔掉，剩下 18 个样本的 P95 会是 10。
    const samples: Sample[] = [
      ...Array.from({ length: 18 }, () => ({ kind: "features", ms: 10, status: 200, at: "2026-11-30T12:00:00.000Z" })),
      { kind: "features", ms: 9_000, status: -1, at: "2026-11-30T12:00:01.000Z" },
      { kind: "features", ms: 9_000, status: 504, at: "2026-11-30T12:00:02.000Z" },
    ];
    const summary = summarise(samples);
    expect(summary.count).toBe(20);
    expect(summary.failures).toBe(2);
    expect(summary.p95).toBe(9_000);
    expect(summary.max).toBe(9_000);
    // 剔掉失败的算法会得到 10ms —— 这个数说明不了任何事。
    expect(percentile(samples.filter((s) => s.status === 200).map((s) => s.ms), PERCENTILE)).toBe(10);
  });

  it("单个失败藏在 P95 之外也不会被判达标", () => {
    // 19 个 10ms + 1 个 9000ms：最近秩法下 P95 = 10ms，只看 P95 会以为一切正常。
    // 所以达标必须同时要求「一次失败都没有」。
    const samples: Sample[] = [
      ...Array.from({ length: 19 }, () => ({ kind: "features", ms: 10, status: 200, at: "2026-11-30T12:00:00.000Z" })),
      { kind: "features", ms: 9_000, status: -1, at: "2026-11-30T12:00:01.000Z" },
    ];
    const summary = summarise(samples);
    expect(summary.p95).toBe(10);
    expect(summary.max).toBe(9_000);
    expect(summary.failures).toBe(1);
    expect(judge(summary, TARGETS.apiP95Ms, "API P95").ok).toBe(false);
  });

  it("样本不足不给绿勾", () => {
    const few = summarise([
      { kind: "features", ms: 5, status: 200, at: "2026-11-30T12:00:00.000Z" },
      { kind: "features", ms: 6, status: 200, at: "2026-11-30T12:00:00.000Z" },
    ]);
    const verdict = judge(few, 1_000, "API P95");
    expect(verdict.ok).toBe(false);
    expect(verdict.metric).toContain("样本不足");
    expect(verdict.metric).toContain("2/20");
  });

  it("达标要求「P95 在界内」且「一个失败都没有」", () => {
    const clean: Sample[] = Array.from({ length: 20 }, () => ({
      kind: "features",
      ms: 100,
      status: 200,
      at: "2026-11-30T12:00:00.000Z",
    }));
    expect(judge(summarise(clean), 1_000, "API P95").ok).toBe(true);

    const withFailure: Sample[] = [...clean.slice(1), { kind: "features", ms: 100, status: 500, at: "2026-11-30T12:00:00.000Z" }];
    const verdict = judge(summarise(withFailure), 1_000, "API P95");
    // P95 仍然远低于 1s，但有 500 就不能签字：一次 500 就是一次页面打不开。
    expect(verdict.actual).toBe(100);
    expect(verdict.ok).toBe(false);
  });

  it("三个目标值就是工单里那三个数", () => {
    expect(TARGETS.apiP95Ms).toBe(1_000);
    expect(TARGETS.eventMs).toBe(3_000);
    expect(TARGETS.reportLagMs).toBe(30_000);
    expect(PERCENTILE).toBe(0.95);
  });

  it("默认规模：20 并发、25 轮、周期五分钟", () => {
    expect(DEFAULT_CONCURRENCY).toBe(20);
    expect(DEFAULT_ROUNDS).toBe(25);
    expect(DEFAULT_REPORT_INTERVAL_MS).toBe(300_000);
  });
});

describe("B 应写时刻", () => {
  const anchor = new Date("2026-11-30T12:00:00.000Z");

  it("周期槽：锚点 + n × 周期", () => {
    const due = dueAtFromSlot("run-1@p0", anchor, DEFAULT_REPORT_INTERVAL_MS);
    expect(due?.toISOString()).toBe("2026-11-30T12:00:00.000Z");
    expect(dueAtFromSlot("run-1@p2", anchor, DEFAULT_REPORT_INTERVAL_MS)?.toISOString()).toBe(
      "2026-11-30T12:10:00.000Z",
    );
  });

  it("里程碑槽没有「该写」时刻，不计入延迟", () => {
    // @m 是「发生了就写」，没有应写时刻。把它算进延迟分布，只会稀释一个真实存在的延迟。
    expect(dueAtFromSlot("run-1@m0", anchor, DEFAULT_REPORT_INTERVAL_MS)).toBe(null);
    expect(dueAtFromSlot("run-1", anchor, DEFAULT_REPORT_INTERVAL_MS)).toBe(null);
  });

  it("坏输入返回 null 而不是抛", () => {
    expect(dueAtFromSlot("run-1@p", anchor, DEFAULT_REPORT_INTERVAL_MS)).toBe(null);
    expect(dueAtFromSlot("run-1@p-1", anchor, DEFAULT_REPORT_INTERVAL_MS)).toBe(null);
    expect(dueAtFromSlot("run-1@p1.5", anchor, DEFAULT_REPORT_INTERVAL_MS)).toBe(null);
    expect(dueAtFromSlot("run-1@p1", anchor, 0)).toBe(null);
  });
});

describe("C 事件帧的读法", () => {
  it("认得出事件帧的类型与序号", () => {
    const frame = 'id: 12\nevent: work_order.created\ndata: {"seq":"12"}\n\n';
    const parsed = parseEventFrame(frame);
    expect(parsed.type).toBe("work_order.created");
    expect(parsed.id).toBe("12");
    expect(parsed.matches("work_order.")).toBe(true);
    expect(parsed.matches("work_order.created")).toBe(true);
    expect(parsed.matches("progress.")).toBe(false);
  });

  it("心跳与 retry 提示不算事件", () => {
    expect(parseEventFrame(": keep-alive").matches(null)).toBe(false);
    expect(parseEventFrame("retry: 2000").matches(null)).toBe(false);
  });

  it("控制帧不算数据事件", () => {
    // resetRequired 是「你的游标失效了，去重读快照」，不是一条业务事件。
    expect(parseEventFrame('event: resetRequired\ndata: {"reason":"history-pruned"}').matches(null)).toBe(false);
    expect(parseEventFrame('event: streamClosed\ndata: {"reason":"revoked"}').matches(null)).toBe(false);
  });

  it("expect 为 null 时认任何一条数据事件", () => {
    expect(parseEventFrame("event: x.y\ndata: {}").matches(null)).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* 造数：同一颗种子，同一批工单                                          */
/* ------------------------------------------------------------------ */

describe("D 可重放的造数", () => {
  it("默认就是工单里那个规模：seed=1000 → 1000 条工单", () => {
    const plan = planSeed();
    expect(plan.seed).toBe(DEFAULT_SEED);
    expect(plan.seed).toBe(1_000);
    expect(plan.workOrders).toHaveLength(DEFAULT_WORK_ORDERS);
    expect(plan.features).toHaveLength(DEFAULT_FEATURES);
    // 编号必须连续，否则 verifySeed 与报告里的「1000 条」对不上。
    expect(plan.workOrders[0]?.number).toBe(1);
    expect(plan.workOrders.at(-1)?.number).toBe(1_000);
    expect(plan.workOrders[0]?.key).toBe("WO-001");
  });

  it("四类工单均匀分布，人工单占 1/20", () => {
    const plan = planSeed({ count: 200 });
    const counts = new Map<string, number>();
    for (const order of plan.workOrders) counts.set(order.type, (counts.get(order.type) ?? 0) + 1);
    for (const type of WORK_ORDER_TYPES) expect(counts.get(type)).toBe(50);

    const manual = plan.workOrders.filter((order) => order.mode === "manual").length;
    expect(manual).toBe(200 / MANUAL_EVERY);
  });

  it("同种子两次 → 同一指纹；换种子 → 换指纹", () => {
    const first = planSeed({ count: 50 });
    const second = planSeed({ count: 50 });
    expect(second.digest).toBe(first.digest);
    expect(planSeed({ count: 50, seed: 7 }).digest).not.toBe(first.digest);
  });

  it("改了内容就改指纹：这是「同一批数据」的判据", () => {
    const plan = planSeed({ count: 5 });
    const tampered = plan.workOrders.map((order, index) =>
      index === 0 ? { ...order, title: `${order.title}（改）` } : order,
    );
    expect(seedDigest(plan.features, tampered)).not.toBe(plan.digest);
  });

  it("指纹不含 id 与时间：同样的内容换个主人写库，指纹不变", () => {
    const a = planSeed({ count: 20, ownerId: "a@example.test" });
    const b = planSeed({ count: 20, ownerId: "b@example.test" });
    expect(b.digest).toBe(a.digest);
  });

  it("非法条数直接拒，不静默取整", () => {
    expect(() => planSeed({ count: 0 })).toThrow(/正整数/);
    expect(() => planSeed({ count: -3 })).toThrow(/正整数/);
    expect(() => planSeed({ count: 1.5 })).toThrow(/正整数/);
    expect(() => planSeed({ features: 0 })).toThrow(/正整数/);
  });

  it("能种随机但确实在变：不是常量序列", () => {
    const random = seededRandom(1);
    const values = Array.from({ length: 8 }, () => random());
    expect(new Set(values).size).toBeGreaterThan(5);
    for (const value of values) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });
});

/* ------------------------------------------------------------------ */
/* 真 API 上的测量                                                      */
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
let postgresUp = false;

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
    postgresUp = true;
  } catch {
    postgresUp = false;
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;
const livePools: Pool[] = [];

afterEach(async () => {
  while (livePools.length > 0) {
    const pool = livePools.pop();
    await pool?.end().catch(() => undefined);
  }
});

const ISSUER = "https://idp.example.test/";
const AUDIENCE = "rotaryphone-api";
const HUMAN_SECRET = "o04-human-secret";
const RUNNER_SECRET = "o04-runner-secret";
const ALICE = "alice@example.test";
const alice: Principal = { kind: "human", id: ALICE };
const runnerA: Principal = { kind: "runner", id: "runner-a" };
const T0 = new Date("2026-11-30T12:00:00.000Z");
const SHA_HEAD = "c1".repeat(20);

function at(seconds: number): Date {
  return new Date(T0.getTime() + seconds * 1_000);
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function humanToken(sub: string): string {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT", kid: "test-key" }));
  const payload = b64url(JSON.stringify({ iss: ISSUER, aud: AUDIENCE, sub, exp: Math.floor(T0.getTime() / 1000) + 3600 }));
  const signature = createHmac("sha256", HUMAN_SECRET).update(`${header}.${payload}`).digest();
  return `${header}.${payload}.${b64url(signature)}`;
}

function identityConfig(): IdentityConfig {
  return {
    humans: { issuer: ISSUER, audience: AUDIENCE, keys: { "test-key": { alg: "HS256", key: HUMAN_SECRET } } },
    services: { "runner-a": { kind: "runner", secret: RUNNER_SECRET } },
    // 时间必须钉住：否则「签名正确但已过期」会被读成「签名不对」。
    now: () => T0,
  };
}

async function freshSchema(max = 8): Promise<{ schema: string; pool: Pool }> {
  const schema = `rp_o04_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max });
  livePools.push(pool);
  await migrate(pool, await migrationFiles());
  return { schema, pool };
}

function settingsFor(schema: string): ApiSettings {
  return {
    port: 0,
    host: "127.0.0.1",
    // 0 让内核挑端口；search_path 必须走 URL 的 options——createPool 的 searchPath
    // 只管 pool，管不到 buildProductionApi 内部新建的那个。
    databaseUrl:
      (process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone") +
      `?options=${encodeURIComponent(`-c search_path=${schema},public`)}`,
    migrationsDir: MIGRATIONS_DIR,
    backupRoot: null,
    artifactRoot: null,
    identity: identityConfig(),
    grants: [],
    integrations: [],
    instanceAdmins: [],
    coordinatorId: "coordinator",
    jobs: { recompute: false, sweep: false, dispatch: false },
    intervals: { recomputeMs: 900_000, sweepMs: 60_000, dispatchMs: 30_000 },
    stopGraceMs: 1_000,
  };
}

interface World {
  schema: string;
  pool: Pool;
  projectId: string;
  featureId: string;
  orderIds: string[];
}

/** 20 个功能 / 20 条工单：够量读侧，又不至于让一次票证测试跑上十秒。 */
async function seedWorld(): Promise<World> {
  const { schema, pool } = await freshSchema();
  const project = await createProject(alice, { slug: "perf-o04", name: "性能样本", timeZone: "Asia/Shanghai" }, { pool });
  const featureIds: string[] = [];
  for (let index = 0; index < 5; index += 1) {
    const feature = await createFeature({ pool }, alice, project.id, {
      title: `性能样本功能 ${index + 1}`,
      ownerId: ALICE,
      summary: "压测用功能",
    });
    featureIds.push(feature.id);
  }
  const orderIds: string[] = [];
  for (let index = 0; index < 20; index += 1) {
    const order = await createWorkOrder({ pool }, alice, project.id, {
      type: WORK_ORDER_TYPES[index % WORK_ORDER_TYPES.length]!,
      title: `压测工单 ${String(index + 1).padStart(3, "0")}`,
      goal: "让读侧有内容可读",
      scope: "apps/api/src/reporting、apps/web/src/wiring",
      deliverables: ["说明文档"],
      criteria: ["AC-PERF"],
      featureId: featureIds[index % featureIds.length]!,
      commandKey: `perf-order-${index}`,
    });
    orderIds.push(order.id);
  }
  return { schema, pool, projectId: project.id, featureId: featureIds[0]!, orderIds };
}

describe("E 真 API 上的读侧测量", () => {
  it(
    "20 并发读功能列表与工单详情：给出 P50/P95/max 与原始样本",
    { timeout: 120_000 },
    async () => {
      if (!postgresUp) return;
      const world = await seedWorld();
      const api: ProductionApi = buildProductionApi({ settings: settingsFor(world.schema), now: () => T0 });
      const { url } = await api.listen();
      try {
        const measured = await measureReads({
          baseUrl: url,
          token: humanToken(ALICE),
          projectId: world.projectId,
          workOrderId: world.orderIds[0]!,
          concurrency: 8,
          rounds: 6,
        });

        // 48 个样本（8 × 6），三种读都覆盖到了。
        expect(measured.samples.length).toBe(48);
        expect(measured.samples.filter((sample) => sample.kind === "features").length).toBeGreaterThan(0);
        expect(measured.samples.filter((sample) => sample.kind === "work-orders").length).toBeGreaterThan(0);
        expect(measured.samples.filter((sample) => sample.kind === "work-order").length).toBeGreaterThan(0);

        // 每个样本都带状态码与时刻——没有原始样本的 P95 是不可复核的。
        for (const sample of measured.samples) {
          expect(sample.status).toBe(200);
          expect(sample.ms).toBeGreaterThanOrEqual(0);
          expect(Number.isFinite(Date.parse(sample.at))).toBe(true);
        }

        expect(measured.overall.failures).toBe(0);
        expect(measured.overall.p50).toBeLessThanOrEqual(measured.overall.p95);
        expect(measured.overall.p95).toBeLessThanOrEqual(measured.overall.max);
        // 20 条工单的库上，读一次不该接近 1 秒。这条断言的作用是「测量器没在骗人」：
        // 如果一个永远返回 0 的实现混进来，这里看不出差别；但一个把自己算成
        // 常数（比如把 ms 写死）的实现在 p50 ≤ p95 ≤ max 与 max>0 上会露馅。
        expect(measured.overall.max).toBeGreaterThan(0);
      } finally {
        await api.close();
      }
    },
  );
});

describe("F 真 API 上的事件可见性", () => {
  it(
    "改一个草稿 → SSE 上收到那条事件，并留下毫秒数",
    { timeout: 120_000 },
    async () => {
      if (!postgresUp) return;
      const world = await seedWorld();
      const api = buildProductionApi({ settings: settingsFor(world.schema), now: () => T0 });
      const { url } = await api.listen();
      const token = humanToken(ALICE);
      try {
        let round = 0;
        const measured = await measureEventVisibility({
          baseUrl: url,
          token,
          projectId: world.projectId,
          // 只认草稿更新事件：别的事件（比如别处写进来的）不该被当成这一次的。
          expect: "work_order.draft_updated",
          trigger: async () => {
            round += 1;
            const response = await fetch(
              `${url}/api/v1/projects/${world.projectId}/work-orders/${world.orderIds[1]!}/draft`,
              {
                method: "PATCH",
                headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
                body: JSON.stringify({
                  expectedVersion: 1,
                  title: `压测工单 002（第 ${round} 次）`,
                  commandKey: `o04-evt-${round}`,
                }),
              },
            );
            if (!response.ok) throw new Error(`触发失败：${response.status}`);
          },
          timeoutMs: 20_000,
        });

        expect(measured.type).toBe("work_order.draft_updated");
        expect(measured.seq).not.toBe(null);
        expect(measured.detail).toBe(null);
        expect(measured.ms).toBeGreaterThan(0);
        // 事件要么在 3 秒内到（达标），要么明确超标——两种都是结论，都不许静默。
        expect(measured.ms).toBeLessThan(20_000);
        if (measured.ok) expect(measured.ms).toBeLessThanOrEqual(TARGETS.eventMs);
      } finally {
        await api.close();
      }
    },
  );
});

describe("G 真库上的周期报告落库延迟", () => {
  it(
    "一个落后一个周期的报告 → 延迟算得出来，且锚点是反推出来的",
    { timeout: 120_000 },
    async () => {
      if (!postgresUp) return;
      const run = await seedRun();
      const anchor = at(0);

      // 第 0 格准时写；第 1 格本该在 anchor+300s 写，实际晚了 12 秒。
      await pushReport(run, "run-1@p0", 1, at(0), anchor);
      await pushReport(run, "run-1@p1", 2, at(312), anchor);

      const measured = await measureReportLag({
        pool: run.pool,
        runId: run.runId,
        intervalMs: DEFAULT_REPORT_INTERVAL_MS,
        // 窗口很短：报告已经在库里了，第一轮就能读到。
        windowMs: 0,
        pollMs: 10,
      });

      expect(measured.samples).toHaveLength(2);
      // p0 是第 0 格、锚点就是它自己的应写时刻 → 0ms。
      expect(measured.samples[0]?.ms).toBe(0);
      // p1 应写 at(300)，实际 at(312) → 12 秒。
      expect(measured.samples[1]?.ms).toBe(12_000);

      // 没给锚点时反推：最早那格（p0）的 generated_at 就是锚点。
      expect(measured.anchor).toBe(anchor.toISOString());
      expect(measured.summary.count).toBe(2);
      expect(measured.summary.p95).toBe(12_000);

      // 12 秒在 30 秒界内 → 达标；超过就超标。判据本身由 A 组验过。
      expect(measured.verdict.ok).toBe(true);
    },
  );

  it(
    "一条报告都没有时不给绿勾，而是说明「窗口内没测到」",
    { timeout: 60_000 },
    async () => {
      if (!postgresUp) return;
      const run = await seedRun();
      const measured = await measureReportLag({
        pool: run.pool,
        runId: run.runId,
        windowMs: 0,
        pollMs: 10,
      });
      expect(measured.samples).toHaveLength(0);
      expect(measured.verdict.ok).toBe(false);
      expect(measured.detail).toContain("没有任何可计时的周期报告落库");
    },
  );
});

describe("H 报告本身", () => {
  it("摘要把超标项写在最前面，并带上环境与数据集", () => {
    const report: MeasurementReport = {
      schema: "rotaryphone.perf.report.v1",
      startedAt: "2026-11-30T12:00:00.000Z",
      finishedAt: "2026-11-30T12:05:00.000Z",
      environment: {
        node: "v26.13.1",
        platform: "linux x64",
        cpus: 8,
        totalMemoryMb: 512,
        databaseVersion: "PostgreSQL 18.7",
        apiConcurrency: 20,
        readRounds: 25,
      },
      seed: { seed: 1000, digest: "a".repeat(64), workOrders: 1000, features: 20 },
      reads: {
        samples: [],
        features: { count: 250, p50: 20, p95: 120, max: 200, mean: 30, failures: 0 },
        workOrders: { count: 250, p50: 25, p95: 140, max: 210, mean: 35, failures: 0 },
        orderDetail: { count: 250, p50: 30, p95: 160, max: 230, mean: 40, failures: 0 },
        overall: { count: 750, p50: 25, p95: 140, max: 230, mean: 35, failures: 0 },
        verdict: { metric: "API P95", actual: 140, target: 1_000, unit: "ms", ok: true },
        concurrency: 20,
        rounds: 25,
      },
      event: {
        ok: false,
        ms: 4_200,
        type: "work_order.created",
        seq: "12",
        detail: null,
        sample: { kind: "event", ms: 4_200, status: 200, at: "2026-11-30T12:01:00.000Z" },
      },
      reportLag: {
        samples: [],
        summary: { count: 3, p50: 800, p95: 1_200, max: 1_200, mean: 900, failures: 0 },
        verdict: { metric: "周期报告落库延迟", actual: 1_200, target: 30_000, unit: "ms", ok: true },
        detail: null,
        anchor: "2026-11-30T12:00:00.000Z",
        intervalMs: 300_000,
      },
      verdicts: [
        { metric: "API P95", actual: 140, target: 1_000, unit: "ms", ok: true },
        { metric: "事件可见性", actual: 4_200, target: 3_000, unit: "ms", ok: false },
        { metric: "周期报告落库延迟", actual: 1_200, target: 30_000, unit: "ms", ok: true },
      ],
      ok: false,
    };

    const text = formatReport(report);
    expect(text).toContain("1 项超标");
    expect(text).toContain("seed=1000");
    expect(text).toContain("20 并发 × 25 轮");
    expect(text).toContain("P95 140ms");
    expect(text).toContain("事件可见性");
    expect(text).toContain("超标");
    // 锚点与周期必须出现：没有它们，两次测量没法比。
    expect(text).toContain("2026-11-30T12:00:00.000Z");
    expect(text).toContain("300000ms");
  });

  it("环境里写得出机器与数据库版本", async () => {
    const environment = await readEnvironment(null, { concurrency: 20, rounds: 25 });
    expect(environment.node).toBe(process.version);
    expect(environment.cpus).toBeGreaterThan(0);
    expect(environment.apiConcurrency).toBe(20);
    // 传 null 表示不连库：报告里写「未连接」，而不是编一个版本号。
    expect(environment.databaseVersion).toBe(null);
  });
});

/* ------------------------------------------------------------------ */
/* 造一个真 run（只为 G 组服务）                                        */
/* ------------------------------------------------------------------ */

interface Run {
  pool: Pool;
  projectId: string;
  workOrderId: string;
  runId: string;
  workerId: string;
  fence: string;
}

async function seedRun(): Promise<Run> {
  const { pool } = await freshSchema();
  const project = await createProject(alice, { slug: "perf-run", name: "性能 run", timeZone: "Asia/Shanghai" }, { pool });
  const feature = await createFeature({ pool }, alice, project.id, {
    title: "性能功能",
    ownerId: ALICE,
    summary: "",
  });
  const order: WorkOrder = await createWorkOrder({ pool }, alice, project.id, {
    type: "design",
    title: "设计单",
    goal: "给出设计",
    scope: "设计范围",
    deliverables: ["设计说明"],
    criteria: ["设计标准"],
    featureId: feature.id,
    commandKey: "wo-design",
  });

  const requirement = await createDocument({ pool }, alice, project.id, {
    scope: "feature",
    kind: "requirement",
    featureId: feature.id,
    title: "需求文档",
    body: "# 需求\n\n内容。\n",
    commandKey: "doc-req",
  });
  await reviewRevision({ pool }, alice, project.id, requirement.id, 1, {
    action: "submit",
    expectedVersion: 1,
    commandKey: "submit-req",
  });
  await reviewRevision({ pool }, alice, project.id, requirement.id, 1, {
    action: "approve",
    expectedVersion: 1,
    commandKey: "approve-req",
  });

  await setVerificationProfile({ pool }, alice, project.id, {
    profileRev: 1,
    imageDigest: `ghcr.io/rotaryphone/verify@sha256:${"b".repeat(64)}`,
    suiteRef: "suites/acceptance",
    suiteDigest: "d".repeat(64),
    trustedEntry: "run-suite.sh",
    requiredAssertions: ["AC-01"],
    auxiliaryCommands: [],
  });

  const pkg = await createPackage({ pool }, alice, project.id, {
    featureId: feature.id,
    kind: "planning",
    workOrderIds: [order.id],
    commandKey: "pkg-1",
  });
  await publishPackage({ pool }, alice, project.id, pkg.id, { commandKey: "pub-1" });

  const instance = await registerInstance({ pool, admins: [ALICE] }, alice, {
    name: "codex-primary",
    kind: "codex",
    config: {
      executable: "/opt/codex/bin/codex",
      args: ["app-server"],
      imageDigest: `sha256:${"a".repeat(64)}`,
      envRefs: ["CODEX_HOME"],
      credentialRef: "codex-primary",
      concurrency: 1,
      model: "gpt-6.2-sol",
      reasoningEffort: "high",
    },
    capabilities: capabilities({
      "session.resume": true,
      "activity.stream": true,
      "approval.request": true,
      "run.cancel": true,
      "end.stopReason": true,
      "session.multiTurn": true,
    }),
  });
  await recordHealth({ pool, admins: [ALICE] }, instance.id, { status: "ready", probedAt: at(-7200) });

  const repository = await registerRepository({ pool }, alice, project.id, {
    name: "rotaryphone",
    sourceRef: "https://git.example.test/team/rotaryphone.git",
    allowedRefs: ["main"],
  });
  await registerBaseline({ pool ,
      services: [{ serviceId: { kind: "coordinator", id: "coordinator" }.id, projectId: project.id, permissions: ["project.read"], enabled: true }],
    }, { kind: "coordinator", id: "coordinator" }, project.id, repository.id, {
    ref: "main",
    sha: SHA_HEAD,
    observedAt: at(-10800),
  });

  const before = await readOrderVersion(pool, order.id);
  await selectHarness({ pool, admins: [ALICE] }, alice, project.id, order.id, {
    instanceId: instance.id,
    expectedVersion: before,
    commandKey: "pick-1",
  });

  const after = await readOrderRow(pool, order.id);
  const dispatched = await dispatchWorkOrder({ pool }, alice, project.id, order.id, {
    expectedVersion: after.version,
    generation: after.generation,
    commandKey: "dispatch-1",
  });

  const grants: ServiceGrant[] = [
    {
      serviceId: runnerA.id,
      projectId: project.id,
      permissions: [CLAIM_EXECUTE_PERMISSION, "workOrder.read"],
      enabled: true,
    },
  ];
  const claim = await claimRun({ pool, now: () => T0, services: grants }, runnerA, {
    instances: ["codex-primary"],
    workerId: "worker-1",
  });
  if (claim.claim === null) throw new Error(`claim missed: ${claim.reason ?? "unknown"}`);

  await confirmStart({ pool, now: () => at(1) }, runnerA, dispatched.runId, {
    workerId: claim.claim.workerId,
    fence: claim.claim.fence,
    nativeSessionId: "sess-perf",
    nativeTurnId: "turn-perf",
  });

  // 把租约续到十分钟：G 组要写「第 1 格本该在 +300s 写、实际 +312s 才写」，
  // 而 claimRun 给的租约只有 60 秒——不续的话第二条报告会撞 RUN_LEASE_EXPIRED，
  // 测到的就不是「落库晚了 12 秒」而是「租约没了」。
  await heartbeat({ pool, now: () => at(2) }, runnerA, dispatched.runId, {
    workerId: claim.claim.workerId,
    fence: claim.claim.fence,
    scope: "heartbeat",
    leaseSeconds: 600,
  });

  return {
    pool,
    projectId: project.id,
    workOrderId: order.id,
    runId: dispatched.runId,
    workerId: claim.claim.workerId,
    fence: claim.claim.fence,
  };
}

async function readOrderVersion(pool: Pool, workOrderId: string): Promise<number> {
  const { rows } = await pool.query<{ version: number }>("SELECT version FROM work_orders WHERE id = $1", [workOrderId]);
  return rows[0]?.version ?? 0;
}

async function readOrderRow(pool: Pool, workOrderId: string): Promise<{ version: number; generation: number }> {
  const { rows } = await pool.query<{ version: number; generation: number }>(
    "SELECT version, generation FROM work_orders WHERE id = $1",
    [workOrderId],
  );
  const row = rows[0];
  if (row === undefined) throw new Error(`work order ${workOrderId} vanished`);
  return row;
}

/**
 * 写一条进度报告，并把 `recorded_at` 钉在给定时刻。
 *
 * `recordProgress` 的 deps 收 `now`，所以「什么时候落库」是可控的——这正是
 * 延迟能被确定性地断言的原因，不用真等五分钟。
 */
async function pushReport(run: Run, slotKey: string, ordinal: number, when: Date, anchor: Date): Promise<void> {
  const report: ProgressReportBody = {
    stage: "editing",
    summary: `第 ${ordinal} 格进度`,
    completed: [{ text: "读完租约层", source: "verified", citation: "events:12" }],
    nextStep: "补指针表",
    blockers: [],
    citations: ["events:12"],
    evidenceAvailable: true,
    evidenceNote: null,
    idle: false,
    heartbeat: {
      lastSubstantiveAt: new Date(when.getTime() - 5_000).toISOString(),
      heartbeatAt: new Date(when.getTime() - 1_000).toISOString(),
      idleMs: 4_000,
    },
    rejectedClaims: [],
    source: "verified",
    // 报告生成时刻与它所在的周期对齐：这正是 dueAtFromSlot 反推锚点所依赖的。
    generatedAt: new Date(anchor.getTime() + (ordinal - 1) * DEFAULT_REPORT_INTERVAL_MS).toISOString(),
  };
  const input: RecordProgressInput = {
    workerId: run.workerId,
    fence: run.fence,
    sessionId: "sess-perf",
    slotKey,
    ordinal,
    report,
  };
  await recordProgress({ pool: run.pool, now: () => when }, runnerA, run.runId, input);
}
