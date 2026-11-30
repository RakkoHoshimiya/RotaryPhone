import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";
import { ApiError } from "@rotaryphone/api/http/errors";
import type { Principal } from "@rotaryphone/api/auth/principal";
import { createProject } from "@rotaryphone/api/projects/create";
import { createFeature } from "@rotaryphone/api/features/mutations";
import { createDocument, saveRevision } from "@rotaryphone/api/documents/revision";
import { reviewRevision } from "@rotaryphone/api/documents/review";
import {
  ACCEPTANCE_DRAFT_PERMISSION,
  ACCEPTANCE_DRAFT_SCHEMA,
  ACCEPTANCE_REPORT_KIND,
  CRITERION_OUTCOMES,
  CRITERION_REASONS,
  MAX_MANUAL_EVIDENCE,
  draftAcceptance,
  describeDraft,
  evidenceFingerprint,
  judgeCriterion,
  normaliseCriterionKey,
  summarise,
  type AcceptanceDraft,
  type CriterionEvidence,
  type CriterionResult,
} from "@rotaryphone/api/quality/acceptance-draft";

/**
 * 验收草稿：把批准的标准和绑在某个候选上的证据拼成一份逐条结论。
 *
 * 这组用例盯的是五件很容易做错的事：
 *
 *  1. **没有证据就是未验证**——不是「通过」，也不是空白。整份草稿在没有任何
 *     验证记录时，每一条必选标准都必须写着「未验证」。
 *  2. **人工附件不翻转结论**——上传一张截图不会让任何一条标准变成通过。
 *     「上传 = 通过」是这类工具最容易被滥用的通道。
 *  3. **候选换了就另起一版**——旧那版原样留在历史里。同一批证据重算不追加
 *     新修订，否则历史里全是无差别的重复。
 *  4. **候选必须能在这个功能里找到出处**——既不是交付提交、也没有结单候选
 *     的 SHA 一律拒，不能凭一个外来 sha 生成报告。
 *  5. **草稿是草稿**——不标 approved，不动工单状态，签署留给 RP-V07。
 *
 * 造数据走 SQL：上游（文档审批 / 验证登记 / 结单）各有大套测试，这里要证的是
 * 「读出来的结论对不对」。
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
      `RP-V06 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgresql:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool }> {
  const schema = `rp_v06_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max });
  await migrate(pool, await readMigrationFiles());
  return { pool };
}

const alice: Principal = { kind: "human", id: "alice@example.test" };
const bob: Principal = { kind: "human", id: "bob@example.test" };
const carol: Principal = { kind: "human", id: "carol@example.test" };
const dave: Principal = { kind: "human", id: "dave@example.test" };

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_BASE = "c".repeat(40);
const SHA_FOREIGN = "9".repeat(40);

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

/* ================================================================== */
/* fixtures                                                            */
/* ================================================================== */

/**
 * 每条标准三个字段：id、说明、是否必选。
 *
 * id 必须形如 `AC-…`：`assertCriteria` 与 024 的触发器都会校这个形状，
 * 草稿把它们原样写进 structured，所以造数据就要合法。
 */
interface SeedCriterion {
  id: string;
  text: string;
  required?: boolean;
}

interface World {
  pool: Pool;
  projectId: string;
  featureId: string;
  requirementId: string;
  planId: string;
  orderId: string;
}

interface SetupOptions {
  criteria?: readonly SeedCriterion[];
  /** 功能下「已审核通过」的交付 SHA；未集成时不给。 */
  delivery?: string | null;
}

async function approveDocument(
  pool: Pool,
  projectId: string,
  featureId: string,
  kind: "requirement" | "plan" | "acceptance_report",
  structured: Record<string, unknown>,
  title: string,
): Promise<string> {
  const doc = await createDocument({ pool }, bob, projectId, {
    scope: "feature",
    kind,
    featureId,
    title,
    body: `# ${title}\n\n内容。\n`,
    structured,
    commandKey: key(`doc-${kind}`),
  });
  await reviewRevision({ pool }, bob, projectId, doc.id, 1, {
    action: "submit",
    expectedVersion: 1,
    commandKey: key(`submit-${kind}`),
  });
  await reviewRevision({ pool }, alice, projectId, doc.id, 1, {
    action: "approve",
    expectedVersion: 1,
    commandKey: key(`approve-${kind}`),
  });
  return doc.id;
}

async function setup(label = "alpha", options: SetupOptions = {}): Promise<World> {
  const { pool } = await freshSchema();
  const project = await createProject(alice, { slug: label, name: "Alpha", timeZone: "Asia/Shanghai" }, { pool });
  await pool.query(
    `INSERT INTO project_members (project_id, member_id, role, granted_by)
     VALUES ($1,$2,'author',$3), ($1,$4,'viewer',$3), ($1,$5,'admin',$3)`,
    [project.id, bob.id, alice.id, dave.id, carol.id],
  );
  const feature = await createFeature({ pool }, alice, project.id, {
    title: "功能 A",
    ownerId: alice.id,
    summary: "",
  });

  const criteria = options.criteria ?? [
    { id: "AC-001-01", text: "导出为 Markdown" },
    { id: "AC-001-02", text: "权限校验生效" },
  ];
  const requirementId = await approveDocument(
    pool,
    project.id,
    feature.id,
    "requirement",
    {
      criteria: criteria.map((entry) => ({
        stableId: entry.id,
        description: entry.text,
        required: entry.required ?? true,
      })),
    },
    "需求文档",
  );
  const planId = await approveDocument(
    pool,
    project.id,
    feature.id,
    "plan",
    {},
    "实施方案",
  );

  const order = await pool.query<{ id: string }>(
    `INSERT INTO work_orders (id, project_id, number, work_order_key, type, title, goal, scope,
                              mode, feature_id, created_by, state)
     VALUES (gen_random_uuid(), $1, 1, 'WO-001', 'development', '开发单', '目标', '范围',
             'agent', $2::uuid, $3, 'review')
     RETURNING id`,
    [project.id, feature.id, alice.id],
  );
  const orderId = rowOf(order.rows).id;

  if (options.delivery !== undefined && options.delivery !== null) {
    const runId = await makeRun({ pool, projectId: project.id, featureId: feature.id } as World, orderId);
    const closureId = await insertClosure(
      { pool, projectId: project.id } as World,
      { runId, orderId, candidateSha: options.delivery, review: { decision: "pass" } },
    );
    expect(closureId).toMatch(/[0-9a-f-]{36}/);
  }

  return { pool, projectId: project.id, featureId: feature.id, requirementId, planId, orderId };
}

