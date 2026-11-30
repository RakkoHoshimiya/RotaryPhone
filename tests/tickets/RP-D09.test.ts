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
import { createDocument } from "@rotaryphone/api/documents/revision";
import { reviewRevision } from "@rotaryphone/api/documents/review";
import { comparePlannedPaths } from "@rotaryphone/api/documents/implementation-card";
import {
  DEFAULT_CANDIDATE_LIMIT,
  EVIDENCE_VIEW_PERMISSION,
  IMPLEMENTATION_EVIDENCE_SCHEMA,
  MAX_CANDIDATE_LIMIT,
  SOURCE_LINKS,
  describeImplementationEvidence,
  getFeatureImplementationEvidence,
  type FeatureImplementationEvidence,
  type ImplementationEvidenceDeps,
} from "@rotaryphone/api/features/implementation-evidence";

/**
 * 已核验的实现入口：这个功能实际是在哪、怎么实现的。
 *
 * 这组测试盯的是四件很容易做错的事：
 *
 *  1. **没有已审说明就是 null**——不是空数组、不是空对象。页面上「这个人还没
 *     写说明」与「说明写得很短」必须长得不一样。
 *  2. **候选换版之后，旧证据只能历史读**——点名看旧提交可以，但它必须被标成
 *     历史，而且「当前交付」那一栏不能跟着变。
 *  3. **异项目等同不存在**——说「无权访问」等于承认这个 id 是真的。
 *  4. **实际路径来自受信 Git，自报路径不覆盖它**——偏差是给人看的材料，不是
 *     判决；本模块不重新判一遍。
 *
 * 造数据全部走 SQL：这条链上的上游模块（run / 结单 / 审核）各自有大套测试，
 * 这里要证的是「读到的东西对不对」，不是「写的路径对不对」。
 */
const MIGRATIONS_DIR = fileURLToPath(new URL("../../infra/migrations/", import.meta.url));

/**
 * Every migration, read off disk.
 *
 * A hand-written list is a list of migrations that existed when the test was
 * drafted; 073–076 arrived later and a stale list fails as "relation does not
 * exist" inside an unrelated assertion. `migrate` orders by `-- depends-on:`.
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
      `RP-D09 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool }> {
  const schema = `rp_d09_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max });
  await migrate(pool, await readMigrationFiles());
  return { pool };
}

const alice: Principal = { kind: "human", id: "alice@example.test" };
const bob: Principal = { kind: "human", id: "bob@example.test" };
const dave: Principal = { kind: "human", id: "dave@example.test" };

/** Two commits. `A` is the first implementation, `B` the second after rework. */
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_BASE = "c".repeat(40);

/** The row a seeding INSERT is expected to have returned. */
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
  docs: { planId: string };
}

async function setup(label = "alpha"): Promise<World> {
  const { pool } = await freshSchema();
  const project = await createProject(
    alice,
    { slug: label, name: "Alpha", timeZone: "Asia/Shanghai" },
    { pool },
  );
  await pool.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1,$2,'author',$3), ($1,$4,'viewer',$3)",
    [project.id, bob.id, alice.id, dave.id],
  );
  const feature = await createFeature({ pool }, alice, project.id, {
    title: "功能 A",
    ownerId: alice.id,
    summary: "",
  });

  for (const [scopeKind, suffix] of [
    ["requirement", "req"],
    ["plan", "plan"],
  ] as const) {
    const doc = await createDocument({ pool }, bob, project.id, {
      scope: "feature",
      kind: scopeKind,
      featureId: feature.id,
      title: `${scopeKind} 文档`,
      body: `# ${scopeKind}\n\n内容。\n`,
      commandKey: key(`doc-${suffix}`),
    });
    await reviewRevision({ pool }, bob, project.id, doc.id, 1, {
      action: "submit",
      expectedVersion: 1,
      commandKey: key(`submit-${suffix}`),
    });
    await reviewRevision({ pool }, alice, project.id, doc.id, 1, {
      action: "approve",
      expectedVersion: 1,
      commandKey: key(`approve-${suffix}`),
    });
  }
  const plan = await pool.query<{ id: string }>(
    "SELECT id FROM documents WHERE project_id = $1 AND feature_id = $2::uuid AND kind = 'plan'",
    [project.id, feature.id],
  );

  const order = await pool.query<{ id: string }>(
    `INSERT INTO work_orders (id, project_id, number, work_order_key, type, title, goal, scope, mode, feature_id, created_by)
     VALUES (gen_random_uuid(), $1, 1, 'WO-001', 'development', '开发单', '目标', '范围', 'agent', $2::uuid, $3)
     RETURNING id`,
    [project.id, feature.id, alice.id],
  );

  return {
    pool,
    projectId: project.id,
    featureId: feature.id,
    orderId: rowOf(order.rows).id,
    docs: { planId: rowOf(plan.rows).id },
  };
}

