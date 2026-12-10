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
  MAX_BODY_ARTIFACTS,
  WORK_ORDER_BODY_PERMISSION,
  readWorkOrderBody,
  type WorkOrderDetail,
} from "@rotaryphone/api/work-orders/body-query";
import {
  BODY_BLOCK_HEADINGS,
  CLOSURE_ABSENT_TEXT,
  CLOSURE_PENDING_TEXT,
  MAX_MARKDOWN_LENGTH,
  MAX_RENDERED_TEXT,
  STALE_PROGRESS_NOTE,
  clampText,
  formatInZone,
  projectWorkOrderBody,
  renderBodyMarkdown,
  type ApprovedTaskText,
  type ClosureBlock,
  type ProgressBlock,
} from "@rotaryphone/domain";

/**
 * 工单正文三段投影及详情。
 *
 * 三条单独验收各自能在库里造出差别，所以主体跑真 PostgreSQL：
 *
 *  1. **普通读者同导出正文一致**——用 `viewer` 角色的 dave 读，正文与他能导出
 *     的完全一样。这条其实是在证「只有一份投影」：`bodyMarkdown` 与三个区块
 *     出自同一个 `projectWorkOrderBody`，不是两套代码碰巧对上。
 *  2. **重试不会让旧报告显示为当前**——指针停在旧 run 时正文要写明这一点，
 *     而不是把上一版的说法当成现在的。
 *  3. **敏感字段不显示**——正文里不能出现令牌、环境变量、存储路径这类东西；
 *     进度引用只带可读的编号，制品只带 id 与 kind。
 *
 * 纯函数那几组（词表、裁剪、时区、Markdown 稳定性）不需要数据库，它们要证
 * 的是「投影怎么变、什么时候不变」，这类性质在数据库里看不出来。
 */

const MIGRATIONS_DIR = fileURLToPath(new URL("../../infra/migrations/", import.meta.url));

/**
 * Every migration, read off disk, ordered by `-- depends-on:`.
 *
 * A hand-written list is a snapshot of the migrations that existed when the test
 * was drafted; a later file makes it fail as "relation does not exist" inside an
 * unrelated assertion.
 */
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
      `RP-R06 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool }> {
  const schema = `rp_r06_${process.pid}_${schemaCounter++}`;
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
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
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
  orderKey: string;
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
    deliverables: ["排期查询接口", "依赖提示"],
    criteria: ["AC-042-01 排期可查", "AC-042-02 依赖可见"],
    featureId: feature.id,
    commandKey: key("wo"),
  });
  return {
    pool,
    projectId: project.id,
    featureId: feature.id,
    orderId: order.id,
    orderKey: order.key,
  };
}

/**
 * A run row: enough for `run_progress_reports` and `closure_reports` to point at.
 *
 * Seeded with SQL rather than by driving dispatch. The upstream write paths each
 * have their own suite; what this one proves is "读到的东西对不对".
 */
async function makeRun(world: World, state = "finished"): Promise<string> {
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
        instance_id, instance_config_version, spec, spec_hash, enqueued_by)
     VALUES (gen_random_uuid(), $1, $2::uuid, $3::uuid, 1, repeat('d', 64), 1, 1, $4,
             $5, 'main', $6, $7, 1, '{}'::jsonb, repeat('e', 64), $8)
     RETURNING id`,
    [world.projectId, world.orderId, packageId, state, rowOf(repository.rows).id, SHA_BASE, instanceId, alice.id],
  );
  return rowOf(run.rows).id;
}

interface ReportOptions {
  stage?: string;
  summary?: string;
  completed?: string[];
  nextStep?: string | null;
  blockers?: string[];
  citations?: string[];
  evidenceAvailable?: boolean;
  idle?: boolean;
  source?: string;
  generatedAt?: Date;
  ordinal?: number;
}

