import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";

import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";
import { ApiError } from "@rotaryphone/api/http/errors";
import type { Principal } from "@rotaryphone/api/auth/principal";
import { createProject } from "@rotaryphone/api/projects/create";
import { createFeature } from "@rotaryphone/api/features/mutations";
import { createWorkOrder } from "@rotaryphone/api/work-orders/draft";
import {
  DEFAULT_REPORT_PAGE,
  DEFAULT_RUN_PAGE_SIZE,
  MAX_REPORT_PAGE,
  MAX_RUN_PAGE_SIZE,
  RUN_HISTORY_PERMISSION,
  RUN_OUTCOMES,
  RUN_STATES,
  TERMINAL_RUN_STATES,
  decodeReportCursor,
  decodeRunCursor,
  encodeReportCursor,
  encodeRunCursor,
  listRunReports,
  listWorkOrderRuns,
  outcomeOf,
  stripForbidden,
  type RunHistoryDeps,
} from "@rotaryphone/api/reporting/history";

/**
 * 工单的各次运行与历史报告。
 *
 * 三条单独验收都要在库里造出真实的差别：
 *
 *  1. **可看到 canceled/failed 的尝试及时间**——失败与取消的运行必须出现在
 *     列表里，带着它们各自结束的时刻。把它们过滤掉等于让一段历史消失。
 *  2. **运行历史跨项目拒绝**——拿 A 项目的路由去读 B 项目的运行，得到的是
 *     "不存在"，不是"无权访问"（后者承认这条运行是真的）。
 *  3. **重复游标无重叠**——同一个游标请求两次拿到同一页；翻页时上一页的最后
 *     一条不会出现在下一页里。
 *
 * 另外几条是一起钉住的地基：尝试号按 `queue_seq` 算且不受筛选影响、游标是
 * 严格比较、禁止字段在读侧再剥一遍、大日志只报条数。
 */

const MIGRATIONS_DIR = fileURLToPath(new URL("../../infra/migrations/", import.meta.url));