/** Give the approved plan revision an implementation card, without going through the writer. */
async function putCard(
  world: World,
  card: Record<string, unknown> | null,
): Promise<void> {
  // 修订是只追加的：卡跟着新修订走。测试里只改写那一行的 structured，
  // 因为「卡长什么样」是这组用例的自变量，不是它们要证的东西。
  const structured = card === null ? {} : { implementationCard: card };
  await world.pool.query(
    `WITH next AS (SELECT COALESCE(MAX(rev), 0) + 1 AS rev FROM document_revisions
                    WHERE project_id = $1 AND document_id = $2::uuid)
     INSERT INTO document_revisions
       (document_id, project_id, rev, sha256, body, structured, byte_size, review_status, author)
     SELECT $2::uuid, $1, next.rev, repeat('a', 64), 'body', $3::jsonb, 4, 'approved', $4 FROM next`,
    [world.projectId, world.docs.planId, JSON.stringify(structured), alice.id],
  );
  await world.pool.query(
    `UPDATE documents SET current_rev = (SELECT MAX(rev) FROM document_revisions
                                          WHERE project_id = $1 AND document_id = $2::uuid),
                          approved_rev = (SELECT MAX(rev) FROM document_revisions
                                          WHERE project_id = $1 AND document_id = $2::uuid),
                          status = 'approved'
      WHERE project_id = $1 AND id = $2::uuid`,
    [world.projectId, world.docs.planId],
  );
}