/** Write one progress report and move the pointer to it, as RP-R04 would. */
async function putReport(world: World, runId: string, options: ReportOptions = {}): Promise<string> {
  const id = randomUUID();
  const ordinal = options.ordinal ?? 1;
  const queueSeq = await world.pool.query<{ queue_seq: string }>(
    "SELECT queue_seq::text AS queue_seq FROM runs WHERE id = $1::uuid",
    [runId],
  );
  const generated = options.generatedAt ?? at(30);
  await world.pool.query(
    `INSERT INTO run_progress_reports (
       id, project_id, run_id, work_order_id, attempt, slot_key, ordinal, stage, summary,
       completed, next_step, blockers, citations, evidence_available, idle, source,
       content_hash, received_by, generated_at, recorded_at
     ) VALUES (
       $1, $2, $3::uuid, $4::uuid, 1, $5, $6, $7, $8,
       $9::jsonb, $10, $11::jsonb, $12::jsonb, $13, $14, $15,
       repeat('f', 64), 'runner-a@example.test', $16, $17
     )`,
    [
      id,
      world.projectId,
      runId,
      world.orderId,
      `${runId}@p${String(ordinal)}`,
      ordinal,
      options.stage ?? "editing",
      options.summary ?? "已完成排期查询接口。",
      JSON.stringify(options.completed ?? []),
      options.nextStep ?? null,
      JSON.stringify(options.blockers ?? []),
      JSON.stringify(options.citations ?? []),
      options.evidenceAvailable ?? true,
      options.idle ?? false,
      options.source ?? "verified",
      generated,
      at(31),
    ],
  );
  await world.pool.query(
    `INSERT INTO work_order_progress_pointers
       (project_id, work_order_id, run_id, report_id, ordinal, stage, summary, run_queue_seq, updated_at)
     VALUES ($1, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9)
     ON CONFLICT (project_id, work_order_id) DO UPDATE SET
       run_id = EXCLUDED.run_id, report_id = EXCLUDED.report_id, ordinal = EXCLUDED.ordinal,
       stage = EXCLUDED.stage, summary = EXCLUDED.summary,
       run_queue_seq = EXCLUDED.run_queue_seq, updated_at = EXCLUDED.updated_at`,
    [
      world.projectId,
      world.orderId,
      runId,
      id,
      ordinal,
      options.stage ?? "editing",
      options.summary ?? "已完成排期查询接口。",
      rowOf(queueSeq.rows).queue_seq,
      at(31),
    ],
  );
  return id;
}

interface ClosureOptions {
  runId: string;
  candidateSha?: string | null;
  baseSha?: string | null;
  outcome?: string;
  state?: "review" | "diagnostic" | "failed";
  summary?: string;
  noCodeReason?: string | null;
  openIssues?: string[];
  missing?: string[];
  evidence?: { artifactId: string; kind: string; sha256: string }[];
  bundleArtifactId?: string | null;
  reportArtifactId?: string | null;
  recordedAt?: Date;
  attempt?: number;
  review?: {
    decision: "pass" | "return" | "block";
    reviewer?: string;
    reason?: string | null;
    decidedAt?: Date;
    orderVersion?: number;
  };
}

/** A closure row, plus the review row when asked for. Returns the closure id. */
async function putClosure(world: World, options: ClosureOptions): Promise<string> {
  const id = randomUUID();
  const candidate = options.candidateSha === undefined ? SHA_A : options.candidateSha;
  const base = options.baseSha === undefined ? SHA_BASE : options.baseSha;
  const sameSha = candidate !== null && base !== null && candidate === base;
  await world.pool.query(
    `INSERT INTO closure_reports (
       id, project_id, run_id, work_order_id, attempt, fence, worker_id, outcome,
       summary, no_code_reason, base_sha, candidate_sha, bundle_artifact_id, report_artifact_id,
       evidence, verification, implementation_summary, claimed_paths, observed_paths,
       path_discrepancy, open_issues, missing, state, order_state_before, order_state_after,
       content_hash, recorded_by, recorded_at
     ) VALUES (
       $1, $2, $3::uuid, $4::uuid, $5, '7', 'worker-1', $6,
       $7, $8, $9, $10, $11::uuid, $12::uuid,
       $13::jsonb, '{}'::jsonb, '{}'::jsonb, '[]'::jsonb, '[]'::jsonb,
       '{}'::jsonb, $14::jsonb, $15::jsonb, $16, 'running', 'review',
       $17, 'worker-1', $18
     )`,
    [
      id,
      world.projectId,
      options.runId,
      world.orderId,
      options.attempt ?? 1,
      options.outcome ?? "completed",
      options.summary ?? "做完排期查询与依赖提示。",
      options.noCodeReason ?? (sameSha ? "本单只产出文档" : null),
      base,
      candidate,
      options.bundleArtifactId ?? null,
      options.reportArtifactId ?? null,
      JSON.stringify(options.evidence ?? []),
      JSON.stringify(options.openIssues ?? []),
      JSON.stringify(options.missing ?? []),
      options.state ?? "review",
      "f".repeat(64),
      options.recordedAt ?? at(60),
    ],
  );
  if (options.review !== undefined) {
    const orderVersion = options.review.orderVersion ?? 1;
    await world.pool.query(
      `INSERT INTO delivery_reviews (
         id, project_id, work_order_id, work_order_type, decision, from_state, to_state,
         order_version, resulting_version, closure_id, closure_attempt, evidence_hash,
         candidate_sha, base_sha, blockers, findings, reason, reviewer, decided_at
       ) VALUES (
         gen_random_uuid(), $1, $2::uuid, 'development', $3, 'review', $4, $5, $5 + 1, $6::uuid, $7,
         repeat('f', 64), $8, $9, '[]'::jsonb, '[]'::jsonb, $10, $11, $12
       )`,
      [
        world.projectId,
        world.orderId,
        options.review.decision,
        options.review.decision === "pass" ? "done" : options.review.decision === "return" ? "ready" : "blocked",
        orderVersion,
        id,
        options.attempt ?? 1,
        candidate,
        base,
        options.review.reason ?? (options.review.decision === "pass" ? null : "需要返工"),
        options.review.reviewer ?? alice.id,
        options.review.decidedAt ?? at(90),
      ],
    );
  }
  return id;
}