async function readMigrationFiles(): Promise<MigrationFile[]> {
  const names = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith(".sql")).sort();
  const files: MigrationFile[] = [];
  for (const name of names) {
    files.push({
      id: name.replace(/\.sql$/, ""),
      sql: await readFile(path.join(MIGRATIONS_DIR, name), "utf8"),
    });
  }
  return files;
}

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-R07 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool }> {
  const schema = `rp_r07_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max });
  await migrate(pool, await readMigrationFiles());
  return { pool };
}

const alice: Principal = { kind: "human", id: "alice@example.test" };
const bob: Principal = { kind: "human", id: "bob@example.test" };
const dave: Principal = { kind: "human", id: "dave@example.test" };

const SHA_BASE = "c".repeat(40);
const T0 = new Date("2026-11-30T02:00:00.000Z");
const at = (seconds: number): Date => new Date(T0.getTime() + seconds * 1000);

function rowOf<T>(rows: T[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error("seeding query returned no row");
  return row;
}

let keyCounter = 0;
function key(prefix: string): string {
  keyCounter += 1;
  return `${prefix}-${keyCounter}`;
}

interface World {
  pool: Pool;
  projectId: string;
  featureId: string;
  orderId: string;
}

async function setup(label = "alpha"): Promise<World> {
  const { pool } = await freshSchema();
  const project = await createProject(alice, { slug: label, name: "Alpha", timeZone: "Asia/Shanghai" }, { pool });
  await pool.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1,$2,'author',$3), ($1,$4,'viewer',$3)",
    [project.id, bob.id, alice.id, dave.id],
  );
  const feature = await createFeature({ pool }, alice, project.id, {
    title: "功能 A",
    ownerId: alice.id,
    summary: "",
  });
  const order = await createWorkOrder({ pool }, alice, project.id, {
    type: "development",
    title: "开发单：展示排期",
    goal: "在功能详情中展示排期和依赖",
    scope: "只做前端展示",
    deliverables: ["排期查询接口"],
    criteria: ["AC-042-01"],
    featureId: feature.id,
    commandKey: key("wo"),
  });
  return { pool, projectId: project.id, featureId: feature.id, orderId: order.id };
}

/** Enough of a run row for reports, events and closures to point at. */
async function makeRun(
  world: World,
  options: { state?: string; enqueuedAt?: Date; withInstance?: boolean } = {},
): Promise<string> {
  const repository = await world.pool.query<{ id: string }>(
    `INSERT INTO repositories (id, project_id, name, source_ref, allowed_refs, created_by)
     VALUES (gen_random_uuid(), $1, $3, $4, ARRAY['main'], $2)
     RETURNING id`,
    [world.projectId, alice.id, key("repo"), `https://example.test/${key("r")}.git`],
  );
  const pkg = await world.pool.query<{ id: string }>(
    `INSERT INTO task_packages (id, project_id, feature_id, kind, state, revision, created_by)
     VALUES (gen_random_uuid(), $1, $2::uuid, 'delivery', 'published', 1, $3) RETURNING id`,
    [world.projectId, world.featureId, alice.id],
  );
  const packageId = rowOf(pkg.rows).id;
  await world.pool.query(
    `INSERT INTO package_publications
       (id, project_id, package_id, feature_id, kind, revision, sha256, snapshot, policy_version, published_by)
     VALUES (gen_random_uuid(), $1, $2::uuid, $3::uuid, 'delivery', 1, repeat('d', 64), '{}'::jsonb, 1, $4)`,
    [world.projectId, packageId, world.featureId, alice.id],
  );
  const instance = await world.pool.query<{ id: string }>(
    `INSERT INTO harness_instances (id, name, kind, enabled, created_by)
     VALUES (gen_random_uuid(), $1, 'codex', true, $2) RETURNING id`,
    [key("inst"), alice.id],
  );
  const instanceId = rowOf(instance.rows).id;
  await world.pool.query(
    `INSERT INTO harness_instance_versions (instance_id, version, config, capabilities, frozen_by)
     VALUES ($1, 1, '{}'::jsonb, '{}'::jsonb, $2)`,
    [instanceId, alice.id],
  );
  const run = await world.pool.query<{ id: string }>(
    `INSERT INTO runs
       (id, project_id, work_order_id, package_id, publication_revision, publication_sha256,
        generation, order_version, state, baseline_repository_id, baseline_ref, baseline_sha,
        instance_id, instance_config_version, spec, spec_hash, enqueued_by, enqueued_at)
     VALUES (gen_random_uuid(), $1, $2::uuid, $3::uuid, 1, repeat('d', 64), 1, 1, $4,
             $5, 'main', $6, $7, 1, '{}'::jsonb, repeat('e', 64), $8, $9)
     RETURNING id`,
    [
      world.projectId,
      world.orderId,
      packageId,
      // 库里有两条随状态而来的约束（`runs_stopping_has_request`、
      // `runs_canceled_has_timestamp`）：状态不能先于时刻落库。所以 stopping /
      // canceled 这两行先以 running 建出来，再由 settleRun 连同时刻一起收尾。
      DEFERRED_STATES.has(options.state ?? "finished") ? "running" : (options.state ?? "finished"),
      rowOf(repository.rows).id,
      SHA_BASE,
      instanceId,
      alice.id,
      options.enqueuedAt ?? at(0),
    ],
  );
  return rowOf(run.rows).id;
}

/**
 * 状态与结束时刻必须一起写：`runs_canceled_has_timestamp` 与
 * `runs_stopping_has_request` 盯的就是「先说状态、后补时刻」这种中间态。
 */
const DEFERRED_STATES = new Set(["stopping", "canceled"]);