/** A run row with every foreign key `closure_reports` / `run_validation_runs` check. */
async function makeRun(world: World, orderId: string): Promise<string> {
  const repository = await world.pool.query<{ id: string }>(
    `INSERT INTO repositories (id, project_id, name, source_ref, allowed_refs, created_by)
     VALUES (gen_random_uuid(), $1, $3, $4, ARRAY['main'], $2)
     RETURNING id`,
    [world.projectId, alice.id, key("repo"), `https://example.test/${key("r")}.git`],
  );
  const repositoryId = rowOf(repository.rows).id;
  const pkg = await world.pool.query<{ id: string }>(
    `INSERT INTO task_packages (id, project_id, feature_id, kind, state, revision, created_by)
     VALUES (gen_random_uuid(), $1, $2::uuid, 'delivery', 'published', 1, $3) RETURNING id`,
    [world.projectId, world.featureId, alice.id],
  );
  const packageId = rowOf(pkg.rows).id;
  const publication = await world.pool.query<{ revision: number }>(
    `INSERT INTO package_publications
       (id, project_id, package_id, feature_id, kind, revision, sha256, snapshot, policy_version, published_by)
     VALUES (gen_random_uuid(), $1, $2::uuid, $3::uuid, 'delivery', 1, repeat('d', 64), '{}'::jsonb, 1, $4)
     RETURNING revision`,
    [world.projectId, packageId, world.featureId, alice.id],
  );
  const instance = await world.pool.query<{ id: string }>(
    `INSERT INTO harness_instances (id, name, kind, enabled, created_by)
     VALUES (gen_random_uuid(), $1, 'codex', true, $2) RETURNING id`,
    [key("inst"), alice.id],
  );
  await world.pool.query(
    `INSERT INTO harness_instance_versions (instance_id, version, config, capabilities, frozen_by)
     VALUES ($1, 1, '{}'::jsonb, '{}'::jsonb, $2)`,
    [rowOf(instance.rows).id, alice.id],
  );
  const run = await world.pool.query<{ id: string }>(
    `INSERT INTO runs
       (id, project_id, work_order_id, package_id, publication_revision, publication_sha256,
        generation, order_version, state, baseline_repository_id, baseline_ref, baseline_sha,
        instance_id, instance_config_version, spec, spec_hash, enqueued_by)
     VALUES (gen_random_uuid(), $1, $2::uuid, $3::uuid, $4, repeat('d', 64), 1, 1, 'finished',
             $5, 'main', $6, $7, 1, '{}'::jsonb, repeat('e', 64), $8)
     RETURNING id`,
    [
      world.projectId,
      orderId,
      packageId,
      rowOf(publication.rows).revision,
      repositoryId,
      SHA_BASE,
      rowOf(instance.rows).id,
      alice.id,
    ],
  );
  return rowOf(run.rows).id;
}

interface ClosureOptions {
  runId: string;
  orderId: string;
  candidateSha?: string | null;
  baseSha?: string | null;
  openIssues?: string[];
  review?: { decision: "pass" | "return" | "block"; orderVersion?: number };
}

async function insertClosure(world: World, options: ClosureOptions): Promise<string> {
  const id = (await world.pool.query<{ id: string }>("SELECT gen_random_uuid() AS id")).rows[0]!.id;
  const candidate = options.candidateSha === undefined ? SHA_A : options.candidateSha;
  const base = options.baseSha === undefined ? SHA_BASE : options.baseSha;
  const sameSha = candidate !== null && base !== null && candidate === base;
  await world.pool.query(
    `INSERT INTO closure_reports (
       id, project_id, run_id, work_order_id, attempt, fence, worker_id, outcome,
       summary, no_code_reason, base_sha, candidate_sha, evidence, verification,
       implementation_summary, claimed_paths, observed_paths, path_discrepancy,
       open_issues, missing, state, order_state_before, order_state_after,
       content_hash, recorded_by, recorded_at
     ) VALUES (
       $1, $2, $3::uuid, $4::uuid, 1, '7', 'worker-1', 'completed',
       '做完了', $5, $6, $7, '[]'::jsonb, '{}'::jsonb,
       '{}'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb,
       $8::jsonb, '[]'::jsonb, 'review', 'running', 'review',
       $9, 'worker-1', '2026-11-30T02:00:00.000Z'
     )`,
    [
      id,
      world.projectId,
      options.runId,
      options.orderId,
      sameSha ? "本单只产出文档" : null,
      base,
      candidate,
      JSON.stringify(options.openIssues ?? []),
      "f".repeat(64),
    ],
  );
  if (options.review !== undefined) {
    const decision = options.review.decision;
    await world.pool.query(
      `INSERT INTO delivery_reviews (
         id, project_id, work_order_id, work_order_type, decision, from_state, to_state,
         order_version, resulting_version, closure_id, closure_attempt, evidence_hash,
         candidate_sha, base_sha, blockers, findings, reason, reviewer, decided_at
       ) VALUES (
         gen_random_uuid(), $1, $2::uuid, 'development', $3, 'review', $4, $10, $10 + 1, $5::uuid, 1,
         $6, $7, $8, '[]'::jsonb, '[]'::jsonb, $9, $11, '2026-11-30T03:00:00.000Z'
       )`,
      [
        world.projectId,
        options.orderId,
        decision,
        decision === "pass" ? "done" : decision === "return" ? "ready" : "blocked",
        id,
        "f".repeat(64),
        candidate,
        base,
        decision === "pass" ? null : "需要重做",
        options.review.orderVersion ?? 1,
        alice.id,
      ],
    );
  }
  return id;
}