/** A cloneable run row: enough to satisfy the foreign keys `closure_reports` checks. */
async function makeRun(world: World, orderId: string): Promise<string> {
  const repository = await world.pool.query<{ id: string }>(
    `INSERT INTO repositories (id, project_id, name, source_ref, allowed_refs, created_by)
     VALUES (gen_random_uuid(), $1, $3, $4, ARRAY['main'], $2)
     RETURNING id`,
    [world.projectId, alice.id, key("repo"), `https://example.test/${key("r")}.git`],
  );
  const repositoryId = rowOf(repository.rows).id;
  const feature = await world.pool.query<{ id: string }>(
    "SELECT id FROM features WHERE project_id = $1 AND id = $2::uuid",
    [world.projectId, world.featureId],
  );
  const pkg = await world.pool.query<{ id: string }>(
    `INSERT INTO task_packages (id, project_id, feature_id, kind, state, revision, created_by)
     VALUES (gen_random_uuid(), $1, $2::uuid, 'delivery', 'published', 1, $3) RETURNING id`,
    [world.projectId, rowOf(feature.rows).id, alice.id],
  );
  const packageId = rowOf(pkg.rows).id;
  const publication = await world.pool.query<{ revision: number }>(
    `INSERT INTO package_publications
       (id, project_id, package_id, feature_id, kind, revision, sha256, snapshot, policy_version, published_by)
     VALUES (gen_random_uuid(), $1, $2::uuid, $3::uuid, 'delivery', 1, repeat('d', 64), '{}'::jsonb, 1, $4)
     RETURNING revision`,
    [world.projectId, packageId, rowOf(feature.rows).id, alice.id],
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
  noCodeReason?: string | null;
  summary?: Record<string, unknown> | null;
  observedPaths?: string[];
  claimedPaths?: string[];
  state?: "review" | "diagnostic" | "failed";
  /** When set, a matching `delivery_reviews` row is written too. */
  review?: {
    decision: "pass" | "return" | "block";
    reviewer?: string;
    decidedAt?: Date;
    /** 审核发生在工单的第几版。一个版本只能审一次（`delivery_reviews_one_per_version`）。 */
    orderVersion?: number;
  };
  attempt?: number;
  recordedAt?: Date;
}

async function insertClosure(world: World, options: ClosureOptions): Promise<string> {
  const id = randomUUID();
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
       $1, $2, $3::uuid, $4::uuid, $5, '7', 'worker-1', 'completed',
       '做完了', $6, $7, $8, '[]'::jsonb, '{}'::jsonb,
       $9::jsonb, $10::jsonb, $11::jsonb, '{}'::jsonb,
       '[]'::jsonb, '[]'::jsonb, $12, 'running', 'review',
       $13, 'worker-1', $14
     )`,
    [
      id,
      world.projectId,
      options.runId,
      options.orderId,
      options.attempt ?? 1,
      options.noCodeReason ?? (sameSha ? "本单只产出文档" : null),
      base,
      candidate,
      options.summary === null ? null : JSON.stringify(options.summary ?? {}),
      JSON.stringify(options.claimedPaths ?? []),
      JSON.stringify(options.observedPaths ?? []),
      options.state ?? "review",
      "f".repeat(64),
      options.recordedAt ?? new Date("2026-11-30T02:00:00.000Z"),
    ],
  );
  if (options.review !== undefined) {
    await world.pool.query(
      `INSERT INTO delivery_reviews (
         id, project_id, work_order_id, work_order_type, decision, from_state, to_state,
         order_version, resulting_version, closure_id, closure_attempt, evidence_hash,
         candidate_sha, base_sha, blockers, findings, reason, reviewer, decided_at
       ) VALUES (
         gen_random_uuid(), $1, $2::uuid, 'development', $3, 'review', $4, $13, $13 + 1, $5::uuid, $6,
         $7, $8, $9, '[]'::jsonb, '[]'::jsonb, $10, $11, $12
       )`,
      [
        world.projectId,
        options.orderId,
        options.review.decision,
        options.review.decision === "pass" ? "done" : options.review.decision === "return" ? "ready" : "blocked",
        id,
        options.attempt ?? 1,
        "f".repeat(64),
        candidate,
        base,
        options.review.decision === "pass" ? null : "需要重做",
        options.review.reviewer ?? alice.id,
        options.review.decidedAt ?? new Date("2026-11-30T03:00:00.000Z"),
        options.review.orderVersion ?? 1,
      ],
    );
  }
  return id;
}

function deps(world: World): ImplementationEvidenceDeps {
  return { pool: world.pool };
}

/** The summary block RP-R08 reads out of `out/result.json`. */
function summaryOf(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    libraries: [{ name: "pg", purpose: "数据库访问" }],
    steps: ["建表", "接路由"],
    entryPaths: ["apps/api/src/x.ts"],
    deviations: [],
    ...overrides,
  };
}

afterAll(async () => {
  // The pools are per-world; closing the admin pool above is enough for the process
  // to exit, and each test world is dropped with its schema.
});

/* ================================================================== */
/* 词汇表                                                              */
/* ================================================================== */

describe("RP-D09 vocabulary", () => {
  it("pins the four link kinds a source can have", () => {
    expect(SOURCE_LINKS).toEqual(["current", "historical", "pending-link", "unverified"]);
  });

  it("reads with feature.read and nothing stronger", () => {
    expect(EVIDENCE_VIEW_PERMISSION).toBe("feature.read");
  });

  it("stamps the reading so a client can tell an old shape from a new one", () => {
    expect(IMPLEMENTATION_EVIDENCE_SCHEMA).toBe(1);
  });

  it("caps the candidate list rather than returning everything", () => {
    expect(DEFAULT_CANDIDATE_LIMIT).toBeLessThan(MAX_CANDIDATE_LIMIT);
  });

  it("says 没有实现说明 rather than returning nothing to say", () => {
    const empty: FeatureImplementationEvidence = {
      schema: 1,
      feature: { id: "f", key: "FEAT-001", title: "F" },
      deliverySha: null,
      requestedCandidate: null,
      targetSha: null,
      verified: false,
      historical: false,
      sources: [],
      candidates: [],
      plan: null,
      eventWatermark: "0",
    };
    expect(describeImplementationEvidence(empty)).toContain("尚未交付");
  });
});

/* ================================================================== */
/* 未核验                                                              */
/* ================================================================== */

describe("RP-D09 unverified reads", () => {
  it("returns null evidence when the only closure was never reviewed", async () => {
    const world = await setup("noreview");
    const runId = await makeRun(world, world.orderId);
    await insertClosure(world, { runId, orderId: world.orderId, summary: summaryOf() });

    const reading = await getFeatureImplementationEvidence(deps(world), alice, world.projectId, world.featureId);

    expect(reading.targetSha).toBeNull();
    expect(reading.verified).toBe(false);
    expect(reading.sources).toHaveLength(1);
    expect(reading.sources[0]!.link).toBe("unverified");
    expect(reading.sources[0]!.evidence).toBeNull();
  });

  it("returns null evidence when the closure was reviewed but carried no summary", async () => {
    const world = await setup("nosummary");
    const runId = await makeRun(world, world.orderId);
    await insertClosure(world, {
      runId,
      orderId: world.orderId,
      summary: null,
      review: { decision: "pass" },
    });

    const reading = await getFeatureImplementationEvidence(deps(world), alice, world.projectId, world.featureId);

    // 审核过了，但这个人没写实现说明。宁可说「未核验」，也不要把一份空的
    // 说明当成「这个人写了一份很短的说明」。
    expect(reading.sources[0]!.link).toBe("unverified");
    expect(reading.sources[0]!.evidence).toBeNull();
    // 交付 SHA 仍然记着：审核确实通过了，只是没有可读的实现说明。
    expect(reading.deliverySha).toBe(SHA_A);
  });

  it("keeps a feature whose orders never finished readable", async () => {
    const world = await setup("empty");
    const reading = await getFeatureImplementationEvidence(deps(world), alice, world.projectId, world.featureId);
    // 工单在，但一次都没结单：每条来源都是未核验，而不是「没有来源」。
    expect(reading.sources).toHaveLength(1);
    expect(reading.sources[0]!.link).toBe("unverified");
    expect(reading.deliverySha).toBeNull();
    expect(reading.plan).not.toBeNull();
  });

  it("counts a reviewed closure with an empty summary object as unverified", async () => {
    const world = await setup("emptysummary");
    const runId = await makeRun(world, world.orderId);
    // `{}` 是「有这一段但一个字没写」，与 null 一样不算已审说明。
    await insertClosure(world, {
      runId,
      orderId: world.orderId,
      summary: {},
      review: { decision: "pass" },
    });
    const reading = await getFeatureImplementationEvidence(deps(world), alice, world.projectId, world.featureId);
    expect(reading.sources[0]!.evidence).toBeNull();
  });
});

/* ================================================================== */
/* 已核验                                                              */
/* ================================================================== */

describe("RP-D09 verified reads", () => {
  it("returns the reviewed summary, the reviewer and the commit it was reviewed at", async () => {
    const world = await setup("verified");
    const runId = await makeRun(world, world.orderId);
    await insertClosure(world, {
      runId,
      orderId: world.orderId,
      summary: summaryOf(),
      observedPaths: ["apps/api/src/x.ts"],
      review: { decision: "pass" },
    });

    const reading = await getFeatureImplementationEvidence(deps(world), alice, world.projectId, world.featureId);

    expect(reading.verified).toBe(true);
    expect(reading.historical).toBe(false);
    expect(reading.targetSha).toBe(SHA_A);
    expect(reading.deliverySha).toBe(SHA_A);
    const source = reading.sources[0]!;
    expect(source.link).toBe("current");
    expect(source.evidence).not.toBeNull();
    expect(source.evidence!.candidateSha).toBe(SHA_A);
    expect(source.evidence!.reviewer).toBe(alice.id);
    expect(source.evidence!.decision).toBe("pass");
    expect(source.evidence!.implementationSummary).toMatchObject({ steps: ["建表", "接路由"] });
    expect(source.evidence!.observedPaths).toEqual(["apps/api/src/x.ts"]);
  });

  it("prefers the newest reviewed closure when an order was implemented twice", async () => {
    const world = await setup("twice");
    const first = await makeRun(world, world.orderId);
    await insertClosure(world, {
      runId: first,
      orderId: world.orderId,
      candidateSha: SHA_A,
      summary: summaryOf({ steps: ["第一版"] }),
      review: { decision: "return", decidedAt: new Date("2026-11-30T03:00:00.000Z"), orderVersion: 1 },
      recordedAt: new Date("2026-11-30T02:00:00.000Z"),
    });
    const second = await makeRun(world, world.orderId);
    await insertClosure(world, {
      runId: second,
      orderId: world.orderId,
      candidateSha: SHA_B,
      attempt: 1,
      summary: summaryOf({ steps: ["第二版"] }),
      review: { decision: "pass", decidedAt: new Date("2026-11-30T05:00:00.000Z"), orderVersion: 2 },
      recordedAt: new Date("2026-11-30T04:00:00.000Z"),
    });

    const reading = await getFeatureImplementationEvidence(deps(world), alice, world.projectId, world.featureId);

    // 功能页要的是结论，不是历史：一张工单只给一条说明。
    expect(reading.sources).toHaveLength(1);
    expect(reading.sources[0]!.candidateSha).toBe(SHA_B);
    expect(reading.deliverySha).toBe(SHA_B);
  });

  it("carries the approved plan revision that the run was dispatched under", async () => {
    const world = await setup("revision");
    const runId = await makeRun(world, world.orderId);
    await world.pool.query("UPDATE runs SET publication_revision = 1 WHERE id = $1::uuid", [runId]);
    await insertClosure(world, {
      runId,
      orderId: world.orderId,
      summary: summaryOf(),
      review: { decision: "pass" },
    });
    const reading = await getFeatureImplementationEvidence(deps(world), alice, world.projectId, world.featureId);
    expect(reading.sources[0]!.evidence!.packageRevision).toBe(1);
  });

  it("keeps the no-code reason for a design order that touched nothing", async () => {
    const world = await setup("nocode");
    const runId = await makeRun(world, world.orderId);
    await insertClosure(world, {
      runId,
      orderId: world.orderId,
      baseSha: SHA_A,
      candidateSha: SHA_A,
      noCodeReason: "本单只产出设计文档",
      summary: summaryOf({ steps: ["画图"] }),
      review: { decision: "pass" },
    });
    const reading = await getFeatureImplementationEvidence(deps(world), alice, world.projectId, world.featureId);
    const entry = reading.sources[0]!.evidence!;
    expect(entry.baseSha).toBe(SHA_A);
    expect(entry.candidateSha).toBe(SHA_A);
    expect(entry.noCodeReason).toBe("本单只产出设计文档");
  });

  it("counts a closure whose review happened as verified even when the order moved on", async () => {
    const world = await setup("moved");
    const runId = await makeRun(world, world.orderId);
    await insertClosure(world, {
      runId,
      orderId: world.orderId,
      summary: summaryOf(),
      state: "review",
      review: { decision: "return" },
    });
    await world.pool.query("UPDATE work_orders SET state = 'ready' WHERE id = $1::uuid", [world.orderId]);

    const reading = await getFeatureImplementationEvidence(deps(world), alice, world.projectId, world.featureId);

    // 审核结论早就下过了；工单现在在哪不影响「这份说明被审过」这件事。
    expect(reading.sources[0]!.orderState).toBe("ready");
    expect(reading.sources[0]!.evidence!.decision).toBe("return");
  });
});

/* ================================================================== */
/* 历史与组合                                                          */
/* ================================================================== */

describe("RP-D09 history and composition", () => {
  it("reads a named older candidate as historical instead of moving the delivery line", async () => {
    const world = await setup("history");
    const first = await makeRun(world, world.orderId);
    await insertClosure(world, {
      runId: first,
      orderId: world.orderId,
      candidateSha: SHA_A,
      summary: summaryOf({ steps: ["第一版"] }),
      review: { decision: "return", decidedAt: new Date("2026-11-30T03:00:00.000Z"), orderVersion: 1 },
      recordedAt: new Date("2026-11-30T02:00:00.000Z"),
    });
    const second = await makeRun(world, world.orderId);
    await insertClosure(world, {
      runId: second,
      orderId: world.orderId,
      candidateSha: SHA_B,
      summary: summaryOf({ steps: ["第二版"] }),
      review: { decision: "pass", decidedAt: new Date("2026-11-30T05:00:00.000Z"), orderVersion: 2 },
      recordedAt: new Date("2026-11-30T04:00:00.000Z"),
    });

    const reading = await getFeatureImplementationEvidence(deps(world), alice, world.projectId, world.featureId, {
      candidate: SHA_A,
    });

    expect(reading.requestedCandidate).toBe(SHA_A);
    expect(reading.targetSha).toBe(SHA_A);
    expect(reading.historical).toBe(true);
    // 交付 SHA 仍然是新的那个：读历史不等于把交付改回去。
    expect(reading.deliverySha).toBe(SHA_B);
    // 这一条说明现在只能历史读——它自己说的是第一版。
    expect(reading.sources[0]!.link).toBe("historical");
    expect(reading.sources[0]!.candidateSha).toBe(SHA_A);
  });

  it("marks a source that has its own reviewed summary at another commit as pending-link", async () => {
    const world = await setup("pending");
    const first = await makeRun(world, world.orderId);
    await insertClosure(world, {
      runId: first,
      orderId: world.orderId,
      candidateSha: SHA_A,
      summary: summaryOf({ steps: ["第一版"] }),
      review: { decision: "pass", decidedAt: new Date("2026-11-30T03:00:00.000Z") },
      recordedAt: new Date("2026-11-30T02:00:00.000Z"),
    });

    // 另一张单在别处实现了同一个功能，还没并进交付。
    const second = await world.pool.query<{ id: string }>(
      `INSERT INTO work_orders (id, project_id, number, work_order_key, type, title, goal, scope, mode, feature_id, created_by)
       VALUES (gen_random_uuid(), $1, 2, 'WO-002', 'development', '第二张', '目标', '范围', 'agent', $2::uuid, $3)
       RETURNING id`,
      [world.projectId, world.featureId, alice.id],
    );
    const secondOrder = rowOf(second.rows).id;
    const otherRun = await makeRun(world, secondOrder);
    await insertClosure(world, {
      runId: otherRun,
      orderId: secondOrder,
      candidateSha: SHA_B,
      summary: summaryOf({ steps: ["组合里的另一段"] }),
      observedPaths: ["apps/api/src/y.ts"],
      review: { decision: "pass", decidedAt: new Date("2026-11-30T06:00:00.000Z") },
      recordedAt: new Date("2026-11-30T05:00:00.000Z"),
    });

    // 默认读的是交付 SHA——现在是第二张单的 SHA_B。
    const reading = await getFeatureImplementationEvidence(deps(world), alice, world.projectId, world.featureId);
    expect(reading.deliverySha).toBe(SHA_B);
    const byOrder = new Map(reading.sources.map((source) => [source.workOrderId, source]));
    expect(byOrder.get(world.orderId)!.link).toBe("pending-link");
    expect(byOrder.get(secondOrder)!.link).toBe("current");
    expect(reading.verified).toBe(true);
  });

  it("lists every candidate that was implemented, newest first", async () => {
    const world = await setup("candidates");
    const first = await makeRun(world, world.orderId);
    await insertClosure(world, {
      runId: first,
      orderId: world.orderId,
      candidateSha: SHA_A,
      summary: summaryOf(),
      review: { decision: "return", decidedAt: new Date("2026-11-30T03:00:00.000Z"), orderVersion: 1 },
      recordedAt: new Date("2026-11-30T02:00:00.000Z"),
    });
    const second = await makeRun(world, world.orderId);
    await insertClosure(world, {
      runId: second,
      orderId: world.orderId,
      candidateSha: SHA_B,
      summary: summaryOf(),
      review: { decision: "pass", decidedAt: new Date("2026-11-30T05:00:00.000Z"), orderVersion: 2 },
      recordedAt: new Date("2026-11-30T04:00:00.000Z"),
    });

    const reading = await getFeatureImplementationEvidence(deps(world), alice, world.projectId, world.featureId);

    expect(reading.candidates.map((candidate) => candidate.sha)).toEqual([SHA_B, SHA_A]);
    const [newest, oldest] = reading.candidates;
    expect(newest!.verified).toBe(true);
    // 第一版被退回过，但审核行是有的——「审过」与「审过并通过」是两件事。
    expect(oldest!.verified).toBe(true);
  });

  it("refuses a short SHA instead of guessing which commit was meant", async () => {
    const world = await setup("shortsha");
    await expect(
      getFeatureImplementationEvidence(deps(world), alice, world.projectId, world.featureId, { candidate: "abc123" }),
    ).rejects.toThrow(/candidate/);
  });

  it("clamps a limit of zero rather than returning an empty candidate list silently", async () => {
    const world = await setup("badlimit");
    await expect(
      getFeatureImplementationEvidence(deps(world), alice, world.projectId, world.featureId, { limit: 0 }),
    ).rejects.toThrow(/limit/);
  });
});

/* ================================================================== */
/* 计划与偏差                                                          */
/* ================================================================== */

describe("RP-D09 plan card and path delta", () => {
  it("compares the planned paths against what the candidate actually touched", async () => {
    const world = await setup("delta");
    await putCard(world, {
      libraries: [{ name: "pg", purpose: "数据库访问" }],
      flow: ["建表", "接路由"],
      pseudocode: "BEGIN; COMMIT;",
      plannedPaths: ["apps/api/src/x.ts", "apps/api/src/y.ts"],
    });
    const runId = await makeRun(world, world.orderId);
    await insertClosure(world, {
      runId,
      orderId: world.orderId,
      summary: summaryOf(),
      observedPaths: ["apps/api/src/x.ts", "apps/api/src/z.ts"],
      review: { decision: "pass" },
    });

    const reading = await getFeatureImplementationEvidence(deps(world), alice, world.projectId, world.featureId);

    expect(reading.plan).not.toBeNull();
    expect(reading.plan!.card).not.toBeNull();
    expect(reading.plan!.plannedPaths).toEqual(["apps/api/src/x.ts", "apps/api/src/y.ts"]);
    const delta = reading.sources[0]!.evidence!.paths!;
    expect(delta.matched).toEqual(["apps/api/src/x.ts"]);
    expect(delta.missing).toEqual(["apps/api/src/y.ts"]);
    expect(delta.unplanned).toEqual(["apps/api/src/z.ts"]);
  });

  it("returns null paths when the approved plan has no implementation card", async () => {
    const world = await setup("nocard");
    const runId = await makeRun(world, world.orderId);
    await insertClosure(world, {
      runId,
      orderId: world.orderId,
      summary: summaryOf(),
      observedPaths: ["apps/api/src/x.ts"],
      review: { decision: "pass" },
    });

    const reading = await getFeatureImplementationEvidence(deps(world), alice, world.projectId, world.featureId);

    // 没有「本该」，就没有偏差——不是「零偏差」。
    expect(reading.plan!.card).toBeNull();
    expect(reading.plan!.plannedPaths).toEqual([]);
    expect(reading.sources[0]!.evidence!.paths).toBeNull();
  });

  it("keeps the plan fields readable when the stored card no longer validates", async () => {
    const world = await setup("badcard");
    await putCard(world, { libraries: "不是数组", plannedPaths: "../escape" });
    const runId = await makeRun(world, world.orderId);
    await insertClosure(world, {
      runId,
      orderId: world.orderId,
      summary: summaryOf(),
      observedPaths: ["apps/api/src/x.ts"],
      review: { decision: "pass" },
    });

    const reading = await getFeatureImplementationEvidence(deps(world), alice, world.projectId, world.featureId);

    expect(reading.plan!.card).toBeNull();
    expect(Object.keys(reading.plan!.cardErrors).length).toBeGreaterThan(0);
    // 坏卡上的路径不拿去做偏差：那会让「偏差」看起来像是真的。
    expect(reading.plan!.plannedPaths).toEqual([]);
  });

  it("leaves the self-reported paths beside the observed ones without letting them win", async () => {
    const world = await setup("claimed");
    const runId = await makeRun(world, world.orderId);
    await insertClosure(world, {
      runId,
      orderId: world.orderId,
      summary: summaryOf(),
      observedPaths: ["apps/api/src/observed.ts"],
      claimedPaths: ["apps/api/src/claimed.ts", "apps/api/src/observed.ts"],
      review: { decision: "pass" },
    });

    const reading = await getFeatureImplementationEvidence(deps(world), alice, world.projectId, world.featureId);
    const entry = reading.sources[0]!.evidence!;

    expect(entry.observedPaths).toEqual(["apps/api/src/observed.ts"]);
    expect(entry.claimedPaths).toEqual(["apps/api/src/claimed.ts", "apps/api/src/observed.ts"]);
  });
});

/* ================================================================== */
/* 权限                                                                */
/* ================================================================== */

describe("RP-D09 access", () => {
  it("treats another project's feature as absent rather than forbidden", async () => {
    const world = await setup("mine");
    const other = await setup("theirs");
    // alice 是 theirs 的 viewer：她能读那个项目，但拿 mine 的项目 id 配 theirs
    // 的功能 id 时，功能根本不在那个项目里——这才是「不存在」而不是「无权」。
    await other.pool.query(
      `INSERT INTO project_members (project_id, member_id, role, granted_by)
       VALUES ($1,$2,'viewer',$3)
       ON CONFLICT (project_id, member_id) DO NOTHING`,
      [other.projectId, alice.id, alice.id],
    );
    const runId = await makeRun(other, other.orderId);
    await insertClosure(other, {
      runId,
      orderId: other.orderId,
      summary: summaryOf(),
      review: { decision: "pass" },
    });

    const error = await getFeatureImplementationEvidence(
      deps(other),
      alice,
      other.projectId,
      world.featureId,
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("NOT_FOUND");
  });

  it("refuses a reader with no membership at all", async () => {
    const world = await setup("nomember");
    const stranger: Principal = { kind: "human", id: "stranger@example.test" };
    const error = await getFeatureImplementationEvidence(
      deps(world),
      stranger,
      world.projectId,
      world.featureId,
    ).catch((caught: unknown) => caught);
    expect((error as ApiError).code).toBe("NOT_FOUND");
  });

  it("lets a viewer read it: reading an implementation is reading the feature", async () => {
    const world = await setup("viewer");
    const runId = await makeRun(world, world.orderId);
    await insertClosure(world, {
      runId,
      orderId: world.orderId,
      summary: summaryOf(),
      review: { decision: "pass" },
    });
    const reading = await getFeatureImplementationEvidence(deps(world), dave, world.projectId, world.featureId);
    expect(reading.verified).toBe(true);
  });

  it("refuses a feature id from another project even when the caller is a member", async () => {
    const mine = await setup("cross");
    const other = await setup("crossother");
    await expect(
      getFeatureImplementationEvidence(deps(mine), alice, mine.projectId, other.featureId),
    ).rejects.toThrow(/功能不存在/);
  });
});

/* ================================================================== */
/* 一致性                                                              */
/* ================================================================== */

describe("RP-D09 one snapshot", () => {
  it("reports an event watermark so a page can tell it is stale", async () => {
    const world = await setup("watermark");
    const reading = await getFeatureImplementationEvidence(deps(world), alice, world.projectId, world.featureId);
    expect(reading.eventWatermark).toMatch(/^[0-9]+$/);
    expect(Number(reading.eventWatermark)).toBeGreaterThan(0);
  });

  it("agrees with comparePlannedPaths on the same inputs", async () => {
    const delta = comparePlannedPaths(["a.ts", "b.ts"], ["b.ts", "c.ts"]);
    expect(delta).toEqual({ matched: ["b.ts"], missing: ["a.ts"], unplanned: ["c.ts"] });
  });
});