async function settleRun(
  world: World,
  runId: string,
  options: { state: string; canceledAt?: Date; stoppedAt?: Date; exitObservedAt?: Date; stopRequestedAt?: Date },
): Promise<void> {
  await world.pool.query(
    `UPDATE runs SET state = $2, canceled_at = $3, stopped_at = $4, exit_observed_at = $5, stop_requested_at = $6
      WHERE id = $1`,
    [
      runId,
      options.state,
      options.canceledAt ?? null,
      options.stoppedAt ?? null,
      options.exitObservedAt ?? null,
      options.stopRequestedAt ?? null,
    ],
  );
}

async function putReport(
  world: World,
  runId: string,
  options: { ordinal: number; summary?: string; stage?: string; completed?: unknown[]; blockers?: unknown[] } = {
    ordinal: 1,
  },
): Promise<string> {
  const id = randomUUID();
  await world.pool.query(
    `INSERT INTO run_progress_reports (
       id, project_id, run_id, work_order_id, attempt, slot_key, ordinal, stage, summary,
       completed, next_step, blockers, citations, evidence_available, idle, source,
       content_hash, received_by, generated_at, recorded_at
     ) VALUES (
       $1, $2, $3::uuid, $4::uuid, 1, $5, $6, $7, $8,
       $9::jsonb, NULL, $10::jsonb, '[]'::jsonb, true, false, 'verified',
       repeat('f', 64), 'runner-a@example.test', $11, $11
     )`,
    [
      id,
      world.projectId,
      runId,
      world.orderId,
      `${runId}@p${String(options.ordinal)}`,
      options.ordinal,
      options.stage ?? "editing",
      options.summary ?? `第 ${String(options.ordinal)} 次报告。`,
      JSON.stringify(options.completed ?? []),
      JSON.stringify(options.blockers ?? []),
      at(options.ordinal * 300),
    ],
  );
  return id;
}

async function putActivity(world: World, runId: string, sourceSeq: number): Promise<void> {
  await world.pool.query(
    `INSERT INTO run_events
       (id, project_id, run_id, work_order_id, attempt, instance_id, source_seq, kind, tool, text,
        observed_at, worker_id, batch_id)
     SELECT gen_random_uuid(), $1, $2::uuid, r.work_order_id, 1, r.instance_id, $3,
            'tool_call', 'bash', 'npm test', $4, 'worker-1', gen_random_uuid()
       FROM runs r WHERE r.id = $2::uuid`,
    [world.projectId, runId, sourceSeq, at(sourceSeq)],
  );
}

async function putClosure(world: World, runId: string, state = "review"): Promise<void> {
  await world.pool.query(
    `INSERT INTO closure_reports (
       id, project_id, run_id, work_order_id, attempt, fence, worker_id, outcome,
       summary, no_code_reason, base_sha, candidate_sha, evidence, verification,
       implementation_summary, claimed_paths, observed_paths, path_discrepancy,
       open_issues, missing, state, order_state_before, order_state_after,
       content_hash, recorded_by, recorded_at
     ) VALUES (
       gen_random_uuid(), $1, $2::uuid, $3::uuid, 1, '7', 'worker-1', 'completed',
       '做完了', NULL, $4, $5, '[]'::jsonb, '{}'::jsonb,
       '{}'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb,
       '[]'::jsonb, '[]'::jsonb, $6, 'running', 'review',
       repeat('f', 64), 'worker-1', $7
     )`,
    [world.projectId, runId, world.orderId, SHA_BASE, "a".repeat(40), state, at(3600)],
  );
}

function deps(pool: Pool): RunHistoryDeps {
  return { pool };
}

async function runs(world: World, who: Principal = dave, options = {}) {
  return listWorkOrderRuns(deps(world.pool), who, world.projectId, world.orderId, options);
}

async function expectApiError(promise: Promise<unknown>, code: string): Promise<ApiError> {
  await expect(promise).rejects.toBeInstanceOf(ApiError);
  try {
    await promise;
  } catch (error) {
    const apiError = error as ApiError;
    expect(apiError.code).toBe(code);
    return apiError;
  }
  throw new Error("unreachable");
}

/* ================================================================== */
/* 词表与纯函数                                                        */
/* ================================================================== */