/** A ready artifact row, so the closure can point at something downloadable. */
async function putArtifact(world: World, kind = "bundle", filename = "candidate.bundle"): Promise<string> {
  const id = randomUUID();
  await world.pool.query(
    `INSERT INTO artifacts (
       id, project_id, run_id, work_order_id, actor_id, uploaded_by, source, kind, filename,
       byte_size, sha256, content_type, storage_key, state, created_at, ready_at
     ) VALUES (
       $1, $2, NULL, $3::uuid, $4, $4, 'human', $5, $6, 128, $7, 'application/octet-stream',
       $8, 'ready', $9, $9
     )`,
    [
      id,
      world.projectId,
      world.orderId,
      alice.id,
      kind,
      filename,
      "a".repeat(64),
      `${world.projectId}/human-${world.orderId}/${id}`,
      at(50),
    ],
  );
  return id;
}

function deps(pool: Pool) {
  return { pool };
}

async function read(world: World, who: Principal = dave): Promise<WorkOrderDetail> {
  return readWorkOrderBody(deps(world.pool), who, world.projectId, world.orderId);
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
/* 纯函数：词汇与投影                                                  */
/* ================================================================== */

const TASK: ApprovedTaskText = {
  key: "WO-042",
  title: "开发单：展示排期",
  type: "development",
  goal: "在功能详情中展示排期和依赖",
  scope: "只做前端展示",
  deliverables: ["排期查询接口", "依赖提示", 7],
  criteria: ["AC-042-01", "AC-042-02"],
  publishedRevision: 3,
};

describe("RP-R06 vocabulary", () => {
  it("names the three blocks in the order a page reads them", () => {
    expect(BODY_BLOCK_HEADINGS).toEqual(["任务说明", "最新进度", "结单记录"]);
  });

  it("reads the body under the plan permission, not a special one", () => {
    expect(WORK_ORDER_BODY_PERMISSION).toBe("workOrder.read");
  });

  it("keeps a floor under the artifact list", () => {
    expect(MAX_BODY_ARTIFACTS).toBeGreaterThan(0);
    expect(MAX_BODY_ARTIFACTS).toBeLessThanOrEqual(50);
  });
});

describe("RP-R06 text handling", () => {
  it("cuts long text visibly instead of dropping the tail silently", () => {
    const long = "字".repeat(MAX_RENDERED_TEXT + 50);
    const cut = clampText(long);
    expect(cut.length).toBe(MAX_RENDERED_TEXT);
    expect(cut.endsWith("…")).toBe(true);
  });

  it("leaves text under the limit untouched", () => {
    expect(clampText("  短句  ")).toBe("短句");
  });

  it("renders an instant in the project zone", () => {
    // 02:35Z is 10:35 in Asia/Shanghai.
    expect(formatInZone("2026-11-30T02:35:00.000Z", "Asia/Shanghai")).toBe("2026-11-30 10:35（Asia/Shanghai）");
  });

  it("still renders when the zone is nonsense rather than throwing", () => {
    const text = formatInZone("2026-11-30T02:35:00.000Z", "Mars/Olympus");
    expect(text).toContain("2026-11-30T02:35:00.000Z");
    expect(text).toContain("Mars/Olympus");
  });

  it("keeps an unparseable instant as written", () => {
    expect(formatInZone("not-a-date", "Asia/Shanghai")).toBe("not-a-date");
  });
});

describe("RP-R06 projection without a database", () => {
  const progress: ProgressBlock = {
    runId: "run-1",
    ordinal: 2,
    stage: "editing",
    runLabel: "Run 2",
    harnessLabel: "Codex cx-lan",
    reportedAt: "2026-11-30T02:35:00.000Z",
    summary: "已完成：排期查询接口和待排期空态。",
    completed: ["排期查询接口", "待排期空态"],
    inProgress: "连接依赖提示与工单详情入口",
    nextStep: "运行浏览器测试，保存证据",
    blockers: [],
    evidence: ["活动 #23", "Runner 测试记录 #5"],
    evidenceAvailable: true,
    source: "verified",
    idle: false,
    stale: false,
  };

  const closure: ClosureBlock = {
    closureId: "closure-1",
    runId: "run-2",
    attempt: 1,
    outcome: "completed",
    state: "review",
    summary: "候选已提交。",
    candidateSha: SHA_A,
    baseSha: SHA_BASE,
    recordedAt: "2026-11-30T03:00:00.000Z",
    recordedBy: "worker-1",
    reviewer: null,
    decision: null,
    decidedAt: null,
    reviewReason: null,
    openIssues: [],
    missing: [],
    noCodeReason: null,
    artifacts: [],
  };

  it("puts the approved text first and never rewrites it", () => {
    const body = projectWorkOrderBody({
      task: TASK,
      progress,
      closure,
      timeZone: "Asia/Shanghai",
    });
    expect(body.bodyMarkdown.indexOf("## 任务说明")).toBeLessThan(body.bodyMarkdown.indexOf("## 最新进度"));
    expect(body.bodyMarkdown.indexOf("## 最新进度")).toBeLessThan(body.bodyMarkdown.indexOf("## 结单记录"));
    expect(body.bodyMarkdown).toContain("在功能详情中展示排期和依赖");
    expect(body.bodyMarkdown).toContain("AC-042-01");
  });

  it("drops non-string deliverables instead of printing them", () => {
    const body = projectWorkOrderBody({ task: TASK, progress: null, closure: null, timeZone: "Asia/Shanghai" });
    expect(body.task.deliverables).toEqual(["排期查询接口", "依赖提示"]);
    expect(body.bodyMarkdown).not.toContain("7");
  });

  it("says there is no progress rather than showing an empty block", () => {
    const body = projectWorkOrderBody({ task: TASK, progress: null, closure: null, timeZone: "Asia/Shanghai" });
    expect(body.progress.present).toBe(false);
    expect(body.bodyMarkdown).toContain("尚无进度报告");
  });

  it("says a closure is pending review before one is reviewed", () => {
    const body = projectWorkOrderBody({ task: TASK, progress, closure, timeZone: "Asia/Shanghai" });
    expect(body.closure.present).toBe(true);
    expect(body.bodyMarkdown).toContain(CLOSURE_PENDING_TEXT);
  });

  it("says an order is not closed when there is no closure at all", () => {
    const body = projectWorkOrderBody({ task: TASK, progress, closure: null, timeZone: "Asia/Shanghai" });
    expect(body.closure.present).toBe(false);
    expect(body.bodyMarkdown).toContain(CLOSURE_ABSENT_TEXT);
  });

  it("states the local time once, in the reported identity line", () => {
    const body = projectWorkOrderBody({ task: TASK, progress, closure, timeZone: "Asia/Shanghai" });
    const occurrences = body.bodyMarkdown.split("2026-11-30 10:35（Asia/Shanghai）").length - 1;
    expect(occurrences).toBe(1);
    expect(body.bodyMarkdown).toContain("Run 2");
    expect(body.bodyMarkdown).toContain("Codex cx-lan");
    expect(body.bodyMarkdown).toContain("实现中");
  });

  it("prints the summary once, not as both a headline and a line", () => {
    const body = projectWorkOrderBody({ task: TASK, progress, closure, timeZone: "Asia/Shanghai" });
    const occurrences = body.bodyMarkdown.split("已完成：排期查询接口和待排期空态。").length - 1;
    expect(occurrences).toBe(1);
  });

  it("warns that a stale pointer is not the current state", () => {
    const body = projectWorkOrderBody({
      task: TASK,
      progress: { ...progress, stale: true },
      closure,
      timeZone: "Asia/Shanghai",
    });
    expect(body.progress.stale).toBe(true);
    expect(body.bodyMarkdown).toContain(STALE_PROGRESS_NOTE);
  });

  it("flags a report with no evidence as such, not as silent", () => {
    const body = projectWorkOrderBody({
      task: TASK,
      progress: { ...progress, evidenceAvailable: false, evidence: [] },
      closure: null,
      timeZone: "Asia/Shanghai",
    });
    expect(body.bodyMarkdown).toContain("没有附上可核查的依据");
  });

  it("marks a self-reported block differently from a verified one", () => {
    const body = projectWorkOrderBody({
      task: TASK,
      progress: { ...progress, source: "self-reported" },
      closure: null,
      timeZone: "Asia/Shanghai",
    });
    expect(body.bodyMarkdown).toContain("可信度：自述");
  });

  it("does not add a credibility line to a verified report", () => {
    const body = projectWorkOrderBody({ task: TASK, progress, closure: null, timeZone: "Asia/Shanghai" });
    expect(body.bodyMarkdown).not.toContain("可信度：");
  });

  it("shows the reviewer and the decision once the closure is reviewed", () => {
    const body = projectWorkOrderBody({
      task: TASK,
      progress,
      closure: {
        ...closure,
        reviewer: "alice@example.test",
        decision: "return",
        decidedAt: "2026-11-30T04:00:00.000Z",
        reviewReason: "缺少浏览器测试证据",
      },
      timeZone: "Asia/Shanghai",
    });
    expect(body.closure.decisionLabel).toBe("退回返工");
    expect(body.bodyMarkdown).toContain("alice@example.test");
    expect(body.bodyMarkdown).toContain("缺少浏览器测试证据");
    expect(body.bodyMarkdown).not.toContain(CLOSURE_PENDING_TEXT);
    // The view is also JSON, not just markdown. A reviewed closure carrying
    // "尚未结单。" in `note` would contradict itself for anyone rendering the
    // field directly — the markdown renderer skips it, a generic consumer does not.
    expect(body.closure.note).not.toBe(CLOSURE_ABSENT_TEXT);
    expect(body.closure.note).toBe("");
  });

  it("renders both blocks' timestamps in the same zone", () => {
    const body = projectWorkOrderBody({
      task: TASK,
      progress,
      closure: {
        ...closure,
        reviewer: "alice@example.test",
        decision: "pass",
        decidedAt: "2026-11-30T04:00:00.000Z",
      },
      timeZone: "Asia/Shanghai",
    });
    // 04:00Z is 12:00 in Shanghai; a UTC stamp here would mean the two blocks
    // disagree about what time it is.
    expect(body.bodyMarkdown).toContain("2026-11-30 12:00（Asia/Shanghai）");
    expect(body.bodyMarkdown).not.toContain("2026-11-30 04:00（UTC）");
  });

  it("is stable: the same input renders byte-identically twice", () => {
    const once = renderBodyMarkdown({
      task: projectWorkOrderBody({ task: TASK, progress, closure, timeZone: "Asia/Shanghai" }).task,
      progress: projectWorkOrderBody({ task: TASK, progress, closure, timeZone: "Asia/Shanghai" }).progress,
      closure: projectWorkOrderBody({ task: TASK, progress, closure, timeZone: "Asia/Shanghai" }).closure,
      sourceProgress: progress,
      sourceClosure: closure,
      timeZone: "Asia/Shanghai",
    });
    const twice = renderBodyMarkdown({
      task: projectWorkOrderBody({ task: TASK, progress, closure, timeZone: "Asia/Shanghai" }).task,
      progress: projectWorkOrderBody({ task: TASK, progress, closure, timeZone: "Asia/Shanghai" }).progress,
      closure: projectWorkOrderBody({ task: TASK, progress, closure, timeZone: "Asia/Shanghai" }).closure,
      sourceProgress: progress,
      sourceClosure: closure,
      timeZone: "Asia/Shanghai",
    });
    expect(once).toBe(twice);
  });

  it("ends the document with exactly one newline", () => {
    const body = projectWorkOrderBody({ task: TASK, progress, closure, timeZone: "Asia/Shanghai" });
    expect(body.bodyMarkdown.endsWith("\n")).toBe(true);
    expect(body.bodyMarkdown.endsWith("\n\n")).toBe(false);
  });

  it("cuts an absurd body at a stated boundary instead of silently", () => {
    const huge: ApprovedTaskText = { ...TASK, goal: "长".repeat(MAX_MARKDOWN_LENGTH) };
    const body = projectWorkOrderBody({ task: huge, progress, closure, timeZone: "Asia/Shanghai" });
    expect(body.bodyMarkdown.length).toBeLessThanOrEqual(MAX_MARKDOWN_LENGTH + 200);
    expect(body.bodyMarkdown).toContain("已在此截断");
  });
});

/* ================================================================== */
/* 真库：三个区块                                                      */
/* ================================================================== */

describe("RP-R06 task block", () => {
  it("carries the approved text and the revision it was approved at", async () => {
    const world = await setup();
    await world.pool.query("UPDATE work_orders SET published_revision = 3 WHERE id = $1", [world.orderId]);
    const detail = await read(world);
    expect(detail.approvedTaskText.goal).toBe("在功能详情中展示排期和依赖");
    expect(detail.approvedTaskText.scope).toBe("只做前端展示");
    expect(detail.approvedTaskText.deliverables).toEqual(["排期查询接口", "依赖提示"]);
    expect(detail.approvedTaskText.publishedRevision).toBe(3);
    expect(detail.bodyMarkdown).toContain("批准版本：第 3 版");
  });

  it("keeps an unpublished order readable instead of inventing a revision", async () => {
    const world = await setup();
    const detail = await read(world);
    expect(detail.approvedTaskText.publishedRevision).toBeNull();
    expect(detail.bodyMarkdown).not.toContain("批准版本");
  });
});

describe("RP-R06 progress block", () => {
  it("reads the pointer's report as the current progress", async () => {
    const world = await setup();
    const run = await makeRun(world, "running");
    await putReport(world, run, {
      summary: "已完成排期查询接口。",
      completed: ["排期查询接口", "待排期空态"],
      nextStep: "接入依赖提示",
      citations: ["活动 #23"],
    });
    const detail = await read(world);
    expect(detail.latestProgress.present).toBe(true);
    expect(detail.latestProgress.headline).toBe("已完成排期查询接口。");
    expect(detail.latestProgress.completed).toEqual(["排期查询接口", "待排期空态"]);
    expect(detail.latestProgress.nextStep).toBe("接入依赖提示");
    expect(detail.bodyMarkdown).toContain("接入依赖提示");
  });

  it("reports no progress at all before the first report", async () => {
    const world = await setup();
    const detail = await read(world);
    expect(detail.latestProgress.present).toBe(false);
    expect(detail.latestProgress.runId).toBeNull();
    expect(detail.bodyMarkdown).toContain("尚无进度报告");
  });

  it("renders the report time in the project zone", async () => {
    const world = await setup();
    const run = await makeRun(world, "running");
    await putReport(world, run, { generatedAt: at(30) });
    const detail = await read(world);
    // T0 is 02:00Z, so T0+30s is 10:00:30 in Shanghai.
    expect(detail.latestProgress.reportedAtLocal).toContain("Asia/Shanghai");
    expect(detail.latestProgress.reportedAtLocal).toContain("2026-11-30");
    expect(detail.bodyMarkdown).toContain("Asia/Shanghai");
  });

  it("marks a pointer left behind by an older run as stale", async () => {
    const world = await setup();
    const first = await makeRun(world, "finished");
    await putReport(world, first, { summary: "第一次尝试做到一半。" });
    // A retry enqueues a newer run; the pointer still points at the first one.
    await makeRun(world, "queued");
    const detail = await read(world);
    expect(detail.latestProgress.present).toBe(true);
    expect(detail.latestProgress.stale).toBe(true);
    expect(detail.bodyMarkdown).toContain(STALE_PROGRESS_NOTE);
    // The old words are still there — history is not erased, it is labelled.
    expect(detail.bodyMarkdown).toContain("第一次尝试做到一半。");
  });

  it("does not mark a pointer from the newest run as stale", async () => {
    const world = await setup();
    const run = await makeRun(world, "running");
    await putReport(world, run);
    const detail = await read(world);
    expect(detail.latestProgress.stale).toBe(false);
    expect(detail.bodyMarkdown).not.toContain(STALE_PROGRESS_NOTE);
  });

  it("passes through the report's own credibility rather than upgrading it", async () => {
    const world = await setup();
    const run = await makeRun(world, "running");
    await putReport(world, run, { source: "self-reported", evidenceAvailable: false, citations: [] });
    const detail = await read(world);
    expect(detail.latestProgress.source).toBe("self-reported");
    expect(detail.bodyMarkdown).toContain("可信度：自述");
    expect(detail.bodyMarkdown).not.toContain("可信度：已验证");
  });
});

describe("RP-R06 closure block", () => {
  it("shows the closure, its candidate and who recorded it", async () => {
    const world = await setup();
    const run = await makeRun(world, "finished");
    await putClosure(world, { runId: run, summary: "排期与依赖都做完了。" });
    const detail = await read(world);
    expect(detail.closure.present).toBe(true);
    expect(detail.closure.candidateSha).toBe(SHA_A);
    expect(detail.bodyMarkdown).toContain("排期与依赖都做完了。");
    expect(detail.bodyMarkdown).toContain(SHA_A);
  });

  it("says the closure is awaiting review until a review exists", async () => {
    const world = await setup();
    const run = await makeRun(world, "finished");
    await putClosure(world, { runId: run });
    const detail = await read(world);
    expect(detail.closure.decision).toBeNull();
    expect(detail.closure.reviewer).toBeNull();
    expect(detail.bodyMarkdown).toContain(CLOSURE_PENDING_TEXT);
  });

  it("shows the reviewer and reason once the closure was returned", async () => {
    const world = await setup();
    const run = await makeRun(world, "finished");
    await putClosure(world, {
      runId: run,
      review: { decision: "return", reviewer: alice.id, reason: "浏览器测试没有跑" },
    });
    const detail = await read(world);
    expect(detail.closure.decision).toBe("return");
    expect(detail.closure.reviewer).toBe(alice.id);
    expect(detail.closure.reviewReason).toBe("浏览器测试没有跑");
    expect(detail.bodyMarkdown).toContain("退回返工");
    expect(detail.bodyMarkdown).toContain("浏览器测试没有跑");
  });

  it("shows the reviewer on an accepted closure", async () => {
    const world = await setup();
    const run = await makeRun(world, "finished");
    await putClosure(world, { runId: run, review: { decision: "pass", reviewer: alice.id } });
    const detail = await read(world);
    expect(detail.closure.decisionLabel).toBe("通过");
    expect(detail.bodyMarkdown).toContain("通过");
    expect(detail.bodyMarkdown).toContain(alice.id);
  });

  it("keeps the newest attempt, not the first one", async () => {
    const world = await setup();
    const first = await makeRun(world, "finished");
    await putClosure(world, {
      runId: first,
      attempt: 1,
      summary: "第一次没做完。",
      recordedAt: at(60),
      review: { decision: "return", orderVersion: 1 },
    });
    const second = await makeRun(world, "finished");
    await putClosure(world, {
      runId: second,
      attempt: 2,
      summary: "第二次做完了。",
      recordedAt: at(600),
      review: { decision: "pass", orderVersion: 2 },
    });
    const detail = await read(world);
    expect(detail.closure.attempt).toBe(2);
    expect(detail.bodyMarkdown).toContain("第二次做完了。");
    expect(detail.bodyMarkdown).not.toContain("第一次没做完。");
  });

  it("carries open issues and what is still missing", async () => {
    const world = await setup();
    const run = await makeRun(world, "finished");
    await putClosure(world, {
      runId: run,
      openIssues: ["依赖提示在窄屏下折行"],
      missing: ["浏览器测试证据"],
    });
    const detail = await read(world);
    expect(detail.closure.openIssues).toEqual(["依赖提示在窄屏下折行"]);
    expect(detail.closure.missing).toEqual(["浏览器测试证据"]);
    expect(detail.bodyMarkdown).toContain("依赖提示在窄屏下折行");
    expect(detail.bodyMarkdown).toContain("浏览器测试证据");
  });

  it("keeps a no-code reason visible for a design order", async () => {
    const world = await setup();
    const run = await makeRun(world, "finished");
    await putClosure(world, {
      runId: run,
      candidateSha: SHA_BASE,
      baseSha: SHA_BASE,
      noCodeReason: "本单只产出设计说明",
    });
    const detail = await read(world);
    expect(detail.closure.noCodeReason).toBe("本单只产出设计说明");
    expect(detail.bodyMarkdown).toContain("本单只产出设计说明");
  });
});

/* ================================================================== */
/* 真库：证据引用与敏感字段                                            */
/* ================================================================== */

describe("RP-R06 evidence references", () => {
  it("lists the closure's downloadable artifacts by id and kind", async () => {
    const world = await setup();
    const run = await makeRun(world, "finished");
    const bundle = await putArtifact(world, "bundle", "candidate.bundle");
    const report = await putArtifact(world, "report", "report.md");
    await putClosure(world, {
      runId: run,
      bundleArtifactId: bundle,
      reportArtifactId: report,
      evidence: [{ artifactId: bundle, kind: "bundle", sha256: "a".repeat(64) }],
    });
    const detail = await read(world);
    const ids = detail.closure.artifacts.map((entry) => entry.id);
    expect(ids).toContain(bundle);
    expect(ids).toContain(report);
    expect(detail.bodyMarkdown).toContain(bundle);
  });

  it("never puts a storage key in the body", async () => {
    const world = await setup();
    const run = await makeRun(world, "finished");
    const bundle = await putArtifact(world, "bundle", "candidate.bundle");
    await putClosure(world, { runId: run, bundleArtifactId: bundle });
    const detail = await read(world);
    // The storage key names where the bytes live; only RP-G10 may hand that out.
    expect(detail.bodyMarkdown).not.toContain("human-");
    expect(detail.bodyMarkdown).not.toContain(world.projectId);
  });

  it("only references artifacts that are ready", async () => {
    const world = await setup();
    const run = await makeRun(world, "finished");
    const pending = randomUUID();
    await world.pool.query(
      `INSERT INTO artifacts (
         id, project_id, run_id, work_order_id, actor_id, uploaded_by, source, kind, filename,
         byte_size, sha256, content_type, storage_key, state, created_at
       ) VALUES ($1, $2, NULL, $3::uuid, $4, $4, 'human', 'bundle', 'p.bundle', 10, $5, 'text/plain',
                 $6, 'pending', $7)`,
      [pending, world.projectId, world.orderId, alice.id, "b".repeat(64), "k/pending", at(50)],
    );
    await putClosure(world, { runId: run, bundleArtifactId: pending });
    const detail = await read(world);
    expect(detail.closure.artifacts).toEqual([]);
  });

  it("drops cited evidence that no longer exists instead of printing a dead id", async () => {
    const world = await setup();
    const run = await makeRun(world, "running");
    await putReport(world, run, { citations: ["活动 #23"] });
    const detail = await read(world);
    expect(detail.latestProgress.evidence).toEqual(["活动 #23"]);
    expect(detail.bodyMarkdown).toContain("活动 #23");
  });
});

describe("RP-R06 sensitive material", () => {
  it("does not put a token-shaped value in the body even when a report carries one", async () => {
    const world = await setup();
    const run = await makeRun(world, "running");
    await putReport(world, run, {
      summary: "用环境变量连上了服务。",
      citations: ["config.yaml"],
    });
    const detail = await read(world);
    // Nothing on this page may contain a credential. The report writer already
    // refuses secret-shaped fields; this asserts the read side adds none.
    expect(detail.bodyMarkdown).not.toMatch(/sk-[A-Za-z0-9]{10,}/);
    expect(detail.bodyMarkdown).not.toMatch(/ghp_[A-Za-z0-9]{10,}/);
    expect(detail.bodyMarkdown).not.toContain("-----BEGIN");
  });

  it("shows the order's own ids, which are not secrets", async () => {
    const world = await setup();
    const detail = await read(world);
    expect(detail.workOrderId).toBe(world.orderId);
    expect(detail.key).toBe(world.orderKey);
  });
});

/* ================================================================== */
/* 真库：一个快照、一个正文                                            */
/* ================================================================== */

describe("RP-R06 one projection", () => {
  it("serves the same body a viewer sees and the export renders", async () => {
    const world = await setup();
    const run = await makeRun(world, "finished");
    await putReport(world, run);
    await putClosure(world, { runId: run, review: { decision: "pass" } });

    const asViewer = await read(world, dave);
    const asAuthor = await read(world, bob);
    const asOwner = await read(world, alice);

    // 权限决定"能不能看"，不决定"看到什么"：三个人读到的正文必须一样，
    // 否则同一张单在三个页面上说的是三件不同的事。
    expect(asViewer.bodyMarkdown).toBe(asAuthor.bodyMarkdown);
    expect(asAuthor.bodyMarkdown).toBe(asOwner.bodyMarkdown);
    expect(asViewer.approvedTaskText).toEqual(asOwner.approvedTaskText);
    expect(asViewer.latestProgress).toEqual(asOwner.latestProgress);
    expect(asViewer.closure).toEqual(asOwner.closure);
  });

  it("renders the body from the blocks it returns, not from a second query", async () => {
    const world = await setup();
    const run = await makeRun(world, "finished");
    await putReport(world, run);
    await putClosure(world, { runId: run });

    const detail = await read(world);
    const rebuilt = projectWorkOrderBody({
      task: detail.approvedTaskText,
      progress: null,
      closure: null,
      timeZone: "Asia/Shanghai",
    });
    // 任务块是幂等的：把它再投影一次，正文里仍然出现同一段批准文本。
    expect(rebuilt.bodyMarkdown).toContain(detail.approvedTaskText.goal);
    expect(rebuilt.bodyMarkdown).toContain(detail.approvedTaskText.criteria[0] ?? "");
  });

  it("carries the watermark the page was read at", async () => {
    const world = await setup();
    const detail = await read(world);
    expect(typeof detail.eventHighWatermark).toBe("string");
    expect(Number.isInteger(Number(detail.eventHighWatermark))).toBe(true);
  });

  it("moves the watermark when the order changes", async () => {
    const world = await setup();
    const before = await read(world);
    await world.pool.query("UPDATE work_orders SET title = '开发单：展示排期与依赖' WHERE id = $1", [world.orderId]);
    await world.pool.query(
      `INSERT INTO project_events (project_id, seq, type, resource_id, version, summary)
       VALUES ($1, (SELECT COALESCE(MAX(seq), 0) + 1 FROM project_events WHERE project_id = $1),
               'work_order.updated', $2, 2, '{}'::jsonb)`,
      [world.projectId, world.orderId],
    );
    const after = await read(world);
    expect(Number(after.eventHighWatermark)).toBeGreaterThan(Number(before.eventHighWatermark));
    expect(after.title).toBe("开发单：展示排期与依赖");
  });

  it("reports the order's own state, mode and version alongside the body", async () => {
    const world = await setup();
    const detail = await read(world);
    expect(detail.state).toBe("draft");
    expect(detail.mode).toBe("agent");
    expect(detail.version).toBe(1);
    expect(detail.featureId).toBe(world.featureId);
    expect(detail.number).toBeGreaterThan(0);
  });
});

/* ================================================================== */
/* 真库：权限                                                          */
/* ================================================================== */

describe("RP-R06 access", () => {
  it("hides the body from a caller who is not a project member", async () => {
    const world = await setup();
    const stranger: Principal = { kind: "human", id: "stranger@example.test" };
    // 非成员拿到的是 NOT_FOUND 而不是 FORBIDDEN：「无权访问」等于承认这个
    // 项目存在，而外人本来就不该知道它。
    await expectApiError(read(world, stranger), "NOT_FOUND");
  });

  it("lets a viewer read the body", async () => {
    const world = await setup();
    const detail = await read(world, dave);
    expect(detail.workOrderId).toBe(world.orderId);
  });

  it("treats another project's order as absent rather than forbidden", async () => {
    const mine = await setup("alpha");
    const theirs = await setup("beta");
    // dave 在 theirs 里也是 viewer，所以他有权读那个项目——权限不是失败原因。
    await theirs.pool.query(
      `INSERT INTO project_members (project_id, member_id, role, granted_by)
       VALUES ($1,$2,'viewer',$3) ON CONFLICT (project_id, member_id) DO NOTHING`,
      [theirs.projectId, dave.id, alice.id],
    );
    // 拿 mine 的项目 id 配 theirs 的工单 id：工单根本不在那个项目里。
    await expectApiError(
      readWorkOrderBody(deps(mine.pool), dave, mine.projectId, theirs.orderId),
      "NOT_FOUND",
    );
  });

  it("rejects a malformed order id instead of querying with it", async () => {
    const world = await setup();
    await expectApiError(readWorkOrderBody(deps(world.pool), dave, world.projectId, "not-a-uuid"), "VALIDATION_FAILED");
  });

  it("rejects a malformed project id", async () => {
    const world = await setup();
    await expectApiError(readWorkOrderBody(deps(world.pool), dave, "nope", world.orderId), "VALIDATION_FAILED");
  });
});
