import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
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
import { createDocument } from "@rotaryphone/api/documents/revision";
import { reviewRevision } from "@rotaryphone/api/documents/review";
import {
  ACCEPTANCE_REPORT_KIND,
  draftAcceptance,
  type AcceptanceDraft,
  type CriterionResult,
} from "@rotaryphone/api/quality/acceptance-draft";
import {
  ACCEPTANCE_READ_PERMISSION,
  ACCEPTANCE_SIGN_PERMISSION,
  ACCEPTANCE_SIGN_SCHEMA,
  SIGN_DECISIONS,
  SIGN_REFUSALS,
  createSignatureLookup,
  describeSignature,
  judgeDeviation,
  listAcceptanceSignatures,
  readAcceptanceSignature,
  revokeAcceptanceSignature,
  signAcceptance,
  tally,
} from "@rotaryphone/api/quality/acceptance-sign";
import type { AcceptanceSignDeps, DeviationClaim } from "@rotaryphone/api/quality/acceptance-sign";

/**
 * 验收签署：把「可以交付」这句话钉死在一个候选、一版报告和一份证据指纹上。
 *
 * 这组用例盯的是六件最容易做错的事：
 *
 *  1. **签的是那一页，不是那个功能。** 报告重生成过、证据换过、候选换过，都必须
 *     拒绝——拒绝的理由要能说清是哪一样变了。
 *  2. **不信客户端。** 浏览器说「全部通过」不算数：服务端从库里重读标准与验证
 *     记录，标准里多了一条没人验过的必选，签署就得被挡住。
 *  3. **有条件通过的条件来自标准本身。** 只有非必选标准能记偏差；给必选标准记
 *     偏差等于给自己发许可。
 *  4. **签署只追加。** UPDATE 与 DELETE 在库层就被拒；撤销是另记一条。
 *  5. **同一个候选只有一条有效签署。** 两次点击不产生两条，重放要认出是重放。
 *  6. **验收门读到的就是这里写下的。** `createSignatureLookup` 只认未撤销、
 *     且按候选精确匹配的那一条。
 *
 * 造数据走 SQL：草稿由 RP-V06 的真实现生成（它自己有大套测试），这里要证的是
 * 「签署这一步读得对不对、拒得对不对」。
 */
const MIGRATIONS_DIR = fileURLToPath(new URL("../../infra/migrations/", import.meta.url));

async function readMigrationFiles(): Promise<MigrationFile[]> {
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
      `RP-V07 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgresql:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(): Promise<{ pool: Pool }> {
  const schema = `rp_v07_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max: 4 });
  await migrate(pool, await readMigrationFiles());
  return { pool };
}

const alice: Principal = { kind: "human", id: "alice@example.test" };
const bob: Principal = { kind: "human", id: "bob@example.test" };
const carol: Principal = { kind: "human", id: "carol@example.test" };
const dave: Principal = { kind: "human", id: "dave@example.test" };
const erin: Principal = { kind: "human", id: "erin@example.test" };
const runner: Principal = { kind: "runner", id: "runner-1" };

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_BASE = "c".repeat(40);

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
  delivery?: string | null;
  /** 额外造几张验收单，用来验证签署与工单的绑定规则。 */
  acceptanceOrders?: number;
}

async function approveDocument(
  pool: Pool,
  projectId: string,
  featureId: string,
  kind: "requirement" | "plan",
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
  const planId = await approveDocument(pool, project.id, feature.id, "plan", {}, "实施方案");

  const order = await pool.query<{ id: string }>(
    `INSERT INTO work_orders (id, project_id, number, work_order_key, type, title, goal, scope,
                              mode, feature_id, created_by, state)
     VALUES (gen_random_uuid(), $1, 1, 'WO-001', 'development', '开发单', '目标', '范围',
             'agent', $2::uuid, $3, 'review')
     RETURNING id`,
    [project.id, feature.id, alice.id],
  );
  const orderId = rowOf(order.rows).id;

  for (let index = 0; index < (options.acceptanceOrders ?? 0); index += 1) {
    await pool.query(
      `INSERT INTO work_orders (id, project_id, number, work_order_key, type, title, goal, scope,
                                mode, feature_id, created_by, state)
       VALUES (gen_random_uuid(), $1, $2, $3, 'acceptance', '验收单', '目标', '范围',
               'manual', $4::uuid, $5, 'review')`,
      [project.id, 10 + index, `WO-0${10 + index}`, feature.id, alice.id],
    );
  }

  const world: World = { pool, projectId: project.id, featureId: feature.id, requirementId, planId, orderId };
  if (options.delivery !== undefined && options.delivery !== null) {
    await putDelivery(world, options.delivery);
  }
  return world;
}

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
  review?: { decision: "pass" | "return" | "block"; orderVersion?: number };
}

async function insertClosure(world: World, options: ClosureOptions): Promise<string> {
  const id = (await world.pool.query<{ id: string }>("SELECT gen_random_uuid() AS id")).rows[0]!.id;
  const candidate = options.candidateSha === undefined ? SHA_A : options.candidateSha;
  await world.pool.query(
    `INSERT INTO closure_reports (
       id, project_id, run_id, work_order_id, attempt, fence, worker_id, outcome,
       summary, no_code_reason, base_sha, candidate_sha, evidence, verification,
       implementation_summary, claimed_paths, observed_paths, path_discrepancy,
       open_issues, missing, state, order_state_before, order_state_after,
       content_hash, recorded_by, recorded_at
     ) VALUES (
       $1, $2, $3::uuid, $4::uuid, 1, '7', 'worker-1', 'completed',
       '做完了', NULL, $5, $6, '[]'::jsonb, '{}'::jsonb,
       '{}'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb,
       '[]'::jsonb, '[]'::jsonb, 'review', 'running', 'review',
       $7, 'worker-1', '2026-11-30T02:00:00.000Z'
     )`,
    [id, world.projectId, options.runId, options.orderId, SHA_BASE, candidate, "f".repeat(64)],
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
        SHA_BASE,
        decision === "pass" ? null : "需要重做",
        options.review.orderVersion ?? 1,
        alice.id,
      ],
    );
  }
  return id;
}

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