interface ValidationOptions {
  runId: string;
  orderId: string;
  candidateSha: string;
  status?: "passed" | "failed" | "errored" | "timed-out" | "uncovered" | "refused";
  assertions?: readonly { id: string; outcome: "passed" | "failed" | "missing" }[];
  uncovered?: readonly string[];
  recordedAt?: string;
  profileRev?: number;
}

/**
 * 一条验证记录。
 *
 * 库里有几条影子约束（`_passed_exits_zero`、`_passed_has_no_missing`、
 * `_passed_covers_required`、`_timed_out_consistent`），造数据时必须让
 * `status` 与其余字段自洽，否则插不进去——这也正是它们存在的理由。
 */
async function insertValidation(world: World, options: ValidationOptions): Promise<string> {
  const status = options.status ?? "passed";
  const assertions = options.assertions ?? [];
  const failed = assertions.filter((a) => a.outcome === "failed").length;
  const missing = assertions.filter((a) => a.outcome === "missing").length;
  const passed = assertions.filter((a) => a.outcome === "passed").length;
  const uncovered = options.uncovered ?? [];
  const logless = status !== "passed";
  void logless;
  const id = (
    await world.pool.query<{ id: string }>("SELECT gen_random_uuid() AS id")
  ).rows[0]!.id;
  await world.pool.query(
    `INSERT INTO run_validation_runs (
       id, project_id, run_id, work_order_id, attempt, test_run_id, worker_id, fence,
       candidate_sha, base_sha, profile_rev, profile_digest, image_digest, suite_digest,
       trusted_entry, argv, status, exit_code, timed_out, begun_at, ended_at, duration_ms,
       assertion_total, assertion_passed, assertion_failed, assertion_missing, uncovered,
       log_artifact_id, log_sha256, log_bytes, evidence, refusal, refusal_detail,
       content_hash, recorded_by, recorded_at
     ) VALUES (
       $1, $2, $3::uuid, $4::uuid, 1, $5, 'worker-1', '7',
       $6, $7, $8, repeat('1', 64), 'sha256:image', repeat('2', 64),
       'run-tests.sh', '["node","run.js"]'::jsonb, $9, $10, $11,
       '2026-11-30T02:10:00.000Z', '2026-11-30T02:20:00.000Z', 600000,
       $12, $13, $14, $15, $16::jsonb,
       NULL, NULL, NULL, '[]'::jsonb, NULL, NULL,
       $17, 'worker-1', $18
     )`,
    [
      id,
      world.projectId,
      options.runId,
      options.orderId,
      key("test-run"),
      options.candidateSha,
      SHA_BASE,
      options.profileRev ?? 1,
      status,
      status === "passed" ? 0 : 1,
      status === "timed-out",
      assertions.length,
      passed,
      failed,
      missing,
      JSON.stringify(uncovered),
      "3".repeat(64),
      options.recordedAt ?? "2026-11-30T02:20:00.000Z",
    ],
  );
  let position = 0;
  for (const assertion of assertions) {
    await world.pool.query(
      `INSERT INTO run_validation_assertions
         (id, project_id, validation_id, assertion_id, outcome, position)
       VALUES (gen_random_uuid(), $1, $2::uuid, $3, $4, $5)`,
      [world.projectId, id, assertion.id, assertion.outcome, position++],
    );
  }
  return id;
}

interface ArtifactOptions {
  workOrderId: string;
  kind?: string;
  filename?: string;
  sha?: string;
  uploadedBy?: string;
  state?: "ready" | "pending" | "failed";
}

/** 一条人工附件：`run_id IS NULL` + `actor_id` 是库里对「人传的」的定义。 */
async function insertArtifact(world: World, options: ArtifactOptions): Promise<string> {
  const id = (
    await world.pool.query<{ id: string }>("SELECT gen_random_uuid() AS id")
  ).rows[0]!.id;
  const sha = options.sha ?? "4".repeat(64);
  const state = options.state ?? "ready";
  await world.pool.query(
    `INSERT INTO artifacts (
       id, project_id, run_id, work_order_id, actor_id, uploaded_by, source, kind,
       filename, byte_size, sha256, content_type, storage_key, state, ready_at
     ) VALUES (
       $1, $2, NULL, $3::uuid, $4, $4, 'human', $5,
       $6, 1024, $7, 'text/plain', $8, $9,
       CASE WHEN $9 = 'ready' THEN '2026-11-30T02:30:00.000Z'::timestamptz ELSE NULL END
     )`,
    [
      id,
      world.projectId,
      options.workOrderId,
      options.uploadedBy ?? bob.id,
      options.kind ?? "attachment",
      options.filename ?? "截图.txt",
      sha,
      `${world.projectId}/human-${options.workOrderId}/${sha}`,
      state,
    ],
  );
  return id;
}

/**
 * 给功能补一条已审核交付，走审核接口会动工单状态，这里只造事实。
 *
 * `delivery_reviews_one_per_version` 限定「一张单的同一版只能审一次」，
 * 所以第二次审核必须落在下一版上——这也正是真实流程的样子。
 */
let deliveryVersion = 0;
async function putDelivery(world: World, candidate: string): Promise<void> {
  const runId = await makeRun(world, world.orderId);
  deliveryVersion += 1;
  await insertClosure(world, {
    runId,
    orderId: world.orderId,
    candidateSha: candidate,
    review: { decision: "pass", orderVersion: deliveryVersion },
  });
}