describe("RP-R07 vocabulary", () => {
  it("knows every run state the table allows", () => {
    expect(RUN_STATES).toEqual(["queued", "claimed", "running", "stopping", "finished", "lost", "canceled"]);
  });

  it("separates lost from finished", () => {
    // lost 是「租约过期且退出未证实」，把它并进 finished 会让读者以为那次跑完了。
    expect(outcomeOf("lost")).toBe("lost");
    expect(outcomeOf("finished")).toBe("finished");
    expect(outcomeOf("canceled")).toBe("canceled");
    expect(RUN_OUTCOMES).toContain("lost");
  });

  it("treats every non-terminal state as in flight", () => {
    for (const state of ["queued", "claimed", "running", "stopping"] as const) {
      expect(outcomeOf(state)).toBe("in-flight");
    }
  });

  it("names the terminal states", () => {
    expect(TERMINAL_RUN_STATES).toEqual(["finished", "lost", "canceled"]);
  });

  it("reads history under the plan permission", () => {
    expect(RUN_HISTORY_PERMISSION).toBe("workOrder.read");
  });

  it("keeps the page sizes bounded", () => {
    expect(DEFAULT_RUN_PAGE_SIZE).toBeLessThanOrEqual(MAX_RUN_PAGE_SIZE);
    expect(DEFAULT_REPORT_PAGE).toBeLessThanOrEqual(MAX_REPORT_PAGE);
  });
});

describe("RP-R07 cursors", () => {
  it("round-trips a run cursor", () => {
    expect(decodeRunCursor(encodeRunCursor("42"))).toBe("42");
  });

  it("round-trips a report cursor", () => {
    expect(decodeReportCursor(encodeReportCursor(7))).toBe(7);
  });

  it("refuses a cursor from the other kind of list", () => {
    // 把报告游标拿去翻运行页会静默跳到一个无关的位置；宁可报错。
    expect(() => decodeRunCursor(encodeReportCursor(3))).toThrow(ApiError);
    expect(() => decodeReportCursor(encodeRunCursor("3"))).toThrow(ApiError);
  });

  it("refuses an empty or malformed cursor", () => {
    expect(() => decodeRunCursor("")).toThrow(ApiError);
    expect(() => decodeRunCursor(Buffer.from("nonsense").toString("base64url"))).toThrow(ApiError);
  });
});

describe("RP-R07 redaction", () => {
  it("strips forbidden keys anywhere in a structure", () => {
    const { value, redacted } = stripForbidden({
      text: "hi",
      nested: { token: "secret", list: [{ environment: "x" }, { ok: 1 }] },
    });
    expect(redacted).toBe(true);
    expect(JSON.stringify(value)).not.toContain("secret");
    expect(JSON.stringify(value)).not.toContain("environment");
    expect(JSON.stringify(value)).toContain("hi");
  });

  it("says nothing was redacted when nothing was", () => {
    expect(stripForbidden({ text: "clean" }).redacted).toBe(false);
  });
});

/* ================================================================== */
/* 真库：各次运行                                                      */
/* ================================================================== */