/** Inserts a ready human attachment, the way the upload path would. */
async function insertManualArtifact(world: World, filename = "验收截图.txt"): Promise<string> {
  const id = (await world.pool.query<{ id: string }>("SELECT gen_random_uuid() AS id")).rows[0]!.id;
  await world.pool.query(
    `INSERT INTO artifacts (
       id, project_id, run_id, work_order_id, actor_id, uploaded_by, source, kind,
       filename, byte_size, sha256, content_type, storage_key, state, ready_at
     ) VALUES ($1, $2, NULL, $3::uuid, $4, $4, 'human', 'attachment',
       $5, 1024, $6, 'text/plain', $7, 'ready', $8)`,
    [
      id,
      world.projectId,
      world.orderId,
      alice.id,
      filename,
      "4".repeat(64),
      `${world.projectId}/${id}`,
      "2026-11-30T05:00:00.000Z",
    ],
  );
  return id;
}

interface ValidationOptions {
  runId: string;
  orderId: string;
  candidateSha: string;
  status?: "passed" | "failed" | "uncovered";
  assertions?: readonly { id: string; outcome: "passed" | "failed" | "missing" }[];
  uncovered?: readonly string[];
  recordedAt?: string;
}

async function insertValidation(world: World, options: ValidationOptions): Promise<string> {
  const status = options.status ?? "passed";
  const assertions = options.assertions ?? [];
  const failed = assertions.filter((a) => a.outcome === "failed").length;
  const missing = assertions.filter((a) => a.outcome === "missing").length;
  const passed = assertions.filter((a) => a.outcome === "passed").length;
  const uncovered = options.uncovered ?? [];
  const id = (await world.pool.query<{ id: string }>("SELECT gen_random_uuid() AS id")).rows[0]!.id;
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
       $6, $7, 1, repeat('1', 64), 'sha256:image', repeat('2', 64),
       'run-tests.sh', '["node","run.js"]'::jsonb, $8, $9, false,
       '2026-11-30T02:10:00.000Z', '2026-11-30T02:20:00.000Z', 600000,
       $10, $11, $12, $13, $14::jsonb,
       NULL, NULL, NULL, '[]'::jsonb, NULL, NULL,
       $15, 'worker-1', $16
     )`,
    [
      id,
      world.projectId,
      options.runId,
      options.orderId,
      key("test-run"),
      options.candidateSha,
      SHA_BASE,
      status,
      status === "passed" ? 0 : 1,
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

async function insertArtifact(world: World, workOrderId: string): Promise<string> {
  const id = (await world.pool.query<{ id: string }>("SELECT gen_random_uuid() AS id")).rows[0]!.id;
  const sha = randomBytes(32).toString("hex");
  await world.pool.query(
    `INSERT INTO artifacts (
       id, project_id, run_id, work_order_id, actor_id, uploaded_by, source, kind,
       filename, byte_size, sha256, content_type, storage_key, state, ready_at
     ) VALUES ($1, $2, NULL, $3::uuid, $4, $4, 'human', 'attachment',
       $5, 1024, $6, 'text/plain', $7, 'ready', '2026-11-30T02:30:00.000Z'::timestamptz)`,
    [id, world.projectId, workOrderId, bob.id, key("file.txt"), sha, `${world.projectId}/human-${workOrderId}/${sha}`],
  );
  return id;
}

/** 交给 RP-V06 的真实现生成草稿，再把它当作签署对象。 */
function makeDraft(world: World, candidate: string): Promise<AcceptanceDraft> {
  return draftAcceptance({ pool: world.pool }, bob, world.projectId, world.featureId, { candidate });
}

function signDeps(world: World): AcceptanceSignDeps {
  return { pool: world.pool };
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

function refusalOf(thrown: ApiError): unknown {
  return (thrown.details as { refusal?: unknown } | undefined)?.refusal;
}

/**
 * 一个「可以签通过」的功能：需求两条必选、方案已批准、候选 SHA_A 有一条
 * 两条断言都通过的验证记录。
 */
async function readyWorld(options: { criteria?: readonly SeedCriterion[] } = {}): Promise<{
  world: World;
  draft: AcceptanceDraft;
}> {
  const world = await setup("alpha", { criteria: options.criteria });
  const runId = await makeRun(world, world.orderId);
  await insertValidation(world, {
    runId,
    orderId: world.orderId,
    candidateSha: SHA_A,
    assertions: [
      { id: "AC-001-01", outcome: "passed" },
      { id: "AC-001-02", outcome: "passed" },
    ],
  });
  // 结单候选让 SHA_A 成为这个功能「说得出口」的交付：签署要求候选能在这里找到出处。
  await insertClosure(world, { runId, orderId: world.orderId, candidateSha: SHA_A });
  await putDelivery(world, SHA_A);
  const draft = await makeDraft(world, SHA_A);
  return { world, draft };
}

/* ================================================================== */
/* 词汇表与纯判定                                                       */
/* ================================================================== */

describe("RP-V07 vocabulary", () => {
  it("asks for the acceptance signature permission", () => {
    expect(ACCEPTANCE_SIGN_PERMISSION).toBe("acceptance.sign");
  });

  it("lets anyone who can read the feature read the signature", () => {
    expect(ACCEPTANCE_READ_PERMISSION).toBe("feature.read");
  });

  it("stamps the shape so a client can tell versions apart", () => {
    expect(ACCEPTANCE_SIGN_SCHEMA).toBe(1);
  });

  it("keeps the three decisions a signature can carry", () => {
    expect(SIGN_DECISIONS).toEqual(["pass", "conditional", "reject"]);
  });

  it("names the refusals rather than returning bare booleans", () => {
    expect(SIGN_REFUSALS).toContain("report-superseded");
    expect(SIGN_REFUSALS).toContain("evidence-changed");
    expect(SIGN_REFUSALS).toContain("deviation-not-allowed");
  });

  it("has no refusal for a service signing", () => {
    // 服务签名在守卫那层就被 `HUMAN_ONLY_PERMISSIONS` 挡下，进不到这里；
    // 留一个同义码只会让人以为这条路径需要自己判身份。
    expect(SIGN_REFUSALS as readonly string[]).not.toContain("not-a-human");
  });
});

describe("RP-V07 tallying", () => {
  function criterion(overrides: Partial<CriterionResult> & { stableId: string }): CriterionResult {
    return {
      description: "标准",
      required: true,
      ordinal: 0,
      outcome: "verified",
      reason: "assertion-passed",
      evidence: [],
      ...overrides,
    };
  }

  it("counts the three outcomes separately", () => {
    const summary = tally([
      criterion({ stableId: "AC-001-01" }),
      criterion({ stableId: "AC-001-02", outcome: "failed", reason: "assertion-failed" }),
      criterion({ stableId: "AC-001-03", outcome: "unverified", reason: "no-verification" }),
    ]);
    expect(summary).toMatchObject({ total: 3, verified: 1, failed: 1, unverified: 1 });
    expect(summary.allRequiredVerified).toBe(false);
  });

  it("treats a failed optional criterion as a failure, not as a gap", () => {
    // 「没验」和「验了没过」是两件事：后者不能靠记偏差糊过去。
    const summary = tally([
      criterion({ stableId: "AC-001-01" }),
      criterion({ stableId: "AC-001-02", required: false, outcome: "failed", reason: "assertion-failed" }),
    ]);
    expect(summary.failed).toBe(1);
    expect(summary.unverified).toBe(0);
  });

  it("counts an unverified optional criterion outside the required gaps", () => {
    const summary = tally([
      criterion({ stableId: "AC-001-01" }),
      criterion({ stableId: "AC-001-02", required: false, outcome: "unverified", reason: "no-assertion" }),
    ]);
    expect(summary.unverified).toBe(1);
    expect(summary.requiredUnverified).toBe(0);
    expect(summary.allRequiredVerified).toBe(true);
  });
});

describe("RP-V07 judging a deviation", () => {
  const criteria: CriterionResult[] = [
    {
      stableId: "AC-001-01",
      description: "必选",
      required: true,
      ordinal: 0,
      outcome: "unverified",
      reason: "no-verification",
      evidence: [],
    },
    {
      stableId: "AC-001-02",
      description: "可选",
      required: false,
      ordinal: 1,
      outcome: "unverified",
      reason: "no-verification",
      evidence: [],
    },
  ];

  it("refuses a deviation on a required criterion", () => {
    const judged = judgeDeviation({ stableId: "AC-001-01", reason: "下个迭代补" }, criteria);
    expect(judged.ok).toBe(false);
    if (!judged.ok) expect(judged.refusal).toBe("deviation-not-allowed");
  });

  it("allows a deviation on an optional criterion", () => {
    expect(judgeDeviation({ stableId: "AC-001-02", reason: "截图不适用" }, criteria).ok).toBe(true);
  });

  it("refuses a deviation that names a criterion the report does not have", () => {
    const judged = judgeDeviation({ stableId: "AC-999-99", reason: "随便" }, criteria);
    expect(judged.ok).toBe(false);
    if (!judged.ok) expect(judged.refusal).toBe("deviation-unknown");
  });

  it("refuses a deviation with no reason", () => {
    const judged = judgeDeviation({ stableId: "AC-001-02", reason: "   " }, criteria);
    expect(judged.ok).toBe(false);
    if (!judged.ok) expect(judged.refusal).toBe("deviation-reason-missing");
  });
});

/* ================================================================== */
/* 签署                                                               */
/* ================================================================== */

describe("RP-V07 signing", () => {
  it("records who signed which report, and answers with the row it wrote", async () => {
    const { world, draft } = await readyWorld();
    const result = await signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
      revision: draft.document.rev,
      candidateSha: SHA_A,
      evidenceHash: draft.evidenceHash,
      decision: "pass",
    });

    expect(result.replayed).toBe(false);
    expect(result.delivered).toBe(true);
    expect(result.signature).toMatchObject({
      decision: "pass",
      candidateSha: SHA_A,
      reportRevision: draft.document.rev,
      reportSha256: draft.document.sha256,
      evidenceHash: draft.evidenceHash,
      signedBy: alice.id,
      revoked: false,
      criteriaTotal: 2,
      criteriaVerified: 2,
      requiredUnverified: 0,
    });
    expect(result.signature.signatureId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("writes a project event so the signature shows up on the timeline", async () => {
    const { world, draft } = await readyWorld();
    const result = await signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
      revision: draft.document.rev,
      candidateSha: SHA_A,
      evidenceHash: draft.evidenceHash,
      decision: "pass",
    });
    const events = await world.pool.query<{ type: string; summary: Record<string, unknown> }>(
      `SELECT type, summary FROM project_events WHERE project_id = $1 AND type = 'feature.acceptance_signed'`,
      [world.projectId],
    );
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0]!.summary).toMatchObject({
      signatureId: result.signature.signatureId,
      candidateSha: SHA_A,
      decision: "pass",
      signedBy: alice.id,
    });
  });

  it("pins the candidate the report was written for", async () => {
    const { world } = await readyWorld();
    // 换一个候选来签：报告讲的是 SHA_A，签 SHA_B 就是拿别人的验收给你背书。
    const runId = await makeRun(world, world.orderId);
    await insertValidation(world, {
      runId,
      orderId: world.orderId,
      candidateSha: SHA_B,
      assertions: [{ id: "AC-001-01", outcome: "passed" }],
    });
    await insertClosure(world, { runId, orderId: world.orderId, candidateSha: SHA_B });
    const other = await makeDraft(world, SHA_B);

    const thrown = await error(
      signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
        revision: other.document.rev,
        candidateSha: SHA_A,
        evidenceHash: other.evidenceHash,
        decision: "pass",
      }),
    );
    expect(thrown.code).toBe("CONFLICT");
    expect(refusalOf(thrown)).toBe("candidate-mismatch");
  });

  it("refuses to sign a revision the draft has already moved past", async () => {
    const { world, draft } = await readyWorld();
    await insertArtifact(world, world.orderId);
    const newer = await makeDraft(world, SHA_A);
    expect(newer.document.rev).toBe(draft.document.rev + 1);

    const thrown = await error(
      signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
        revision: draft.document.rev,
        candidateSha: SHA_A,
        evidenceHash: draft.evidenceHash,
        decision: "pass",
      }),
    );
    expect(thrown.code).toBe("STALE_VERSION");
    expect(refusalOf(thrown)).toBe("report-superseded");
    // 旧那版仍然是历史里可读的一页。
    const kept = await world.pool.query<{ rev: number }>(
      `SELECT rev FROM document_revisions WHERE document_id = $1::uuid ORDER BY rev`,
      [draft.document.documentId],
    );
    expect(kept.rows.map((row) => row.rev)).toContain(draft.document.rev);
  });

  it("refuses an evidence fingerprint that is not this report's", async () => {
    const { world, draft } = await readyWorld();
    const thrown = await error(
      signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
        revision: draft.document.rev,
        candidateSha: SHA_A,
        evidenceHash: "0".repeat(64),
        decision: "pass",
      }),
    );
    expect(thrown.code).toBe("CONFLICT");
    expect(refusalOf(thrown)).toBe("evidence-hash-mismatch");
  });

  it("refuses when the evidence moved after the report was generated", async () => {
    const { world, draft } = await readyWorld();
    // 同候选又来了一条更新的验证记录：报告引用的那条已经不是「现在这一条」了。
    const runId = await makeRun(world, world.orderId);
    await insertValidation(world, {
      runId,
      orderId: world.orderId,
      candidateSha: SHA_A,
      assertions: [{ id: "AC-001-01", outcome: "passed" }],
      recordedAt: "2026-11-30T05:00:00.000Z",
    });

    const thrown = await error(
      signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
        revision: draft.document.rev,
        candidateSha: SHA_A,
        evidenceHash: draft.evidenceHash,
        decision: "pass",
      }),
    );
    expect(thrown.code).toBe("CONFLICT");
    expect(refusalOf(thrown)).toBe("evidence-changed");
    const changes = (thrown.details as { changes?: string[] }).changes ?? [];
    expect(changes.join("；")).toContain("验证记录");
  });

  it("signs a candidate whose evidence includes a manual attachment", async () => {
    // 草稿过去没有把 manualEvidence 写进 `structured.acceptanceDraft`，于是签署
    // 时读到的是空数组、和库里实时的 ready 人工附件永远对不上，一律 409。
    // 结果是：只要功能带一件人工附件，验收就签不出来。
    const { world } = await readyWorld();
    await insertManualArtifact(world);
    const draft = await makeDraft(world, SHA_A);
    expect(draft.manualEvidence.map((m) => m.filename)).toEqual(["验收截图.txt"]);

    const result = await signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
      revision: draft.document.rev,
      candidateSha: SHA_A,
      evidenceHash: draft.evidenceHash,
      decision: "pass",
    });
    expect(result.delivered).toBe(true);
  });

  it("still refuses when a manual attachment arrives after the draft", async () => {
    // 反过来这一条必须继续成立：草稿之后又多了附件，说明签署人没看过全部证据。
    const { world } = await readyWorld();
    const draft = await makeDraft(world, SHA_A);
    await insertManualArtifact(world, "后来补的截图.txt");

    const thrown = await error(
      signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
        revision: draft.document.rev,
        candidateSha: SHA_A,
        evidenceHash: draft.evidenceHash,
        decision: "pass",
      }),
    );
    expect(thrown.code).toBe("CONFLICT");
    expect(refusalOf(thrown)).toBe("evidence-changed");
    expect(((thrown.details as { changes?: string[] }).changes ?? []).join("；")).toContain("人工证据");
  });

  it("refuses a candidate that is no longer the feature's delivery", async () => {
    const { world } = await readyWorld();
    const draft = await makeDraft(world, SHA_A);
    // 之后又集成了一次，SHA_B 成为新的交付候选。
    const runId = await makeRun(world, world.orderId);
    await insertValidation(world, {
      runId,
      orderId: world.orderId,
      candidateSha: SHA_B,
      assertions: [{ id: "AC-001-01", outcome: "passed" }],
    });
    await putDelivery(world, SHA_B);

    const thrown = await error(
      signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
        revision: draft.document.rev,
        candidateSha: SHA_A,
        evidenceHash: draft.evidenceHash,
        decision: "pass",
      }),
    );
    expect(thrown.code).toBe("CONFLICT");
    expect(refusalOf(thrown)).toBe("candidate-not-current");
  });

  it("refuses to sign before any report exists", async () => {
    const world = await setup("alpha");
    const thrown = await error(
      signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
        revision: 1,
        candidateSha: SHA_A,
        evidenceHash: "0".repeat(64),
        decision: "pass",
      }),
    );
    expect(thrown.code).toBe("CONFLICT");
    expect(refusalOf(thrown)).toBe("report-missing");
  });

  it("refuses an author, who may write documents but not accept them", async () => {
    const { world, draft } = await readyWorld();
    const thrown = await error(
      signAcceptance(signDeps(world), bob, world.projectId, world.featureId, {
        revision: draft.document.rev,
        candidateSha: SHA_A,
        evidenceHash: draft.evidenceHash,
        decision: "pass",
      }),
    );
    expect(thrown.code).toBe("FORBIDDEN");
  });

  it("refuses a runner, which cannot carry an acceptance", async () => {
    const { world, draft } = await readyWorld();
    const thrown = await error(
      signAcceptance(signDeps(world), runner, world.projectId, world.featureId, {
        revision: draft.document.rev,
        candidateSha: SHA_A,
        evidenceHash: draft.evidenceHash,
        decision: "pass",
      }),
    );
    // 执行者连项目成员都不是，守卫给的是 NOT_FOUND：它没有被授予任何项目内身份。
    expect(thrown.code).toBe("NOT_FOUND");
  });

  it("refuses a stranger to the project", async () => {
    const { world, draft } = await readyWorld();
    const thrown = await error(
      signAcceptance(signDeps(world), erin, world.projectId, world.featureId, {
        revision: draft.document.rev,
        candidateSha: SHA_A,
        evidenceHash: draft.evidenceHash,
        decision: "pass",
      }),
    );
    // 非成员得到 NOT_FOUND：告诉他「这个项目存在但你没权限」本身就是一次泄漏。
    expect(thrown.code).toBe("NOT_FOUND");
  });
});

/* ================================================================== */
/* 决定与偏差                                                         */
/* ================================================================== */

describe("RP-V07 decisions", () => {
  async function worldWithGap(): Promise<{ world: World; draft: AcceptanceDraft }> {
    const world = await setup("alpha", {
      criteria: [
        { id: "AC-001-01", text: "导出为 Markdown" },
        { id: "AC-001-02", text: "深色主题截图", required: false },
      ],
    });
    const runId = await makeRun(world, world.orderId);
    await insertValidation(world, {
      runId,
      orderId: world.orderId,
      candidateSha: SHA_A,
      assertions: [
        { id: "AC-001-01", outcome: "passed" },
        // AC-001-02 没有断言：它是可选标准，因此「未验证」而不是「失败」。
      ],
    });
    await insertClosure(world, { runId, orderId: world.orderId, candidateSha: SHA_A });
    await putDelivery(world, SHA_A);
    return { world, draft: await makeDraft(world, SHA_A) };
  }

  it("refuses a plain pass while an optional criterion has no evidence", async () => {
    const { world, draft } = await worldWithGap();
    const thrown = await error(
      signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
        revision: draft.document.rev,
        candidateSha: SHA_A,
        evidenceHash: draft.evidenceHash,
        decision: "pass",
      }),
    );
    expect(thrown.code).toBe("VALIDATION_FAILED");
    expect(refusalOf(thrown)).toBe("criteria-not-clean");
  });

  it("accepts a conditional pass with a deviation on the optional criterion", async () => {
    const { world, draft } = await worldWithGap();
    const result = await signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
      revision: draft.document.rev,
      candidateSha: SHA_A,
      evidenceHash: draft.evidenceHash,
      decision: "conditional",
      deviations: [{ stableId: "AC-001-02", reason: "深色主题尚未提供截图，功能本身可用" }],
    });
    expect(result.delivered).toBe(true);
    expect(result.signature.allowsDeviation).toBe(true);
    expect(result.signature.deviations).toHaveLength(1);
    expect(result.signature.blockers.join("")).toContain("AC-001-02");
  });

  it("refuses a conditional pass with no deviations listed", async () => {
    const { world, draft } = await worldWithGap();
    const thrown = await error(
      signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
        revision: draft.document.rev,
        candidateSha: SHA_A,
        evidenceHash: draft.evidenceHash,
        decision: "conditional",
      }),
    );
    expect(thrown.code).toBe("VALIDATION_FAILED");
    expect(refusalOf(thrown)).toBe("deviation-required");
  });

  it("refuses a conditional pass while a required criterion has no evidence", async () => {
    // 这是质量门最不该漏的那种漏法：一条必选标准都没验证过，只要对任意一条
    // **可选**标准写个偏差，conditional 就成立，而 conditional 在 isDelivered
    // 里等同于通过。看起来是「有条件地放行」，实际是「根本没测」。
    const world = await setup("alpha", {
      criteria: [
        { id: "AC-001-01", text: "导出为 Markdown" },
        { id: "AC-001-02", text: "深色主题截图", required: false },
      ],
    });
    const runId = await makeRun(world, world.orderId);
    await insertValidation(world, {
      runId,
      orderId: world.orderId,
      candidateSha: SHA_A,
      // 必选标准 AC-001-01 一条断言都没有。
      assertions: [],
    });
    await insertClosure(world, { runId, orderId: world.orderId, candidateSha: SHA_A });
    await putDelivery(world, SHA_A);
    const draft = await makeDraft(world, SHA_A);

    const thrown = await error(
      signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
        revision: draft.document.rev,
        candidateSha: SHA_A,
        evidenceHash: draft.evidenceHash,
        decision: "conditional",
        deviations: [{ stableId: "AC-001-02", reason: "深色主题尚无截图" }],
      }),
    );
    expect(thrown.code).toBe("VALIDATION_FAILED");
    expect(refusalOf(thrown)).toBe("criteria-not-clean");
  });

  it("refuses a conditional pass that leaves an unverified criterion without a deviation", async () => {
    // 只覆盖一部分缺证据标准，其余被「至少有一条偏差」这条最低要求顺带放过。
    const world = await setup("alpha", {
      criteria: [
        { id: "AC-001-01", text: "导出为 Markdown" },
        { id: "AC-001-02", text: "深色主题截图", required: false },
        { id: "AC-001-03", text: "键盘快捷键", required: false },
      ],
    });
    const runId = await makeRun(world, world.orderId);
    await insertValidation(world, {
      runId,
      orderId: world.orderId,
      candidateSha: SHA_A,
      assertions: [{ id: "AC-001-01", outcome: "passed" }],
    });
    await insertClosure(world, { runId, orderId: world.orderId, candidateSha: SHA_A });
    await putDelivery(world, SHA_A);
    const draft = await makeDraft(world, SHA_A);

    const thrown = await error(
      signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
        revision: draft.document.rev,
        candidateSha: SHA_A,
        evidenceHash: draft.evidenceHash,
        decision: "conditional",
        // AC-001-03 也没证据，但没写偏差。
        deviations: [{ stableId: "AC-001-02", reason: "深色主题尚无截图" }],
      }),
    );
    expect(thrown.code).toBe("VALIDATION_FAILED");
    expect(refusalOf(thrown)).toBe("deviation-required");
  });

  it("refuses a deviation on a required criterion even under conditional", async () => {
    const world = await setup("alpha");
    const runId = await makeRun(world, world.orderId);
    await insertValidation(world, {
      runId,
      orderId: world.orderId,
      candidateSha: SHA_A,
      assertions: [{ id: "AC-001-01", outcome: "passed" }],
    });
    await insertClosure(world, { runId, orderId: world.orderId, candidateSha: SHA_A });
    await putDelivery(world, SHA_A);
    const draft = await makeDraft(world, SHA_A);

    const thrown = await error(
      signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
        revision: draft.document.rev,
        candidateSha: SHA_A,
        evidenceHash: draft.evidenceHash,
        decision: "conditional",
        deviations: [{ stableId: "AC-001-02", reason: "下个迭代补" }],
      }),
    );
    expect(thrown.code).toBe("VALIDATION_FAILED");
    expect(refusalOf(thrown)).toBe("deviation-not-allowed");
  });

  it("refuses to turn a failed criterion into a conditional pass", async () => {
    const world = await setup("alpha");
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
    await insertClosure(world, { runId, orderId: world.orderId, candidateSha: SHA_A });
    await putDelivery(world, SHA_A);
    const draft = await makeDraft(world, SHA_A);

    const thrown = await error(
      signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
        revision: draft.document.rev,
        candidateSha: SHA_A,
        evidenceHash: draft.evidenceHash,
        decision: "conditional",
        deviations: [{ stableId: "AC-001-02", reason: "先上线" }],
      }),
    );
    expect(thrown.code).toBe("VALIDATION_FAILED");
    expect(refusalOf(thrown)).toBe("criteria-not-clean");
  });

  it("records a rejection with its reason and marks the feature undelivered", async () => {
    const { world, draft } = await worldWithGap();
    const result = await signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
      revision: draft.document.rev,
      candidateSha: SHA_A,
      evidenceHash: draft.evidenceHash,
      decision: "reject",
      note: "深色主题缺失，且导出格式与需求不符",
    });
    expect(result.delivered).toBe(false);
    expect(result.signature.decision).toBe("reject");
    expect(result.signature.note).toContain("深色主题缺失");
  });

  it("refuses a rejection with no reason", async () => {
    const { world, draft } = await worldWithGap();
    const thrown = await error(
      signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
        revision: draft.document.rev,
        candidateSha: SHA_A,
        evidenceHash: draft.evidenceHash,
        decision: "reject",
      }),
    );
    expect(thrown.code).toBe("VALIDATION_FAILED");
    expect(refusalOf(thrown)).toBe("reject-needs-reason");
  });

  it("names the same deviation twice only once", async () => {
    const { world, draft } = await worldWithGap();
    const thrown = await error(
      signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
        revision: draft.document.rev,
        candidateSha: SHA_A,
        evidenceHash: draft.evidenceHash,
        decision: "conditional",
        deviations: [
          { stableId: "AC-001-02", reason: "截图缺" },
          { stableId: "ac_001_02", reason: "同一个标准换个写法" },
        ],
      }),
    );
    expect(thrown.code).toBe("VALIDATION_FAILED");
    expect(thrown.message).toContain("两次");
  });
});

/* ================================================================== */
/* 重复、撤销与验收门                                                 */
/* ================================================================== */

describe("RP-V07 repeat and revoke", () => {
  it("answers a replay with the same row instead of writing a second one", async () => {
    const { world, draft } = await readyWorld();
    const input = {
      revision: draft.document.rev,
      candidateSha: SHA_A,
      evidenceHash: draft.evidenceHash,
      decision: "pass" as const,
      commandKey: "sign-once",
    };
    const first = await signAcceptance(signDeps(world), alice, world.projectId, world.featureId, input);
    const second = await signAcceptance(signDeps(world), alice, world.projectId, world.featureId, input);

    expect(second.replayed).toBe(true);
    expect(second.signature.signatureId).toBe(first.signature.signatureId);
    const count = await world.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM acceptance_signatures WHERE project_id = $1`,
      [world.projectId],
    );
    expect(rowOf(count.rows).n).toBe("1");
  });

  it("refuses a second, different signature for the same candidate", async () => {
    const { world, draft } = await readyWorld();
    await signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
      revision: draft.document.rev,
      candidateSha: SHA_A,
      evidenceHash: draft.evidenceHash,
      decision: "pass",
    });
    const thrown = await error(
      signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
        revision: draft.document.rev,
        candidateSha: SHA_A,
        evidenceHash: draft.evidenceHash,
        decision: "reject",
        note: "改主意了",
      }),
    );
    expect(thrown.code).toBe("CONFLICT");
    expect(refusalOf(thrown)).toBe("already-signed");
  });

  it("keeps the original row when a signature is revoked", async () => {
    const { world, draft } = await readyWorld();
    const signed = await signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
      revision: draft.document.rev,
      candidateSha: SHA_A,
      evidenceHash: draft.evidenceHash,
      decision: "pass",
    });

    const revoked = await revokeAcceptanceSignature(
      signDeps(world),
      alice,
      world.projectId,
      signed.signature.signatureId,
      { reason: "发现导出格式与需求不符" },
    );
    expect(revoked.revoked).toBe(true);
    expect(revoked.revokeReason).toContain("导出格式");

    const raw = await world.pool.query<{ decision: string }>(
      `SELECT decision FROM acceptance_signatures WHERE id = $1::uuid`,
      [signed.signature.signatureId],
    );
    expect(rowOf(raw.rows).decision).toBe("pass");
  });

  it("lets a fresh signature through once the previous one was revoked", async () => {
    const { world } = await readyWorld();
    const draft = await makeDraft(world, SHA_A);
    const first = await signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
      revision: draft.document.rev,
      candidateSha: SHA_A,
      evidenceHash: draft.evidenceHash,
      decision: "pass",
    });
    await revokeAcceptanceSignature(signDeps(world), alice, world.projectId, first.signature.signatureId, {
      reason: "证据要重跑",
    });
    const second = await signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
      revision: draft.document.rev,
      candidateSha: SHA_A,
      evidenceHash: draft.evidenceHash,
      decision: "pass",
    });
    expect(second.replayed).toBe(false);
    expect(second.signature.revoked).toBe(false);
    expect(second.signature.signatureId).not.toBe(first.signature.signatureId);
  });

  it("refuses a revocation with no reason", async () => {
    const { world, draft } = await readyWorld();
    const signed = await signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
      revision: draft.document.rev,
      candidateSha: SHA_A,
      evidenceHash: draft.evidenceHash,
      decision: "pass",
    });
    const thrown = await error(
      revokeAcceptanceSignature(signDeps(world), alice, world.projectId, signed.signature.signatureId, {
        reason: "  ",
      }),
    );
    expect(thrown.code).toBe("VALIDATION_FAILED");
  });

  it("refuses an author trying to revoke", async () => {
    const { world, draft } = await readyWorld();
    const signed = await signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
      revision: draft.document.rev,
      candidateSha: SHA_A,
      evidenceHash: draft.evidenceHash,
      decision: "pass",
    });
    const thrown = await error(
      revokeAcceptanceSignature(signDeps(world), bob, world.projectId, signed.signature.signatureId, {
        reason: "我觉得不行",
      }),
    );
    expect(thrown.code).toBe("FORBIDDEN");
  });

  it("lists the history and the live signature separately", async () => {
    const { world, draft } = await readyWorld();
    const first = await signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
      revision: draft.document.rev,
      candidateSha: SHA_A,
      evidenceHash: draft.evidenceHash,
      decision: "pass",
    });
    await revokeAcceptanceSignature(signDeps(world), alice, world.projectId, first.signature.signatureId, {
      reason: "重跑",
    });
    await signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
      revision: draft.document.rev,
      candidateSha: SHA_A,
      evidenceHash: draft.evidenceHash,
      decision: "pass",
    });

    const page = await listAcceptanceSignatures(signDeps(world), bob, world.projectId, world.featureId);
    expect(page.signatures).toHaveLength(2);
    expect(page.signatures.filter((item) => item.revoked)).toHaveLength(1);
    expect(page.live).not.toBeNull();
    expect(page.live?.revoked).toBe(false);
  });

  it("reads one signature back by id", async () => {
    const { world, draft } = await readyWorld();
    const signed = await signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
      revision: draft.document.rev,
      candidateSha: SHA_A,
      evidenceHash: draft.evidenceHash,
      decision: "pass",
    });
    const reread = await readAcceptanceSignature(
      signDeps(world),
      dave,
      world.projectId,
      signed.signature.signatureId,
    );
    expect(reread.signatureId).toBe(signed.signature.signatureId);
    expect(reread.candidateSha).toBe(SHA_A);
    expect(describeSignature(reread)).toContain("通过");
  });
});