async function reportDocument(world: World): Promise<{ id: string; currentRev: number; approvedRev: number | null } | null> {
  const found = await world.pool.query<{ id: string; current_rev: number; approved_rev: number | null }>(
    `SELECT id, current_rev, approved_rev FROM documents
      WHERE project_id = $1 AND feature_id = $2::uuid AND kind = $3`,
    [world.projectId, world.featureId, ACCEPTANCE_REPORT_KIND],
  );
  const row = found.rows[0];
  if (row === undefined) return null;
  return { id: row.id, currentRev: row.current_rev, approvedRev: row.approved_rev };
}

function draft(world: World, candidate?: string | null): Promise<AcceptanceDraft> {
  return draftAcceptance({ pool: world.pool }, bob, world.projectId, world.featureId, { candidate });
}

async function error(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (thrown) {
    if (thrown instanceof ApiError) return thrown;
    throw thrown;
  }
  throw new Error("expected the call to be rejected");
}

/* ================================================================== */
/* 词汇表与纯判定                                                       */
/* ================================================================== */

describe("RP-V06 vocabulary", () => {
  it("writes drafts as an author, not as a signer", () => {
    expect(ACCEPTANCE_DRAFT_PERMISSION).toBe("document.write");
  });

  it("names the only document kind an acceptance report may live in", () => {
    expect(ACCEPTANCE_REPORT_KIND).toBe("acceptance_report");
  });

  it("stamps the shape so a client can tell versions apart", () => {
    expect(ACCEPTANCE_DRAFT_SCHEMA).toBe(1);
  });

  it("keeps the three outcomes a criterion can have", () => {
    expect(CRITERION_OUTCOMES).toEqual(["verified", "failed", "unverified"]);
  });

  it("never treats 没验过 as an outcome of its own kind", () => {
    // 三种结论里只有一种是通过；「未验证」既不等于通过也不等于失败。
    expect(CRITERION_OUTCOMES).not.toContain("passed");
    expect(CRITERION_REASONS).toContain("no-verification");
  });

  it("caps how many manual attachments a draft lists", () => {
    expect(MAX_MANUAL_EVIDENCE).toBeGreaterThan(0);
    expect(Number.isInteger(MAX_MANUAL_EVIDENCE)).toBe(true);
  });
});

describe("RP-V06 judging a criterion", () => {
  const passing = new Map<string, CriterionEvidence>([
    ["AC-001-01", { assertionId: "AC-001-01", outcome: "passed", detail: null }],
  ]);

  it("normalises ids the same way the verifier does", () => {
    expect(normaliseCriterionKey(" ac 001 01 ")).toBe("AC-001-01");
    expect(normaliseCriterionKey("AC-001_01")).toBe("AC-001-01");
  });

  it("verifies a criterion whose assertion passed", () => {
    const judged = judgeCriterion({
      stableId: "AC-001-01",
      required: true,
      assertions: passing,
      uncovered: new Set(),
      hasVerification: true,
    });
    expect(judged.outcome).toBe("verified");
    expect(judged.reason).toBe("assertion-passed");
    expect(judged.evidence).toHaveLength(1);
  });

  it("fails a criterion whose assertion failed", () => {
    const judged = judgeCriterion({
      stableId: "AC-001-01",
      required: true,
      assertions: new Map([["AC-001-01", { assertionId: "AC-001-01", outcome: "failed", detail: "boom" }]]),
      uncovered: new Set(),
      hasVerification: true,
    });
    expect(judged.outcome).toBe("failed");
    expect(judged.reason).toBe("assertion-failed");
  });

  it("treats a missing assertion as unverified rather than as a pass", () => {
    // missing 是「必选断言根本没出现」。判定顺序反过来写的话，它会被算成
    // 「没有失败的断言」——也就是通过。
    const judged = judgeCriterion({
      stableId: "AC-001-01",
      required: true,
      assertions: new Map([["AC-001-01", { assertionId: "AC-001-01", outcome: "missing", detail: null }]]),
      uncovered: new Set(),
      hasVerification: true,
    });
    expect(judged.outcome).toBe("unverified");
    expect(judged.reason).toBe("assertion-missing");
  });

  it("marks a configured-but-unexecuted assertion as uncovered", () => {
    const judged = judgeCriterion({
      stableId: "AC-001-02",
      required: true,
      assertions: passing,
      uncovered: new Set(["AC-001-02"]),
      hasVerification: true,
    });
    expect(judged.outcome).toBe("unverified");
    expect(judged.reason).toBe("assertion-uncovered");
  });

  it("says 没有验证记录 when the whole candidate has no run", () => {
    const judged = judgeCriterion({
      stableId: "AC-001-01",
      required: true,
      assertions: new Map(),
      uncovered: new Set(),
      hasVerification: false,
    });
    expect(judged.outcome).toBe("unverified");
    expect(judged.reason).toBe("no-verification");
  });

  it("separates 必选但没断言 from 非必选", () => {
    const required = judgeCriterion({
      stableId: "AC-001-01",
      required: true,
      assertions: new Map(),
      uncovered: new Set(),
      hasVerification: true,
    });
    const optional = judgeCriterion({
      stableId: "AC-001-02",
      required: false,
      assertions: new Map(),
      uncovered: new Set(),
      hasVerification: true,
    });
    expect(required.reason).toBe("no-assertion");
    expect(optional.reason).toBe("not-required");
    expect(required.outcome).toBe("unverified");
    expect(optional.outcome).toBe("unverified");
  });
});