describe("RP-R07 run list", () => {
  it("lists every run of the order, newest first", async () => {
    const world = await setup();
    const first = await makeRun(world, { state: "finished", enqueuedAt: at(0) });
    const second = await makeRun(world, { state: "finished", enqueuedAt: at(600) });
    const page = await runs(world);
    expect(page.runs.map((run) => run.runId)).toEqual([second, first]);
  });

  it("shows failed and canceled attempts with the time they ended", async () => {
    const world = await setup();
    const canceled = await makeRun(world, { state: "canceled", enqueuedAt: at(0) });
    await settleRun(world, canceled, { state: "canceled", canceledAt: at(120) });
    const lost = await makeRun(world, { state: "lost", enqueuedAt: at(600) });
    await settleRun(world, lost, { state: "lost", exitObservedAt: at(900) });
    const finished = await makeRun(world, { state: "finished", enqueuedAt: at(1200) });
    await settleRun(world, finished, { state: "finished", stoppedAt: at(1500) });

    const page = await runs(world);
    // 三种终局都在，一个都没被过滤掉——「消失的尝试」是这一页最不能犯的错。
    expect(page.runs).toHaveLength(3);
    const byId = new Map(page.runs.map((run) => [run.runId, run]));
    expect(byId.get(canceled)?.outcome).toBe("canceled");
    expect(byId.get(canceled)?.endedAt).toBe(at(120).toISOString());
    expect(byId.get(lost)?.outcome).toBe("lost");
    expect(byId.get(lost)?.endedAt).toBe(at(900).toISOString());
    expect(byId.get(finished)?.outcome).toBe("finished");
    expect(byId.get(finished)?.endedAt).toBe(at(1500).toISOString());
  });

  it("numbers attempts by queue order, not by the filtered subset", async () => {
    const world = await setup();
    await makeRun(world, { state: "finished", enqueuedAt: at(0) });
    await makeRun(world, { state: "canceled", enqueuedAt: at(600) });
    const third = await makeRun(world, { state: "finished", enqueuedAt: at(1200) });

    const all = await runs(world);
    expect(all.runs.map((run) => run.attempt)).toEqual([3, 2, 1]);

    // 只筛选 finished：第三次尝试还是「第 3 次」，不能因为它活下来就变成第 2 次。
    const filtered = await runs(world, dave, { states: ["finished"] });
    expect(filtered.runs).toHaveLength(2);
    const thirdRun = filtered.runs.find((run) => run.runId === third);
    expect(thirdRun?.attempt).toBe(3);
  });

  it("keeps an unfinished attempt visible as in flight", async () => {
    const world = await setup();
    const running = await makeRun(world, { state: "running", enqueuedAt: at(0) });
    const page = await runs(world);
    const row = page.runs.find((run) => run.runId === running);
    expect(row?.outcome).toBe("in-flight");
    expect(row?.endedAt).toBeNull();
  });

  it("counts the reports and activity a run produced", async () => {
    const world = await setup();
    const run = await makeRun(world, { state: "finished" });
    await putReport(world, run, { ordinal: 1 });
    await putReport(world, run, { ordinal: 2 });
    await putActivity(world, run, 1);
    await putActivity(world, run, 2);
    await putActivity(world, run, 3);
    const page = await runs(world);
    const row = page.runs[0];
    expect(row?.reportCount).toBe(2);
    expect(row?.activityCount).toBe(3);
    expect(row?.lastReportAt).not.toBeNull();
    expect(row?.lastActivityAt).not.toBeNull();
  });

  it("says a silent run was silent instead of inventing activity", async () => {
    const world = await setup();
    await makeRun(world, { state: "finished" });
    const page = await runs(world);
    expect(page.runs[0]?.reportCount).toBe(0);
    expect(page.runs[0]?.lastReportAt).toBeNull();
    expect(page.runs[0]?.activityCount).toBe(0);
  });

  it("carries the closure a run produced", async () => {
    const world = await setup();
    const run = await makeRun(world, { state: "finished" });
    await putClosure(world, run);
    const page = await runs(world);
    expect(page.runs[0]?.closureAttempt).toBe(1);
    expect(page.runs[0]?.closureState).toBe("review");
  });

  it("shows the instance that ran it", async () => {
    const world = await setup();
    await makeRun(world, { state: "finished" });
    const page = await runs(world);
    expect(page.runs[0]?.instanceName).toBeTruthy();
    expect(page.runs[0]?.instanceKind).toBe("codex");
  });

  it("returns an empty page for an order that never ran", async () => {
    const world = await setup();
    const page = await runs(world);
    expect(page.runs).toEqual([]);
    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toBeNull();
  });

  it("records the stop request time separately from the end of the run", async () => {
    const world = await setup();
    const run = await makeRun(world, { state: "stopping" });
    await settleRun(world, run, { state: "stopping", stopRequestedAt: at(60) });
    const page = await runs(world);
    expect(page.runs[0]?.stopRequestedAt).toBe(at(60).toISOString());
    // 请求了停止不等于停下来了：结束时刻仍然为空。
    expect(page.runs[0]?.endedAt).toBeNull();
  });
});