describe("RP-V07 acceptance gate lookup", () => {
  it("answers the gate with the signature it wrote", async () => {
    const { world, draft } = await readyWorld();
    await signAcceptance(signDeps(world), carol, world.projectId, world.featureId, {
      revision: draft.document.rev,
      candidateSha: SHA_A,
      evidenceHash: draft.evidenceHash,
      decision: "pass",
    });
    const lookup = createSignatureLookup({ pool: world.pool });
    const fact = await lookup.findSignature({
      projectId: world.projectId,
      workOrderId: world.orderId,
      candidateSha: SHA_A,
    });
    expect(fact).not.toBeNull();
    expect(fact).toMatchObject({ candidateSha: SHA_A, revoked: false, signedBy: carol.id });
  });

  it("never lends a SHA_A signature to a SHA_B question", async () => {
    const { world, draft } = await readyWorld();
    await signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
      revision: draft.document.rev,
      candidateSha: SHA_A,
      evidenceHash: draft.evidenceHash,
      decision: "pass",
    });
    const lookup = createSignatureLookup({ pool: world.pool });
    const fact = await lookup.findSignature({
      projectId: world.projectId,
      workOrderId: world.orderId,
      candidateSha: SHA_B,
    });
    expect(fact).toBeNull();
  });

  it("answers null when there is no candidate to match", async () => {
    const { world, draft } = await readyWorld();
    await signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
      revision: draft.document.rev,
      candidateSha: SHA_A,
      evidenceHash: draft.evidenceHash,
      decision: "pass",
    });
    const lookup = createSignatureLookup({ pool: world.pool });
    const fact = await lookup.findSignature({
      projectId: world.projectId,
      workOrderId: world.orderId,
      candidateSha: null,
    });
    expect(fact).toBeNull();
  });

  it("reports a revoked signature as revoked rather than hiding it", async () => {
    const { world, draft } = await readyWorld();
    const signed = await signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
      revision: draft.document.rev,
      candidateSha: SHA_A,
      evidenceHash: draft.evidenceHash,
      decision: "pass",
    });
    await revokeAcceptanceSignature(signDeps(world), alice, world.projectId, signed.signature.signatureId, {
      reason: "证据作废",
    });
    const lookup = createSignatureLookup({ pool: world.pool });
    const fact = await lookup.findSignature({
      projectId: world.projectId,
      workOrderId: world.orderId,
      candidateSha: SHA_A,
    });
    // 行还在，但门必须看得见「已撤销」——把它藏起来会让门以为从来没签过。
    expect(fact).toMatchObject({ signatureId: signed.signature.signatureId, revoked: true });
  });
});