describe("RP-V06 summarising a draft", () => {
  function criterion(id: string, required: boolean, outcome: CriterionResult["outcome"]): CriterionResult {
    return {
      stableId: id,
      description: id,
      required,
      ordinal: 0,
      outcome,
      reason: outcome === "verified" ? "assertion-passed" : "no-assertion",
      evidence: [],
    };
  }

  it("counts each outcome once and keeps required counts apart", () => {
    const summary = summarise([
      criterion("AC-1", true, "verified"),
      criterion("AC-2", true, "unverified"),
      criterion("AC-3", false, "failed"),
    ]);
    expect(summary).toMatchObject({
      total: 3,
      verified: 1,
      failed: 1,
      unverified: 1,
      required: 2,
      requiredVerified: 1,
      requiredUnverified: 1,
      allRequiredVerified: false,
    });
  });

  it("refuses to call a feature with no required criteria verified", () => {
    // 全非必选时「必选项全通过」是空真；这里按「不可判定」处理，
    // 由签署人自己看全部标准，而不是让空集合把门打开。
    const summary = summarise([criterion("AC-1", false, "verified")]);
    expect(summary.required).toBe(0);
    expect(summary.allRequiredVerified).toBe(false);
  });
});

/* ================================================================== */
/* 生成草稿                                                            */
/* ================================================================== */