/* ================================================================== */
/* 真库：分页                                                          */
/* ================================================================== */

describe("RP-R07 run pagination", () => {
  it("pages without overlap or gaps", async () => {
    const world = await setup();
    const created: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      created.push(await makeRun(world, { state: "finished", enqueuedAt: at(index * 60) }));
    }
    const expected = [...created].reverse();

    const seen: string[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 10; guard += 1) {
      const page = await runs(world, dave, { limit: 2, cursor });
      seen.push(...page.runs.map((run) => run.runId));
      if (!page.hasMore || page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    expect(seen).toEqual(expected);
    expect(new Set(seen).size).toBe(seen.length);
  });

  it("returns the same page when the same cursor is asked twice", async () => {
    const world = await setup();
    for (let index = 0; index < 4; index += 1) {
      await makeRun(world, { state: "finished", enqueuedAt: at(index * 60) });
    }
    const first = await runs(world, dave, { limit: 2 });
    const again = await runs(world, dave, { limit: 2 });
    expect(again.runs.map((run) => run.runId)).toEqual(first.runs.map((run) => run.runId));

    const second = await runs(world, dave, { limit: 2, cursor: first.nextCursor });
    const secondAgain = await runs(world, dave, { limit: 2, cursor: first.nextCursor });
    expect(secondAgain.runs.map((run) => run.runId)).toEqual(second.runs.map((run) => run.runId));
    // 第二页不认识第一页的最后一条——游标是严格小于，不是小于等于。
    expect(second.runs.map((run) => run.runId)).not.toContain(first.runs[1]?.runId);
  });

  it("refuses an unknown state filter instead of returning an empty page", async () => {
    const world = await setup();
    await makeRun(world, { state: "finished" });
    await expectApiError(runs(world, dave, { states: ["fnished"] }), "VALIDATION_FAILED");
  });

  it("refuses an out-of-range page size", async () => {
    const world = await setup();
    await expectApiError(runs(world, dave, { limit: 0 }), "VALIDATION_FAILED");
    await expectApiError(runs(world, dave, { limit: MAX_RUN_PAGE_SIZE + 1 }), "VALIDATION_FAILED");
  });
});

/* ================================================================== */
/* 真库：历史报告                                                      */
/* ================================================================== */

describe("RP-R07 run reports", () => {
  it("reads a run's reports in the order they were made", async () => {
    const world = await setup();
    const run = await makeRun(world, { state: "finished" });
    await putReport(world, run, { ordinal: 1, summary: "开始读代码。" });
    await putReport(world, run, { ordinal: 2, summary: "接口写完了。" });
    await putReport(world, run, { ordinal: 3, summary: "补测试。" });

    const page = await listRunReports(deps(world.pool), dave, run);
    expect(page.reports.map((report) => report.ordinal)).toEqual([1, 2, 3]);
    expect(page.reports.map((report) => report.summary)).toEqual(["开始读代码。", "接口写完了。", "补测试。"]);
  });

  it("pages reports without overlap", async () => {
    const world = await setup();
    const run = await makeRun(world, { state: "finished" });
    for (let ordinal = 1; ordinal <= 5; ordinal += 1) {
      await putReport(world, run, { ordinal });
    }
    const first = await listRunReports(deps(world.pool), dave, run, { limit: 2 });
    expect(first.reports.map((report) => report.ordinal)).toEqual([1, 2]);
    expect(first.hasMore).toBe(true);

    const second = await listRunReports(deps(world.pool), dave, run, { limit: 2, cursor: first.nextCursor });
    expect(second.reports.map((report) => report.ordinal)).toEqual([3, 4]);

    const third = await listRunReports(deps(world.pool), dave, run, { limit: 2, cursor: second.nextCursor });
    expect(third.reports.map((report) => report.ordinal)).toEqual([5]);
    expect(third.hasMore).toBe(false);
  });

  it("returns the same page for a repeated report cursor", async () => {
    const world = await setup();
    const run = await makeRun(world, { state: "finished" });
    for (let ordinal = 1; ordinal <= 4; ordinal += 1) {
      await putReport(world, run, { ordinal });
    }
    const first = await listRunReports(deps(world.pool), dave, run, { limit: 2 });
    const second = await listRunReports(deps(world.pool), dave, run, { limit: 2, cursor: first.nextCursor });
    const secondAgain = await listRunReports(deps(world.pool), dave, run, { limit: 2, cursor: first.nextCursor });
    expect(secondAgain.reports.map((report) => report.ordinal)).toEqual(second.reports.map((report) => report.ordinal));
  });

  it("says a run with no reports has none", async () => {
    const world = await setup();
    const run = await makeRun(world, { state: "finished" });
    const page = await listRunReports(deps(world.pool), dave, run);
    expect(page.reports).toEqual([]);
    expect(page.hasMore).toBe(false);
  });

  it("passes through credibility and evidence availability", async () => {
    const world = await setup();
    const run = await makeRun(world, { state: "finished" });
    await putReport(world, run, { ordinal: 1 });
    const page = await listRunReports(deps(world.pool), dave, run);
    expect(page.reports[0]?.source).toBe("verified");
    expect(page.reports[0]?.evidenceAvailable).toBe(true);
    expect(page.reports[0]?.redacted).toBe(false);
  });

  it("refuses an unknown run instead of an empty page", async () => {
    const world = await setup();
    await expectApiError(listRunReports(deps(world.pool), dave, randomUUID()), "NOT_FOUND");
  });

  it("rejects a malformed run id", async () => {
    const world = await setup();
    await expectApiError(listRunReports(deps(world.pool), dave, "nope"), "VALIDATION_FAILED");
  });
});

/* ================================================================== */
/* 真库：跨项目                                                        */
/* ================================================================== */

describe("RP-R07 cross-project", () => {
  it("treats another project's run as absent", async () => {
    const mine = await setup("alpha");
    const theirs = await setup("beta");
    const foreign = await makeRun(theirs, { state: "finished" });
    // dave 在两个项目都是 viewer，所以权限不是失败原因——原因是这条运行
    // 不在调用方指定的项目里。
    await theirs.pool.query(
      `INSERT INTO project_members (project_id, member_id, role, granted_by)
       VALUES ($1,$2,'viewer',$3) ON CONFLICT (project_id, member_id) DO NOTHING`,
      [theirs.projectId, dave.id, alice.id],
    );
    await expectApiError(
      listRunReports(deps(mine.pool), dave, foreign, { projectId: mine.projectId }),
      "NOT_FOUND",
    );
  });

  it("reads the run when the project scope matches", async () => {
    const world = await setup();
    const run = await makeRun(world, { state: "finished" });
    await putReport(world, run, { ordinal: 1 });
    const page = await listRunReports(deps(world.pool), dave, run, { projectId: world.projectId });
    expect(page.reports).toHaveLength(1);
  });

  it("treats another project's work order as absent", async () => {
    const mine = await setup("alpha");
    const theirs = await setup("beta");
    await theirs.pool.query(
      `INSERT INTO project_members (project_id, member_id, role, granted_by)
       VALUES ($1,$2,'viewer',$3) ON CONFLICT (project_id, member_id) DO NOTHING`,
      [theirs.projectId, dave.id, alice.id],
    );
    await expectApiError(
      listWorkOrderRuns(deps(mine.pool), dave, mine.projectId, theirs.orderId),
      "NOT_FOUND",
    );
  });

  it("hides the run list from a non-member", async () => {
    const world = await setup();
    const stranger: Principal = { kind: "human", id: "stranger@example.test" };
    // 非成员拿到 NOT_FOUND：说「无权访问」等于承认这个项目存在。
    await expectApiError(runs(world, stranger), "NOT_FOUND");
  });
});