describe("RP-V07 work order binding", () => {
  it("attaches the signature to the feature's only acceptance order", async () => {
    const world = await setup("alpha", { acceptanceOrders: 1 });
    const runId = await makeRun(world, world.orderId);
    await insertValidation(world, {
      runId,
      orderId: world.orderId,
      candidateSha: SHA_A,
      assertions: [
        { id: "AC-001-01", outcome: "passed" },
        { id: "AC-001-02", outcome: "passed" },
      ],
    });
    await insertClosure(world, { runId, orderId: world.orderId, candidateSha: SHA_A });
    await putDelivery(world, SHA_A);
    const draft = await makeDraft(world, SHA_A);

    const signed = await signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
      revision: draft.document.rev,
      candidateSha: SHA_A,
      evidenceHash: draft.evidenceHash,
      decision: "pass",
    });
    const order = await world.pool.query<{ id: string }>(
      `SELECT id FROM work_orders WHERE project_id = $1 AND type = 'acceptance'`,
      [world.projectId],
    );
    expect(signed.signature.workOrderId).toBe(rowOf(order.rows).id);
  });

  it("leaves the order out when the feature has more than one acceptance order", async () => {
    // 两张验收单时分不清这一签属于哪一张，随手取最新那张会让门的结论张冠李戴。
    const world = await setup("alpha", { acceptanceOrders: 2 });
    const runId = await makeRun(world, world.orderId);
    await insertValidation(world, {
      runId,
      orderId: world.orderId,
      candidateSha: SHA_A,
      assertions: [
        { id: "AC-001-01", outcome: "passed" },
        { id: "AC-001-02", outcome: "passed" },
      ],
    });
    await insertClosure(world, { runId, orderId: world.orderId, candidateSha: SHA_A });
    await putDelivery(world, SHA_A);
    const draft = await makeDraft(world, SHA_A);

    const signed = await signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
      revision: draft.document.rev,
      candidateSha: SHA_A,
      evidenceHash: draft.evidenceHash,
      decision: "pass",
    });
    expect(signed.signature.workOrderId).toBeNull();
  });
});