describe("RP-V06 drafting", () => {
  it("creates the acceptance report document on first use", async () => {
    const world = await setup("draft-create");
    await putDelivery(world, SHA_A);
    expect(await reportDocument(world)).toBeNull();

    const draft1 = await draft(world);
    expect(draft1.document.created).toBe(true);
    expect(draft1.document.rev).toBe(1);
    expect(draft1.document.previousRev).toBeNull();
    expect(draft1.candidateSha).toBe(SHA_A);
    expect(draft1.featureKey).toBe("FEAT-001");
    const stored = await reportDocument(world);
    expect(stored).not.toBeNull();
  });

  it("keeps the draft a draft: never approves the document", async () => {
    // 草稿被自动标成 approved 的话，验收报告就成了「系统自己批的」。
    const world = await setup("draft-not-approved");
    await putDelivery(world, SHA_A);
    await draft(world);
    const stored = await reportDocument(world);
    expect(stored?.approvedRev).toBeNull();
    const status = await world.pool.query<{ status: string }>(
      "SELECT status FROM documents WHERE project_id = $1 AND id = $2::uuid",
      [world.projectId, stored?.id ?? ""],
    );
    expect(rowOf(status.rows).status).toBe("draft");
  });

  it("does not touch the work order", async () => {
    const world = await setup("draft-order-untouched");
    await putDelivery(world, SHA_A);
    const before = await world.pool.query<{ state: string; version: number }>(
      "SELECT state, version FROM work_orders WHERE project_id = $1 AND id = $2::uuid",
      [world.projectId, world.orderId],
    );
    await draft(world);
    const after = await world.pool.query<{ state: string; version: number }>(
      "SELECT state, version FROM work_orders WHERE project_id = $1 AND id = $2::uuid",
      [world.projectId, world.orderId],
    );
    expect(after.rows).toEqual(before.rows);
  });

  it("pins the requirement and plan revisions it was built from", async () => {
    const world = await setup("draft-pins-inputs");
    await putDelivery(world, SHA_A);
    const draft1 = await draft(world);
    expect(draft1.requirement.documentId).toBe(world.requirementId);
    expect(draft1.requirement.rev).toBe(1);
    expect(draft1.requirement.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(draft1.plan.documentId).toBe(world.planId);
    expect(draft1.plan.rev).toBe(1);
  });

  it("writes every approved criterion into the body in order", async () => {
    const world = await setup("draft-body");
    await putDelivery(world, SHA_A);
    const draft1 = await draft(world);
    expect(draft1.criteria.map((c) => c.stableId)).toEqual(["AC-001-01", "AC-001-02"]);
    const stored = await reportDocument(world);
    const revision = await world.pool.query<{ body: string; structured: Record<string, unknown> }>(
      "SELECT body, structured FROM document_revisions WHERE document_id = $1::uuid AND rev = 1",
      [stored?.id ?? ""],
    );
    const row = rowOf(revision.rows);
    expect(row.body).toContain("## 逐条标准");
    expect(row.body).toContain("AC-001-01");
    expect(row.body).toContain("AC-001-02");
    expect(row.body).toContain(SHA_A);
  });

  it("records the machine-readable draft next to the criteria", async () => {
    const world = await setup("draft-structured");
    await putDelivery(world, SHA_A);
    const draft1 = await draft(world);
    const stored = await reportDocument(world);
    const revision = await world.pool.query<{ structured: Record<string, unknown> }>(
      "SELECT structured FROM document_revisions WHERE document_id = $1::uuid AND rev = 1",
      [stored?.id ?? ""],
    );
    const structured = rowOf(revision.rows).structured as {
      criteria: unknown[];
      acceptanceDraft: Record<string, unknown>;
    };
    expect(Array.isArray(structured.criteria)).toBe(true);
    expect(structured.acceptanceDraft.candidateSha).toBe(SHA_A);
    expect(structured.acceptanceDraft.evidenceHash).toBe(draft1.evidenceHash);
  });

  it("indexes the criteria of that revision too", async () => {
    // 024 的触发器会从 structured.criteria 建索引；草稿带上了它，
    // 「这份报告当时按哪几条标准写的」才查得回来。
    const world = await setup("draft-indexed");
    await putDelivery(world, SHA_A);
    await draft(world);
    const stored = await reportDocument(world);
    const indexed = await world.pool.query<{ stable_id: string }>(
      "SELECT stable_id FROM acceptance_criteria WHERE document_id = $1::uuid AND rev = 1 ORDER BY ordinal",
      [stored?.id ?? ""],
    );
    expect(indexed.rows.map((row) => row.stable_id)).toEqual(["AC-001-01", "AC-001-02"]);
  });
});

/* ================================================================== */
/* 证据                                                                */
/* ================================================================== */

describe("RP-V06 evidence", () => {
  it("marks every criterion unverified when the candidate has no validation", async () => {
    const world = await setup("evidence-none");
    await putDelivery(world, SHA_A);
    const draft1 = await draft(world);
    expect(draft1.verification).toBeNull();
    for (const criterion of draft1.criteria) {
      expect(criterion.outcome).toBe("unverified");
      expect(criterion.reason).toBe("no-verification");
    }
    expect(draft1.summary.verified).toBe(0);
    expect(draft1.summary.allRequiredVerified).toBe(false);
    expect(describeDraft(draft1)).toContain("没有绑定任何独立验证");
  });

  it("verifies the criteria whose assertions passed", async () => {
    const world = await setup("evidence-pass");
    await putDelivery(world, SHA_A);
    const runId = await makeRun(world, world.orderId);
    await insertValidation(world, {
      runId,
      orderId: world.orderId,
      candidateSha: SHA_A,
      status: "passed",
      assertions: [
        { id: "AC-001-01", outcome: "passed" },
        { id: "AC-001-02", outcome: "passed" },
      ],
    });
    const draft1 = await draft(world);
    expect(draft1.criteria.map((c) => c.outcome)).toEqual(["verified", "verified"]);
    expect(draft1.summary.allRequiredVerified).toBe(true);
    expect(draft1.verification?.status).toBe("passed");
    expect(describeDraft(draft1)).toContain("可以提交验收人签署");
  });

  it("never turns a failed assertion into a pass", async () => {
    const world = await setup("evidence-fail");
    await putDelivery(world, SHA_A);
    const runId = await makeRun(world, world.orderId);
    await insertValidation(world, {
      runId,
      orderId: world.orderId,
      candidateSha: SHA_A,
      status: "failed",
      assertions: [
        { id: "AC-001-01", outcome: "passed" },
        { id: "AC-001-02", outcome: "failed" },
      ],
    });
    const draft1 = await draft(world);
    expect(draft1.criteria.map((c) => c.outcome)).toEqual(["verified", "failed"]);
    expect(draft1.failedAssertions).toContain("AC-001-02");
    expect(draft1.summary.allRequiredVerified).toBe(false);
    expect(describeDraft(draft1)).toContain("未通过");
  });

  it("never turns a missing assertion into a pass", async () => {
    const world = await setup("evidence-missing");
    await putDelivery(world, SHA_A);
    const runId = await makeRun(world, world.orderId);
    await insertValidation(world, {
      runId,
      orderId: world.orderId,
      candidateSha: SHA_A,
      status: "errored",
      assertions: [{ id: "AC-001-01", outcome: "missing" }],
    });
    const draft1 = await draft(world);
    const first = draft1.criteria.find((c) => c.stableId === "AC-001-01");
    expect(first?.outcome).toBe("unverified");
    expect(first?.reason).toBe("assertion-missing");
  });

  it("ignores a validation that belongs to another candidate", async () => {
    // 同一功能下另一版候选的验证记录不能拿来给这一版作证：
    // 测试结果不随 SHA 迁移。
    const world = await setup("evidence-other-sha");
    await putDelivery(world, SHA_A);
    const otherRun = await makeRun(world, world.orderId);
    await insertValidation(world, {
      runId: otherRun,
      orderId: world.orderId,
      candidateSha: SHA_B,
      status: "passed",
      assertions: [{ id: "AC-001-01", outcome: "passed" }],
    });
    const draft1 = await draft(world, SHA_A);
    expect(draft1.verification).toBeNull();
    expect(draft1.criteria.every((c) => c.outcome === "unverified")).toBe(true);
  });

  it("reads the newest validation for the candidate", async () => {
    const world = await setup("evidence-newest");
    await putDelivery(world, SHA_A);
    const runId = await makeRun(world, world.orderId);
    await insertValidation(world, {
      runId,
      orderId: world.orderId,
      candidateSha: SHA_A,
      status: "failed",
      assertions: [{ id: "AC-001-01", outcome: "failed" }],
      recordedAt: "2026-11-30T01:00:00.000Z",
    });
    await insertValidation(world, {
      runId,
      orderId: world.orderId,
      candidateSha: SHA_A,
      status: "passed",
      assertions: [
        { id: "AC-001-01", outcome: "passed" },
        { id: "AC-001-02", outcome: "passed" },
      ],
      recordedAt: "2026-11-30T05:00:00.000Z",
    });
    const draft1 = await draft(world);
    expect(draft1.verification?.status).toBe("passed");
    expect(draft1.criteria.every((c) => c.outcome === "verified")).toBe(true);
  });

  it("lists a manual attachment without letting it verify anything", async () => {
    // 人传的截图能说明「有人看过」，但它不是独立验证。
    // 让它翻转结论等于给出「上传即通过」的后门。
    const world = await setup("evidence-manual");
    await putDelivery(world, SHA_A);
    await insertArtifact(world, { workOrderId: world.orderId, filename: "验收截图.txt" });
    const draft1 = await draft(world);
    expect(draft1.manualEvidence).toHaveLength(1);
    expect(draft1.manualEvidence[0]?.filename).toBe("验收截图.txt");
    expect(draft1.criteria.every((c) => c.outcome === "unverified")).toBe(true);
    expect(draft1.summary.verified).toBe(0);
  });

  it("leaves out attachments that are not ready", async () => {
    const world = await setup("evidence-manual-pending");
    await putDelivery(world, SHA_A);
    await insertArtifact(world, { workOrderId: world.orderId, filename: "pending.txt", state: "pending" });
    const draft1 = await draft(world);
    expect(draft1.manualEvidence).toHaveLength(0);
  });

  it("collects open issues from reviewed closures", async () => {
    const world = await setup("evidence-issues");
    await putDelivery(world, SHA_A);
    const runId = await makeRun(world, world.orderId);
    await insertClosure(world, {
      runId,
      orderId: world.orderId,
      candidateSha: SHA_A,
      openIssues: ["导出大文件会超时"],
    });
    const draft1 = await draft(world);
    expect(draft1.openIssues).toContain("导出大文件会超时");
  });

  it("says so plainly when the feature has no delivery candidate at all", async () => {
    const world = await setup("evidence-no-candidate");
    const rejected = await error(draft(world));
    expect(rejected.status).toBe(422);
    expect(rejected.message).toContain("还没有可验收的交付候选");
  });
});

/* ================================================================== */
/* 候选换版与幂等                                                       */
/* ================================================================== */

describe("RP-V06 candidate changes", () => {
  it("keeps the old draft as history when the candidate moves on", async () => {
    const world = await setup("candidate-moves");
    await putDelivery(world, SHA_A);
    const first = await draft(world, SHA_A);
    expect(first.document.rev).toBe(1);

    // 第二版交付：换一个已审核交付 SHA，草稿另起一版。
    await putDelivery(world, SHA_B);
    const second = await draft(world, SHA_B);
    expect(second.document.rev).toBe(2);
    expect(second.document.previousRev).toBe(1);
    expect(second.candidateSha).toBe(SHA_B);

    const revisions = await world.pool.query<{ rev: number; body: string }>(
      "SELECT rev, body FROM document_revisions WHERE document_id = $1::uuid ORDER BY rev",
      [second.document.documentId],
    );
    expect(revisions.rows).toHaveLength(2);
    // 旧那版原样留着，而且说的还是旧候选。
    expect(rowOf(revisions.rows).body).toContain(SHA_A);
    expect(revisions.rows[1]!.body).toContain(SHA_B);
  });

  it("recomputes the draft for the newest candidate without rewriting the old one", async () => {
    const world = await setup("candidate-recompute");
    await putDelivery(world, SHA_A);
    const first = await draft(world);
    await putDelivery(world, SHA_B);
    // 不点名时取最新的已审核交付。
    const second = await draft(world);
    expect(first.candidateSha).toBe(SHA_A);
    expect(second.candidateSha).toBe(SHA_B);
    expect(second.document.rev).toBe(2);
  });

  it("does not append a revision when the evidence has not changed", async () => {
    // 连点两次「生成」不该在历史里留下两版一模一样的报告。
    const world = await setup("candidate-idempotent");
    await putDelivery(world, SHA_A);
    const first = await draft(world);
    const second = await draft(world);
    expect(second.document.rev).toBe(first.document.rev);
    expect(second.reused).toBe(true);
    expect(second.evidenceHash).toBe(first.evidenceHash);
    const revisions = await world.pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM document_revisions WHERE document_id = $1::uuid",
      [first.document.documentId],
    );
    expect(rowOf(revisions.rows).n).toBe("1");
  });

  it("appends a revision when new evidence lands on the same candidate", async () => {
    const world = await setup("candidate-new-evidence");
    await putDelivery(world, SHA_A);
    const first = await draft(world);
    expect(first.summary.verified).toBe(0);

    const runId = await makeRun(world, world.orderId);
    await insertValidation(world, {
      runId,
      orderId: world.orderId,
      candidateSha: SHA_A,
      status: "passed",
      assertions: [
        { id: "AC-001-01", outcome: "passed" },
        { id: "AC-001-02", outcome: "passed" },
      ],
    });
    const second = await draft(world);
    expect(second.document.rev).toBe(first.document.rev + 1);
    expect(second.reused).toBe(false);
    expect(second.summary.verified).toBe(2);
    expect(second.evidenceHash).not.toBe(first.evidenceHash);
  });

  it("keeps the fingerprint stable across regenerations", async () => {
    // 指纹里不含时间：同一批证据重算还是同一份草稿，
    // 否则「重新生成」会把历史刷成噪声。
    const world = await setup("candidate-fingerprint");
    await putDelivery(world, SHA_A);
    const first = await draft(world);
    const again = await draft(world);
    expect(again.evidenceHash).toBe(first.evidenceHash);
    expect(again.draftHash).toBe(first.draftHash);
  });
});

/* ================================================================== */
/* 拒绝                                                                */
/* ================================================================== */

describe("RP-V06 refusals", () => {
  it("refuses a candidate that never appeared in this feature", async () => {
    const world = await setup("refuse-foreign");
    await putDelivery(world, SHA_A);
    const rejected = await error(draft(world, SHA_FOREIGN));
    expect(rejected.status).toBe(422);
    expect(rejected.message).toContain("不属于这个功能");
    expect((rejected.details as { field?: string }).field).toBe("candidate");
  });

  it("refuses a malformed sha outright", async () => {
    const world = await setup("refuse-malformed");
    await putDelivery(world, SHA_A);
    const rejected = await error(draft(world, "not-a-sha"));
    expect(rejected.status).toBe(422);
    expect((rejected.details as { field?: string }).field).toBe("candidate");
  });

  it("accepts a candidate that is only a pending closure", async () => {
    // 还没集成、但已经提交审核的候选也能出草稿：验收人要在集成前看结果。
    const world = await setup("accept-pending");
    const runId = await makeRun(world, world.orderId);
    await insertClosure(world, { runId, orderId: world.orderId, candidateSha: SHA_A, review: { decision: "return" } });
    const draft1 = await draft(world, SHA_A);
    expect(draft1.candidateSha).toBe(SHA_A);
    expect(draft1.deliverySha).toBeNull();
  });

  it("refuses a reader without document.write", async () => {
    const world = await setup("refuse-viewer");
    await putDelivery(world, SHA_A);
    const rejected = await error(
      draftAcceptance({ pool: world.pool }, dave, world.projectId, world.featureId, {}),
    );
    expect(rejected.status).toBe(403);
  });

  it("treats another project as nonexistent", async () => {
    const world = await setup("refuse-other-project");
    await putDelivery(world, SHA_A);
    const other = await createProject(alice, { slug: "beta", name: "Beta", timeZone: "Asia/Shanghai" }, { pool: world.pool });
    const rejected = await error(
      draftAcceptance({ pool: world.pool }, bob, other.id, world.featureId, {}),
    );
    // 非成员 → 404；是成员但功能不在那个项目 → 也是 404（不承认这个 id 存在）。
    expect([403, 404]).toContain(rejected.status);
  });

  it("refuses when the requirement was never approved", async () => {
    const world = await setup("refuse-no-requirement");
    await putDelivery(world, SHA_A);
    // 把需求文档退回草稿：没有批准的需求，就没有可依据的标准。
    await world.pool.query(
      "UPDATE documents SET status = 'draft', approved_rev = NULL WHERE project_id = $1 AND id = $2::uuid",
      [world.projectId, world.requirementId],
    );
    const rejected = await error(draft(world));
    expect(rejected.status).toBe(409);
  });
});