/* ================================================================== */
/* 库层：只追加                                                       */
/* ================================================================== */

describe("RP-V07 schema", () => {
  it("refuses to update a signature row", async () => {
    const { world, draft } = await readyWorld();
    const signed = await signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
      revision: draft.document.rev,
      candidateSha: SHA_A,
      evidenceHash: draft.evidenceHash,
      decision: "pass",
    });
    await expect(
      world.pool.query(`UPDATE acceptance_signatures SET decision = 'reject' WHERE id = $1::uuid`, [
        signed.signature.signatureId,
      ]),
    ).rejects.toThrow(/append-only/);
  });

  it("refuses to delete a signature row", async () => {
    const { world, draft } = await readyWorld();
    const signed = await signAcceptance(signDeps(world), alice, world.projectId, world.featureId, {
      revision: draft.document.rev,
      candidateSha: SHA_A,
      evidenceHash: draft.evidenceHash,
      decision: "pass",
    });
    await expect(
      world.pool.query(`DELETE FROM acceptance_signatures WHERE id = $1::uuid`, [
        signed.signature.signatureId,
      ]),
    ).rejects.toThrow(/append-only/);
  });

  it("refuses a pass that carries a failure count", async () => {
    const { world, draft } = await readyWorld();
    await expect(
      world.pool.query(
        `INSERT INTO acceptance_signatures (
           id, project_id, feature_id, document_id, report_revision, report_sha256, candidate_sha,
           evidence_hash, decision, allows_deviation, criteria_total, criteria_verified,
           criteria_failed, criteria_unverified, required_total, required_unverified,
           signed_by, content_hash
         ) VALUES (
           gen_random_uuid(), $1, $2::uuid, $3::uuid, $4, $5, $6, $5, 'pass', false, 2, 1, 1, 0, 2, 1,
           $7, $5
         )`,
        [
          world.projectId,
          world.featureId,
          draft.document.documentId,
          draft.document.rev,
          draft.document.sha256,
          SHA_A,
          alice.id,
        ],
      ),
    ).rejects.toThrow(/acceptance_signatures_pass_clean/);
  });

  it("refuses a conditional signature without a single deviation", async () => {
    const { world, draft } = await readyWorld();
    await expect(
      world.pool.query(
        `INSERT INTO acceptance_signatures (
           id, project_id, feature_id, document_id, report_revision, report_sha256, candidate_sha,
           evidence_hash, decision, allows_deviation, criteria_total, criteria_verified,
           criteria_failed, criteria_unverified, required_total, required_unverified,
           signed_by, content_hash
         ) VALUES (
           gen_random_uuid(), $1, $2::uuid, $3::uuid, $4, $5, $6, $5, 'conditional', true, 2, 1, 0, 1, 2, 0,
           $7, $5
         )`,
        [
          world.projectId,
          world.featureId,
          draft.document.documentId,
          draft.document.rev,
          draft.document.sha256,
          SHA_A,
          alice.id,
        ],
      ),
    ).rejects.toThrow(/acceptance_signatures_conditional_needs_deviation/);
  });
});