/* ================================================================== */
/* 指纹                                                                */
/* ================================================================== */

describe("RP-V06 fingerprint", () => {
  const base = {
    featureId: "11111111-1111-4111-8111-111111111111",
    candidateSha: SHA_A,
    requirement: { documentId: "22222222-2222-4222-8222-222222222222", rev: 1, sha256: "a".repeat(64) },
    plan: { documentId: "33333333-3333-4333-8333-333333333333", rev: 2, sha256: "b".repeat(64) },
    verification: null,
    criteria: [] as CriterionResult[],
    failedAssertions: [] as string[],
    uncovered: [] as string[],
    openIssues: [] as string[],
    manualEvidence: [],
  };

  it("is stable for identical inputs", () => {
    expect(evidenceFingerprint(base)).toBe(evidenceFingerprint({ ...base }));
  });

  it("changes when the candidate changes", () => {
    expect(evidenceFingerprint({ ...base, candidateSha: SHA_B })).not.toBe(evidenceFingerprint(base));
  });

  it("changes when the requirement revision changes", () => {
    expect(
      evidenceFingerprint({ ...base, requirement: { ...base.requirement, rev: 2 } }),
    ).not.toBe(evidenceFingerprint(base));
  });

  it("changes when a criterion outcome changes", () => {
    const criterion: CriterionResult = {
      stableId: "AC-001-01",
      description: "导出",
      required: true,
      ordinal: 0,
      outcome: "verified",
      reason: "assertion-passed",
      evidence: [],
    };
    expect(evidenceFingerprint({ ...base, criteria: [criterion] })).not.toBe(
      evidenceFingerprint({ ...base, criteria: [{ ...criterion, outcome: "unverified" }] }),
    );
  });

  it("does not change when only the manual attachment order moves", () => {
    const one = {
      artifactId: "44444444-4444-4444-8444-444444444444",
      workOrderId: "55555555-5555-4555-8555-555555555555",
      kind: "attachment",
      filename: "a.txt",
      sha256: "c".repeat(64),
      byteSize: 1,
      uploadedBy: bob.id,
      readyAt: null,
    };
    const other = {
      ...one,
      artifactId: "66666666-6666-4666-8666-666666666666",
      filename: "b.txt",
      sha256: "d".repeat(64),
    };
    expect(evidenceFingerprint({ ...base, manualEvidence: [one, other] })).toBe(
      evidenceFingerprint({ ...base, manualEvidence: [other, one] }),
    );
  });
});

/* ================================================================== */
/* 标准换版                                                            */
/* ================================================================== */

describe("RP-V06 criteria changes", () => {
  it("reads the criteria of the approved revision, not a later draft", async () => {
    const world = await setup("criteria-approved-only", {
      criteria: [{ id: "AC-001-01", text: "导出为 Markdown" }],
    });
    await putDelivery(world, SHA_A);
    // 作者改一版还没审的标准：草稿不该跟着变。
    await saveRevision({ pool: world.pool }, bob, world.projectId, world.requirementId, {
      expectedVersion: 1,
      body: "# 需求文档\n\n新版。\n",
      structured: {
        criteria: [{ stableId: "AC-001-01", description: "导出为 PDF", required: true }],
      },
      commandKey: key("req-edit"),
    });
    const draft1 = await draft(world);
    expect(draft1.criteria).toHaveLength(1);
    expect(draft1.criteria[0]?.description).toBe("导出为 Markdown");
    expect(draft1.requirement.rev).toBe(1);
  });

  it("drops criteria that the approved revision no longer lists", async () => {
    const world = await setup("criteria-shrink", {
      criteria: [
        { id: "AC-001-01", text: "导出为 Markdown" },
        { id: "AC-001-02", text: "权限校验生效" },
      ],
    });
    await putDelivery(world, SHA_A);
    const first = await draft(world);
    expect(first.criteria).toHaveLength(2);

    // 批准一版只剩一条标准的需求：下一份草稿只该有那一条。
    const next = await saveRevision({ pool: world.pool }, bob, world.projectId, world.requirementId, {
      expectedVersion: 1,
      body: "# 需求文档\n\n删掉一条。\n",
      structured: { criteria: [{ stableId: "AC-001-01", description: "导出为 Markdown", required: true }] },
      commandKey: key("req-shrink"),
    });
    await reviewRevision({ pool: world.pool }, bob, world.projectId, world.requirementId, next.rev, {
      action: "submit",
      expectedVersion: next.rev,
      commandKey: key("submit-shrink"),
    });
    await reviewRevision({ pool: world.pool }, alice, world.projectId, world.requirementId, next.rev, {
      action: "approve",
      expectedVersion: next.rev,
      commandKey: key("approve-shrink"),
    });

    const second = await draft(world);
    expect(second.criteria.map((c) => c.stableId)).toEqual(["AC-001-01"]);
    expect(second.requirement.rev).toBe(2);
    // 换了输入依据就是新版草稿，旧的照样留着。
    expect(second.document.rev).toBe(first.document.rev + 1);
  });
});
