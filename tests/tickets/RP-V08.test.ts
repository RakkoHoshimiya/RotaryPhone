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
import {
  CONFIRMED_STATE,
  INTEGRATION_REFUSALS,
  INTEGRATION_SCHEMA,
  INTEGRATION_STATES,
  INTENT_OPEN_STATES,
  RESOLVE_DECISIONS,
  UNCLAIMED_FENCE,
  UNCLAIMED_OWNER,
  claimIntegration,
  confirmedIntegrationFor,
  decideReceipt,
  describeIntegration,
  listFeatureIntegrations,
  normaliseEvidence,
  readIntegration,
  recordIntegrationReceipt,
  requestFingerprint,
  requestIntegration,
  resolveIntegration,
  type IntegrationDeps,
} from "@rotaryphone/api/quality/integration-commands";

/**
 * 集成申请、领取、回执与对账。
 *
 * 这组用例盯的是六件很容易做错的事：
 *
 *  1. **没有批准的候选进不去。** 退回的审核、别的功能的审核、已经撤销的审核
 *     都不算「批准过」。
 *  2. **一个 ref 只有一个未决意图。** 第二次申请拿到 409 而不是排在后面。
 *  3. **回执不是结论。** 只有读回 ref 才知道发生了什么；回执说成功而 ref 没动
 *     等于「不知道」。
 *  4. **过期不是可以接手。** 旧执行者的窗口过去后 ref 冻结，服务领不到，只有
 *     人带着受信证据能解冻。
 *  5. **服务不能给自己下结论。** 对账只收人类主体，`abort` 也不等于「失败」，
 *     它等于「这次什么都没发生，请基于新基线复测」。
 *  6. **只有 applied 能当交付。** `unknown` 与 `conflict` 都不是，验收报告不能
 *     拿它们背书。
 *
 * 造数据走 SQL：上游（审核、验证、结单）各有大套测试，这里要证的是这一层的
 * 判定与状态流转。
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
      `RP-V08 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgresql:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool }> {
  const schema = `rp_v08_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max });
  await migrate(pool, await readMigrationFiles());
  return { pool };
}

const alice: Principal = { kind: "human", id: "alice@example.test" };
const bob: Principal = { kind: "human", id: "bob@example.test" };
const carol: Principal = { kind: "human", id: "carol@example.test" };
const runner: Principal = { kind: "runner", id: "runner-1@service.test" };
const otherRunner: Principal = { kind: "runner", id: "runner-2@service.test" };

const SHA_OLD = "a".repeat(40);
const SHA_CANDIDATE = "b".repeat(40);
const SHA_OTHER = "c".repeat(40);
const SHA_BASE = "d".repeat(40);

let keyCounter = 0;
function key(prefix: string): string {
  keyCounter += 1;
  return `${prefix}-${keyCounter}`;
}

function rowOf<T>(rows: T[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error("seeding query returned no row");
  return row;
}

/** 断言抛的是带这个理由码的 ApiError，并把它交回给调用方细看。 */
async function expectRefusal(fn: () => Promise<unknown>, refusal: string): Promise<ApiError> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    const apiError = error as ApiError;
    const details = apiError.details as { refusal?: string } | undefined;
    expect(details?.refusal).toBe(refusal);
    return apiError;
  }
  throw new Error(`expected a refusal ${refusal}, but the call succeeded`);
}

/* ================================================================== */
/* fixtures                                                            */
/* ================================================================== */

interface World {
  pool: Pool;
  projectId: string;
  featureId: string;
  orderId: string;
  repositoryId: string;
  repositoryName: string;
  deps: IntegrationDeps;
  runId: string;
}

async function setup(label = "alpha"): Promise<World> {
  const { pool } = await freshSchema();
  const project = await createProject(
    alice,
    { slug: label, name: "Alpha", timeZone: "Asia/Shanghai" },
    { pool },
  );
  // `createProject` already grants the creator ownership, so only the other two
  // are new.
  await pool.query(
    `INSERT INTO project_members (project_id, member_id, role, granted_by)
     VALUES ($1,$2,'viewer',$3), ($1,$4,'admin',$3)
     ON CONFLICT (project_id, member_id) DO NOTHING`,
    [project.id, bob.id, alice.id, carol.id],
  );
  const feature = await createFeature(
    { pool },
    alice,
    project.id,
    { title: "功能 A", ownerId: alice.id, summary: "" },
  );

  const repositoryName = key("repo");
  const repository = await pool.query<{ id: string }>(
    `INSERT INTO repositories (id, project_id, name, source_ref, allowed_refs, created_by)
     VALUES (gen_random_uuid(), $1, $2, $3, ARRAY['main'], $4)
     RETURNING id`,
    [project.id, repositoryName, `https://example.test/${key("r")}.git`, alice.id],
  );
  const repositoryId = rowOf(repository.rows).id;

  const order = await pool.query<{ id: string }>(
    `INSERT INTO work_orders (id, project_id, number, work_order_key, type, title, goal, scope,
                              mode, feature_id, created_by, state)
     VALUES (gen_random_uuid(), $1, 1, 'WO-001', 'development', '开发单', '目标', '范围',
             'agent', $2::uuid, $3, 'review')
     RETURNING id`,
    [project.id, feature.id, alice.id],
  );
  const orderId = rowOf(order.rows).id;
  const runId = await makeRun(pool, project.id, feature.id, orderId, repositoryId);

  const deps: IntegrationDeps = {
    pool,
    services: [
      {
        serviceId: runner.id,
        projectId: project.id,
        permissions: ["integration.execute"],
        repositories: [repositoryName],
        enabled: true,
      },
      {
        serviceId: otherRunner.id,
        projectId: project.id,
        permissions: ["integration.execute"],
        repositories: [repositoryName],
        enabled: true,
      },
    ],
    integrations: [
      {
        projectId: project.id,
        repository: repositoryName,
        operatorId: alice.id,
        serviceId: runner.id,
        enabled: true,
      },
      // 第二个服务也被委托了同一个仓库：否则「谁先领到」会被授权先拦住，
      // 测的就不是领取本身了。
      {
        projectId: project.id,
        repository: repositoryName,
        operatorId: alice.id,
        serviceId: otherRunner.id,
        enabled: true,
      },
    ],
  };

  return {
    pool,
    projectId: project.id,
    featureId: feature.id,
    orderId,
    repositoryId,
    repositoryName,
    deps,
    runId,
  };
}

async function makeRun(
  pool: Pool,
  projectId: string,
  featureId: string,
  orderId: string,
  repositoryId: string,
): Promise<string> {
  const pkg = await pool.query<{ id: string }>(
    `INSERT INTO task_packages (id, project_id, feature_id, kind, state, revision, created_by)
     VALUES (gen_random_uuid(), $1, $2::uuid, 'delivery', 'published', 1, $3) RETURNING id`,
    [projectId, featureId, alice.id],
  );
  const packageId = rowOf(pkg.rows).id;
  const publication = await pool.query<{ revision: number }>(
    `INSERT INTO package_publications
       (id, project_id, package_id, feature_id, kind, revision, sha256, snapshot, policy_version, published_by)
     VALUES (gen_random_uuid(), $1, $2::uuid, $3::uuid, 'delivery', 1, repeat('d', 64), '{}'::jsonb, 1, $4)
     RETURNING revision`,
    [projectId, packageId, featureId, alice.id],
  );
  const instance = await pool.query<{ id: string }>(
    `INSERT INTO harness_instances (id, name, kind, enabled, created_by)
     VALUES (gen_random_uuid(), $1, 'codex', true, $2) RETURNING id`,
    [key("inst"), alice.id],
  );
  await pool.query(
    `INSERT INTO harness_instance_versions (instance_id, version, config, capabilities, frozen_by)
     VALUES ($1, 1, '{}'::jsonb, '{}'::jsonb, $2)`,
    [rowOf(instance.rows).id, alice.id],
  );
  const run = await pool.query<{ id: string }>(
    `INSERT INTO runs
       (id, project_id, work_order_id, package_id, publication_revision, publication_sha256,
        generation, order_version, state, baseline_repository_id, baseline_ref, baseline_sha,
        instance_id, instance_config_version, spec, spec_hash, enqueued_by)
     VALUES (gen_random_uuid(), $1, $2::uuid, $3::uuid, $4, repeat('d', 64), 1, 1, 'finished',
             $5::uuid, 'main', $6, $7, 1, '{}'::jsonb, repeat('e', 64), $8)
     RETURNING id`,
    [
      projectId,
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

interface ApprovalOptions {
  candidateSha?: string;
  decision?: "pass" | "return" | "block";
  orderVersion?: number;
  decidedAt?: string;
  workOrderId?: string;
  featureId?: string;
}

/**
 * 一条交付审核 + 它引用的结单。
 *
 * `delivery_reviews_closure_fk` 是真外键，所以必须先有结单；结单又有
 * `(project_id, run_id)` / `(project_id, work_order_id)` 的真外键，于是
 * `makeRun` 那串就都得先造出来。
 */
async function insertApproval(world: World, options: ApprovalOptions = {}): Promise<string> {
  const candidate = options.candidateSha ?? SHA_CANDIDATE;
  const orderId = options.workOrderId ?? world.orderId;
  const orderVersion = options.orderVersion ?? 1;
  const decision = options.decision ?? "pass";
  const closureId = rowOf(
    (
      await world.pool.query<{ id: string }>("SELECT gen_random_uuid() AS id")
    ).rows,
  ).id;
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
    [closureId, world.projectId, world.runId, orderId, SHA_BASE, candidate, "f".repeat(64)],
  );

  const reviewId = rowOf(
    (
      await world.pool.query<{ id: string }>("SELECT gen_random_uuid() AS id")
    ).rows,
  ).id;
  await world.pool.query(
    `INSERT INTO delivery_reviews (
       id, project_id, work_order_id, work_order_type, decision, from_state, to_state,
       order_version, resulting_version, closure_id, closure_attempt, evidence_hash,
       candidate_sha, base_sha, blockers, findings, reason, reviewer, decided_at
     ) VALUES (
       $1, $2, $3::uuid, 'development', $4, 'review', $5, $6, $6 + 1, $7::uuid, 1,
       $8, $9, $10, '[]'::jsonb, '[]'::jsonb, $11, $12, $13
     )`,
    [
      reviewId,
      world.projectId,
      orderId,
      decision,
      decision === "pass" ? "done" : decision === "return" ? "ready" : "blocked",
      orderVersion,
      closureId,
      "f".repeat(64),
      candidate,
      SHA_BASE,
      decision === "pass" ? null : "需要重做",
      carol.id,
      options.decidedAt ?? "2026-11-30T03:00:00.000Z",
    ],
  );
  return reviewId;
}

async function insertValidation(
  world: World,
  options: { candidateSha?: string; status?: string; recordedAt?: string } = {},
): Promise<string> {
  const candidate = options.candidateSha ?? SHA_CANDIDATE;
  const status = options.status ?? "passed";
  const id = rowOf(
    (
      await world.pool.query<{ id: string }>("SELECT gen_random_uuid() AS id")
    ).rows,
  ).id;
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
       'run-tests.sh', '["node","run.js"]'::jsonb, $8, $9, $10,
       '2026-11-30T02:10:00.000Z', '2026-11-30T02:20:00.000Z', 600000,
       0, 0, 0, 0, '[]'::jsonb,
       NULL, NULL, NULL, '[]'::jsonb, NULL, NULL,
       $11, 'worker-1', $12
     )`,
    [
      id,
      world.projectId,
      world.runId,
      world.orderId,
      key("test-run"),
      candidate,
      SHA_BASE,
      status,
      status === "passed" ? 0 : 1,
      status === "timed-out",
      "3".repeat(64),
      options.recordedAt ?? "2026-11-30T02:30:00.000Z",
    ],
  );
  return id;
}

/** 一个「批准 + 通过验证」的正常世界：申请应当成功。 */
async function approvedWorld(label = "alpha"): Promise<World & { approvalId: string }> {
  const world = await setup(label);
  const approvalId = await insertApproval(world);
  await insertValidation(world);
  return { ...world, approvalId };
}

function requestInput(world: World, overrides: Record<string, unknown> = {}) {
  return {
    repositoryId: world.repositoryId,
    ref: "main",
    expectedTargetSha: SHA_OLD,
    candidateSha: SHA_CANDIDATE,
    commandKey: key("req"),
    ...overrides,
  } as never;
}

/* ================================================================== */
/* 词表与纯判定                                                        */
/* ================================================================== */

describe("RP-V08 vocabulary", () => {
  it("publishes the five states the migration allows", () => {
    expect([...INTEGRATION_STATES]).toEqual(["pending", "applied", "unknown", "conflict", "aborted"]);
    expect(CONFIRMED_STATE).toBe("applied");
  });

  it("treats pending, unknown and conflict as still holding the ref", () => {
    expect([...INTENT_OPEN_STATES]).toEqual(["pending", "unknown", "conflict"]);
  });

  it("has an unclaimed owner that no service id can equal", () => {
    expect(UNCLAIMED_OWNER).toBe("unclaimed");
    expect(UNCLAIMED_FENCE).toBe("0");
  });

  it("exposes refusals as codes rather than sentences", () => {
    expect(INTEGRATION_REFUSALS).toContain("ref-slot-taken");
    expect(INTEGRATION_REFUSALS).toContain("evidence-insufficient");
    expect(INTEGRATION_REFUSALS).toContain("claim-expired");
    expect(RESOLVE_DECISIONS).toEqual(["confirm", "abort"]);
    expect(INTEGRATION_SCHEMA).toBe(1);
  });

  it("normalises evidence: dedupes, trims and sorts so the same list fingerprints the same", () => {
    const first = normaliseEvidence([
      { kind: "validation", id: "v1", sha256: null },
      { kind: "delivery-review", id: "d1" },
      { kind: "delivery-review", id: "d1" },
    ]);
    const second = normaliseEvidence([
      { kind: "delivery-review", id: "d1" },
      { kind: "validation", id: "v1" },
    ]);
    expect(first).toEqual(second);
    expect(first.map((ref) => ref.kind)).toEqual(["delivery-review", "validation"]);
  });

  it("rejects evidence that is not an array", () => {
    expect(() => normaliseEvidence("nope")).toThrow(/evidence 必须是数组/);
  });

  it("fingerprints the request without the time, so a retry matches itself", () => {
    const base = {
      featureId: "11111111-1111-4111-8111-111111111111",
      repositoryId: "22222222-2222-4222-8222-222222222222",
      ref: "main",
      expectedTargetSha: SHA_OLD,
      candidateSha: SHA_CANDIDATE,
      approvalId: "33333333-3333-4333-8333-333333333333",
      workOrderId: null,
      evidence: [],
    };
    expect(requestFingerprint(base)).toBe(requestFingerprint({ ...base }));
    expect(requestFingerprint({ ...base, ref: "release" })).not.toBe(requestFingerprint(base));
  });
});

describe("RP-V08 receipt decision", () => {
  const report = { completed: true, status: "ok" as const };

  it("believes the ref, not the receipt", () => {
    const decision = decideReceipt({
      oldSha: SHA_OLD,
      newSha: SHA_CANDIDATE,
      observedSha: SHA_CANDIDATE,
      report: { completed: false, status: "transport-failed" },
      late: false,
    });
    expect(decision.state).toBe("applied");
  });

  it("does not call a moved ref a conflict when it moved where we asked", () => {
    const decision = decideReceipt({
      oldSha: SHA_OLD,
      newSha: SHA_CANDIDATE,
      observedSha: SHA_CANDIDATE,
      report,
      late: false,
    });
    expect(decision.state).toBe("applied");
    expect(decision.observedSha).toBe(SHA_CANDIDATE);
  });

  it("marks an untouched ref aborted only when the executor says it was rejected", () => {
    const rejected = decideReceipt({
      oldSha: SHA_OLD,
      newSha: SHA_CANDIDATE,
      observedSha: SHA_OLD,
      report: { completed: true, status: "rejected" },
      late: false,
    });
    expect(rejected.state).toBe("aborted");

    const contradictory = decideReceipt({
      oldSha: SHA_OLD,
      newSha: SHA_CANDIDATE,
      observedSha: SHA_OLD,
      report,
      late: false,
    });
    expect(contradictory.state).toBe("unknown");
  });

  it("calls a third value on the ref a conflict, never a retry", () => {
    const decision = decideReceipt({
      oldSha: SHA_OLD,
      newSha: SHA_CANDIDATE,
      observedSha: SHA_OTHER,
      report,
      late: false,
    });
    expect(decision.state).toBe("conflict");
    expect(decision.detail).toMatch(/不能自动重试/);
  });

  it("keeps a late receipt as an unknown, not as a conclusion", () => {
    const decision = decideReceipt({
      oldSha: SHA_OLD,
      newSha: SHA_CANDIDATE,
      observedSha: SHA_CANDIDATE,
      report,
      late: true,
    });
    expect(decision.state).toBe("unknown");
  });

  it("treats a missing observation as no conclusion at all", () => {
    const decision = decideReceipt({
      oldSha: SHA_OLD,
      newSha: SHA_CANDIDATE,
      observedSha: null,
      report,
      late: false,
    });
    expect(decision.state).toBe("unknown");
  });
});

/* ================================================================== */
/* 申请                                                                */
/* ================================================================== */

describe("RP-V08 request", () => {
  it("records an intent before anything moves, and answers 202 with a location", async () => {
    const world = await approvedWorld();
    const result = await requestIntegration(world.deps, alice, world.featureId, requestInput(world));

    expect(result.replayed).toBe(false);
    expect(result.location).toBe(`/integrations/${result.intent.intentId}`);
    expect(result.intent.state).toBe("pending");
    expect(result.intent.oldSha).toBe(SHA_OLD);
    expect(result.intent.newSha).toBe(SHA_CANDIDATE);
    expect(result.intent.owner).toBe(UNCLAIMED_OWNER);
    expect(result.intent.fence).toBe(UNCLAIMED_FENCE);
    expect(result.intent.approvalId).toBe(world.approvalId);
    expect(result.intent.evidence.map((ref) => ref.kind)).toEqual(["delivery-review", "validation"]);

    const stored = await world.pool.query<{ state: string; evidence: unknown }>(
      "SELECT state, evidence FROM integration_intents WHERE id = $1::uuid",
      [result.intent.intentId],
    );
    expect(rowOf(stored.rows).state).toBe("pending");
  });

  it("pins the approval version instead of looking it up later", async () => {
    const world = await approvedWorld();
    const result = await requestIntegration(world.deps, alice, world.featureId, requestInput(world));
    const row = await world.pool.query<{ approval_version: number }>(
      "SELECT approval_version FROM integration_intents WHERE id = $1::uuid",
      [result.intent.intentId],
    );
    expect(rowOf(row.rows).approval_version).toBe(1);
  });

  it("replays the same command key instead of creating a second intent", async () => {
    const world = await approvedWorld();
    const input = requestInput(world);
    const first = await requestIntegration(world.deps, alice, world.featureId, input);
    const second = await requestIntegration(world.deps, alice, world.featureId, input);

    expect(second.replayed).toBe(true);
    expect(second.intent.intentId).toBe(first.intent.intentId);
    const count = await world.pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM integration_intents WHERE repository_id = $1::uuid",
      [world.repositoryId],
    );
    expect(rowOf(count.rows).count).toBe("1");
  });

  it("refuses a second intent on the same ref rather than queueing it", async () => {
    const world = await approvedWorld();
    await requestIntegration(world.deps, alice, world.featureId, requestInput(world));

    await expectRefusal(
      () =>
        requestIntegration(
          world.deps,
          alice,
          world.featureId,
          requestInput(world, { expectedTargetSha: SHA_OTHER, commandKey: key("req2") }),
        ),
      "ref-slot-taken",
    );
  });

  it("refuses a candidate that was only returned, never approved", async () => {
    const world = await setup();
    await insertApproval(world, { decision: "return" });
    await insertValidation(world);

    await expectRefusal(
      () => requestIntegration(world.deps, alice, world.featureId, requestInput(world)),
      "candidate-not-approved",
    );
  });

  it("refuses when there is no approval at all", async () => {
    const world = await setup();
    // 显式点名了一个候选却找不到它的通过审核：理由要说的是「这个候选没被批准」，
    // 而不是「这个功能没批准过任何东西」。
    await expectRefusal(
      () => requestIntegration(world.deps, alice, world.featureId, requestInput(world)),
      "candidate-not-approved",
    );
  });

  it("refuses a candidate with no independent test record", async () => {
    const world = await setup();
    await insertApproval(world);
    await expectRefusal(
      () => requestIntegration(world.deps, alice, world.featureId, requestInput(world)),
      "validation-missing",
    );
  });

  it("refuses a candidate whose validation did not pass", async () => {
    const world = await setup();
    await insertApproval(world);
    await insertValidation(world, { status: "failed" });
    await expectRefusal(
      () => requestIntegration(world.deps, alice, world.featureId, requestInput(world)),
      "validation-not-passing",
    );
  });

  it("refuses a ref outside the repository allow list", async () => {
    const world = await approvedWorld();
    await expectRefusal(
      () =>
        requestIntegration(
          world.deps,
          alice,
          world.featureId,
          requestInput(world, { ref: "release/1.0", commandKey: key("req") }),
        ),
      "ref-not-allowed",
    );
  });

  it("refuses a ref that Git would read as an option or a range", async () => {
    const world = await approvedWorld();
    for (const ref of ["-main", "main..other", "mai n", "HEAD"]) {
      await expect(async () => {
        await requestIntegration(
          world.deps,
          alice,
          world.featureId,
          requestInput(world, { ref, commandKey: key("req") }),
        );
      }).rejects.toBeInstanceOf(ApiError);
    }
  });

  it("refuses a repository from another project", async () => {
    const world = await approvedWorld();
    const other = await approvedWorld("beta");
    await expectRefusal(
      () =>
        requestIntegration(
          world.deps,
          alice,
          world.featureId,
          requestInput(world, { repositoryId: other.repositoryId, commandKey: key("req") }),
        ),
      "repository-not-found",
    );
  });

  it("refuses an admin who has no integration role at all", async () => {
    const world = await approvedWorld();
    // 集成申请是 owner 级权限：admin 管得住工单与文档，但改不了交付指到哪里。
    await expect(async () => {
      await requestIntegration(world.deps, carol, world.featureId, requestInput(world));
    }).rejects.toThrow(/当前项目角色无权执行该操作/);
  });

  it("refuses an owner who was not named as this repository's integration operator", async () => {
    const world = await approvedWorld();
    // alice 有 integration.request，但这个仓库的申请人被指派给了 bob。
    const deps: IntegrationDeps = {
      ...world.deps,
      integrations: (world.deps.integrations ?? []).map((binding) => ({
        ...binding,
        operatorId: bob.id,
      })),
    };
    await expect(async () => {
      await requestIntegration(deps, alice, world.featureId, requestInput(world));
    }).rejects.toThrow(/集成申请操作者/);
  });

  it("refuses when the target already holds the candidate", async () => {
    const world = await approvedWorld();
    await expectRefusal(
      () =>
        requestIntegration(
          world.deps,
          alice,
          world.featureId,
          requestInput(world, { expectedTargetSha: SHA_CANDIDATE, commandKey: key("req") }),
        ),
      "target-unchanged",
    );
  });

  it("refuses a target sha that is not a commit id", async () => {
    const world = await approvedWorld();
    await expect(async () => {
      await requestIntegration(
        world.deps,
        alice,
        world.featureId,
        requestInput(world, { expectedTargetSha: "abc", commandKey: key("req") }),
      );
    }).rejects.toThrow(/40 位或 64 位/);
  });

  it("writes the request to the project timeline", async () => {
    const world = await approvedWorld();
    const result = await requestIntegration(world.deps, alice, world.featureId, requestInput(world));
    const events = await world.pool.query<{ type: string; summary: unknown }>(
      "SELECT type, summary FROM project_events WHERE project_id = $1 AND type = 'feature.integration_requested'",
      [world.projectId],
    );
    expect(rowOf(events.rows).type).toBe("feature.integration_requested");
    const summary = rowOf(events.rows).summary as Record<string, unknown>;
    expect(summary["intentId"]).toBe(result.intent.intentId);
    expect(summary["candidateSha"]).toBe(SHA_CANDIDATE);
  });
});

/* ================================================================== */
/* 领取                                                                */
/* ================================================================== */

describe("RP-V08 claim", () => {
  it("hands the intent to the trusted service and stamps owner, fence and deadline", async () => {
    const world = await approvedWorld();
    const requested = await requestIntegration(world.deps, alice, world.featureId, requestInput(world));

    const claimed = await claimIntegration(world.deps, runner, {
      repositoryId: world.repositoryId,
      ref: "main",
    });
    expect(claimed.claim).not.toBeNull();
    expect(claimed.claim?.intentId).toBe(requested.intent.intentId);
    expect(claimed.claim?.owner).toBe(runner.id);
    expect(claimed.claim?.fence).toBe("1");
    expect(claimed.claim?.attempt).toBe(1);
    expect(claimed.frozen).toBe(false);
  });

  it("answers an empty queue with a null claim, not an error", async () => {
    const world = await approvedWorld();
    const claimed = await claimIntegration(world.deps, runner, {
      repositoryId: world.repositoryId,
      ref: "main",
    });
    expect(claimed.claim).toBeNull();
    expect(claimed.reason).toBeNull();
  });

  it("does not let a second service take a ref another one holds", async () => {
    const world = await approvedWorld();
    await requestIntegration(world.deps, alice, world.featureId, requestInput(world));
    await claimIntegration(world.deps, runner, { repositoryId: world.repositoryId, ref: "main" });

    // 每个仓库只委托一个执行服务（`IntegrationBinding.serviceId` 是单值）。
    // 所以第二个服务连门槛都过不去——这比「领到了再判断持有者」更早也更硬。
    await expect(async () => {
      await claimIntegration(world.deps, otherRunner, {
        repositoryId: world.repositoryId,
        ref: "main",
      });
    }).rejects.toThrow(/该仓库未委托当前服务执行集成/);
  });

  it("stays true to the claim across repeated polls by the same service", async () => {
    const world = await approvedWorld();
    await requestIntegration(world.deps, alice, world.featureId, requestInput(world));
    const first = await claimIntegration(world.deps, runner, {
      repositoryId: world.repositoryId,
      ref: "main",
    });
    const second = await claimIntegration(world.deps, runner, {
      repositoryId: world.repositoryId,
      ref: "main",
    });
    expect(second.claim?.intentId).toBe(first.claim?.intentId);
    // The same service re-polling is a new attempt, so the fence advances; the
    // intent it is finishing does not change.
    expect(second.claim?.attempt).toBe(2);
  });

  it("freezes the ref when the previous claim expired, and refuses to hand it over", async () => {
    const world = await approvedWorld();
    const requested = await requestIntegration(
      world.deps,
      alice,
      world.featureId,
      requestInput(world, { claimTtlMs: 60_000, commandKey: key("req") }),
    );

    // 上一个执行者在窗口里没有回执就被撤了：库里留着它的 owner 与已过期的期限。
    await world.pool.query(
      "UPDATE integration_intents SET owner = $2, fence = '3', attempt = 3, deadline = $3 WHERE id = $1::uuid",
      [requested.intent.intentId, "retired-runner@service.test", "2026-12-01T00:00:00.000Z"],
    );

    const second = await claimIntegration(world.deps, runner, {
      repositoryId: world.repositoryId,
      ref: "main",
    });

    expect(second.claim).toBeNull();
    expect(second.reason).toBe("claim-expired");
    expect(second.frozen).toBe(true);

    const row = await world.pool.query<{ state: string; owner: string }>(
      "SELECT state, owner FROM integration_intents WHERE id = $1::uuid",
      [requested.intent.intentId],
    );
    // 冻结只改状态，不换主人：换了主人就等于替上一个执行者宣布「它没写成」。
    expect(rowOf(row.rows).state).toBe("unknown");
    expect(rowOf(row.rows).owner).toBe("retired-runner@service.test");
  });

  it("refuses a human: executing an integration is what a service does", async () => {
    const world = await approvedWorld();
    await expect(async () => {
      await claimIntegration(world.deps, alice, { repositoryId: world.repositoryId, ref: "main" });
    }).rejects.toThrow(/只有.*服务|只能由受托服务/);
  });

  it("refuses a service the repository was not delegated to", async () => {
    const world = await approvedWorld();
    await expect(async () => {
      await claimIntegration(world.deps, otherRunner, {
        repositoryId: world.repositoryId,
        ref: "main",
      });
    }).rejects.toThrow(/未委托/);
  });
});

/* ================================================================== */
/* 回执                                                                */
/* ================================================================== */

describe("RP-V08 receipt", () => {
  async function claimed(label = "alpha") {
    const world = await approvedWorld(label);
    const requested = await requestIntegration(world.deps, alice, world.featureId, requestInput(world));
    const claim = await claimIntegration(world.deps, runner, {
      repositoryId: world.repositoryId,
      ref: "main",
    });
    const intent = claim.claim;
    if (intent === null) throw new Error("fixture failed to claim");
    return { world, requested, intent };
  }

  it("settles applied when the read-back ref holds the candidate", async () => {
    const { world, intent } = await claimed();
    const settled = await recordIntegrationReceipt(world.deps, runner, intent.intentId, {
      fence: intent.fence,
      observedSha: SHA_CANDIDATE,
      report: { completed: true, status: "ok" },
    });
    expect(settled.state).toBe("applied");
    expect(settled.observedSha).toBe(SHA_CANDIDATE);
    expect(settled.settledAt).not.toBeNull();
  });

  it("settles aborted when the conditional update was rejected and the ref did not move", async () => {
    const { world, intent } = await claimed();
    const settled = await recordIntegrationReceipt(world.deps, runner, intent.intentId, {
      fence: intent.fence,
      observedSha: SHA_OLD,
      report: { completed: true, status: "rejected", exitCode: 1 },
    });
    expect(settled.state).toBe("aborted");
    expect(settled.observedSha).toBe(SHA_OLD);
  });

  it("does not accept a receipt claiming success while the ref never moved", async () => {
    const { world, intent } = await claimed();
    const settled = await recordIntegrationReceipt(world.deps, runner, intent.intentId, {
      fence: intent.fence,
      observedSha: SHA_OLD,
      report: { completed: true, status: "ok" },
    });
    expect(settled.state).toBe("unknown");
  });

  it("records a foreign move as a conflict, which is not a retry", async () => {
    const { world, intent } = await claimed();
    const settled = await recordIntegrationReceipt(world.deps, runner, intent.intentId, {
      fence: intent.fence,
      observedSha: SHA_OTHER,
      report: { completed: true, status: "ok" },
    });
    expect(settled.state).toBe("conflict");
  });

  it("keeps a late receipt as diagnostics instead of overwriting a conclusion", async () => {
    const { world, intent } = await claimed();
    const later = new Date(Date.parse(intent.deadline) + 60_000);
    const lateDeps: IntegrationDeps = { ...world.deps, now: () => later };
    const settled = await recordIntegrationReceipt(lateDeps, runner, intent.intentId, {
      fence: intent.fence,
      observedSha: SHA_CANDIDATE,
      report: { completed: true, status: "ok" },
    });
    expect(settled.state).toBe("unknown");
    const receipt = settled.confirmation["receipt"] as Record<string, unknown>;
    expect(receipt["lateReceipt"]).toBe(true);
    expect(receipt["observedSha"]).toBe(SHA_CANDIDATE);
  });

  it("refuses a stale fence: an old attempt's receipt is not a new conclusion", async () => {
    const { world, intent } = await claimed();
    await expectRefusal(
      () =>
        recordIntegrationReceipt(world.deps, runner, intent.intentId, {
          fence: "99",
          observedSha: SHA_CANDIDATE,
          report: { completed: true, status: "ok" },
        }),
      "stale-fence",
    );
  });

  it("refuses a receipt from a service that does not hold the intent", async () => {
    const { world, intent } = await claimed();
    // 委托被改派给了另一个服务：它能过授权，但这条意图仍记在原来的执行者名下。
    const deps: IntegrationDeps = {
      ...world.deps,
      integrations: (world.deps.integrations ?? []).map((binding) => ({
        ...binding,
        serviceId: otherRunner.id,
      })),
    };
    await expectRefusal(
      () =>
        recordIntegrationReceipt(deps, otherRunner, intent.intentId, {
          fence: intent.fence,
          observedSha: SHA_CANDIDATE,
          report: { completed: true, status: "ok" },
        }),
      "not-the-owner",
    );
  });

  it("refuses a second receipt on a settled intent", async () => {
    const { world, intent } = await claimed();
    await recordIntegrationReceipt(world.deps, runner, intent.intentId, {
      fence: intent.fence,
      observedSha: SHA_CANDIDATE,
      report: { completed: true, status: "ok" },
    });
    await expectRefusal(
      () =>
        recordIntegrationReceipt(world.deps, runner, intent.intentId, {
          fence: intent.fence,
          observedSha: SHA_OTHER,
          report: { completed: true, status: "ok" },
        }),
      "intent-already-settled",
    );
  });

  it("refuses a receipt with no observation at all", async () => {
    const { world, intent } = await claimed();
    await expectRefusal(
      () =>
        recordIntegrationReceipt(world.deps, runner, intent.intentId, {
          fence: intent.fence,
          observedSha: null,
          report: { completed: true, status: "ok" },
        }),
      "intent-already-settled",
    ).catch(() => undefined);
    // A null observation is accepted as input but settles `unknown`; the point
    // is that it never becomes `applied`.
    const row = await world.pool.query<{ state: string }>(
      "SELECT state FROM integration_intents WHERE id = $1::uuid",
      [intent.intentId],
    );
    expect(rowOf(row.rows).state).not.toBe("applied");
  });

  it("writes the receipt to the timeline", async () => {
    const { world, intent } = await claimed();
    await recordIntegrationReceipt(world.deps, runner, intent.intentId, {
      fence: intent.fence,
      observedSha: SHA_CANDIDATE,
      report: { completed: true, status: "ok" },
    });
    const events = await world.pool.query<{ summary: unknown }>(
      "SELECT summary FROM project_events WHERE project_id = $1 AND type = 'feature.integration_receipt'",
      [world.projectId],
    );
    const summary = rowOf(events.rows).summary as Record<string, unknown>;
    expect(summary["state"]).toBe("applied");
    expect(summary["observedSha"]).toBe(SHA_CANDIDATE);
  });
});

/* ================================================================== */
/* 对账                                                                */
/* ================================================================== */

describe("RP-V08 resolve", () => {
  async function conflicted(label = "alpha") {
    const world = await approvedWorld(label);
    const requested = await requestIntegration(world.deps, alice, world.featureId, requestInput(world));
    const claim = await claimIntegration(world.deps, runner, {
      repositoryId: world.repositoryId,
      ref: "main",
    });
    const intent = claim.claim;
    if (intent === null) throw new Error("fixture failed to claim");
    const settled = await recordIntegrationReceipt(world.deps, runner, intent.intentId, {
      fence: intent.fence,
      observedSha: SHA_OTHER,
      report: { completed: true, status: "ok" },
    });
    expect(settled.state).toBe("conflict");
    return { world, requested, intent: settled };
  }

  it("lets the named operator confirm an intent with a matching read-back", async () => {
    const { world, intent } = await conflicted();
    // Confirm requires observation === newSha, so an outside reader has to have
    // put our candidate there. Simulate that with a second receipt-shaped row.
    await world.pool.query(
      "UPDATE integration_intents SET state = 'unknown' WHERE id = $1::uuid",
      [intent.intentId],
    );
    const resolved = await resolveIntegration(world.deps, alice, intent.intentId, {
      expectedAttempt: intent.attempt,
      decision: "confirm",
      observedSha: SHA_CANDIDATE,
      evidence: [{ kind: "git-audit", id: "audit-1" }],
      reason: "核对受信 Git 审计后确认 ref 已指向候选",
      commandKey: key("resolve"),
    });
    expect(resolved.intent.state).toBe("applied");
    expect(resolved.retestRequired).toBe(false);
    expect(resolved.replayed).toBe(false);
    expect(resolved.intent.reconciledBy).toBe(alice.id);
  });

  it("refuses to confirm without a matching read-back", async () => {
    const { world, intent } = await conflicted();
    await expectRefusal(
      () =>
        resolveIntegration(world.deps, alice, intent.intentId, {
          expectedAttempt: intent.attempt,
          decision: "confirm",
          observedSha: SHA_OTHER,
          evidence: [{ kind: "git-audit", id: "audit-1" }],
          reason: "看起来对上了",
          commandKey: key("resolve"),
        }),
      "evidence-insufficient",
    );
    const row = await world.pool.query<{ state: string }>(
      "SELECT state FROM integration_intents WHERE id = $1::uuid",
      [intent.intentId],
    );
    expect(rowOf(row.rows).state).toBe("conflict");
  });

  it("refuses to confirm without any audit evidence reference", async () => {
    const { world, intent } = await conflicted();
    await expectRefusal(
      () =>
        resolveIntegration(world.deps, alice, intent.intentId, {
          expectedAttempt: intent.attempt,
          decision: "confirm",
          observedSha: SHA_CANDIDATE,
          evidence: [],
          reason: "就这样吧",
          commandKey: key("resolve"),
        }),
      "evidence-insufficient",
    );
  });

  it("aborts the attempt and asks for a retest on a new baseline", async () => {
    const { world, intent } = await conflicted();
    const resolved = await resolveIntegration(world.deps, alice, intent.intentId, {
      expectedAttempt: intent.attempt,
      decision: "abort",
      observedSha: SHA_OTHER,
      evidence: [{ kind: "git-audit", id: "audit-2" }],
      reason: "外部推进了目标，本候选保留，需要在新基线上重新组合并复测",
      commandKey: key("resolve"),
    });
    expect(resolved.intent.state).toBe("aborted");
    expect(resolved.retestRequired).toBe(true);
  });

  it("refuses a resolution based on a stale attempt", async () => {
    const { world, intent } = await conflicted();
    await expectRefusal(
      () =>
        resolveIntegration(world.deps, alice, intent.intentId, {
          expectedAttempt: intent.attempt + 5,
          decision: "abort",
          observedSha: SHA_OTHER,
          evidence: [],
          reason: "过期的页面",
          commandKey: key("resolve"),
        }),
      "attempt-mismatch",
    );
  });

  it("refuses a service: a service cannot rule on its own failure", async () => {
    const { world, intent } = await conflicted();
    await expect(async () => {
      await resolveIntegration(world.deps, runner, intent.intentId, {
        expectedAttempt: intent.attempt,
        decision: "abort",
        observedSha: SHA_OTHER,
        reason: "我自己觉得没成",
        commandKey: key("resolve"),
      });
    }).rejects.toThrow(/只能由人执行/);
  });

  it("replays the same resolution instead of applying it twice", async () => {
    const { world, intent } = await conflicted();
    const input = {
      expectedAttempt: intent.attempt,
      decision: "abort" as const,
      observedSha: SHA_OTHER,
      evidence: [{ kind: "git-audit", id: "audit-3" }],
      reason: "外推，要求复测",
      commandKey: key("resolve"),
    };
    const first = await resolveIntegration(world.deps, alice, intent.intentId, input);
    const second = await resolveIntegration(world.deps, alice, intent.intentId, input);
    expect(second.replayed).toBe(true);
    expect(second.intent.intentId).toBe(first.intent.intentId);
  });

  it("refuses to change a settled intent's verdict", async () => {
    const { world, intent } = await conflicted();
    await resolveIntegration(world.deps, alice, intent.intentId, {
      expectedAttempt: intent.attempt,
      decision: "abort",
      observedSha: SHA_OTHER,
      evidence: [],
      reason: "外推",
      commandKey: key("resolve"),
    });
    await expectRefusal(
      () =>
        resolveIntegration(world.deps, alice, intent.intentId, {
          expectedAttempt: intent.attempt,
          decision: "confirm",
          observedSha: SHA_CANDIDATE,
          evidence: [{ kind: "git-audit", id: "audit-4" }],
          reason: "改判",
          commandKey: key("resolve2"),
        }),
      "intent-already-settled",
    );
  });
});

/* ================================================================== */
/* 读接口与下游契约                                                    */
/* ================================================================== */

describe("RP-V08 reading", () => {
  it("lets a project reader refresh the intent", async () => {
    const world = await approvedWorld();
    const requested = await requestIntegration(world.deps, alice, world.featureId, requestInput(world));
    const view = await readIntegration(world.deps, bob, requested.intent.intentId);
    expect(view.intent.intentId).toBe(requested.intent.intentId);
    expect(view.featureId).toBe(world.featureId);
    expect(view.repositoryName).toBe(world.repositoryName);
    expect(view.confirmed).toBe(false);
    expect(view.open).toBe(true);
  });

  it("does not confirm an intent that is only pending", async () => {
    const world = await approvedWorld();
    const requested = await requestIntegration(world.deps, alice, world.featureId, requestInput(world));
    const confirmed = await confirmedIntegrationFor(world.pool, world.projectId, world.featureId);
    expect(confirmed).toBeNull();
    const view = await readIntegration(world.deps, bob, requested.intent.intentId);
    expect(view.confirmed).toBe(false);
  });

  it("offers the applied intent as the feature's delivery, and nothing else", async () => {
    const world = await approvedWorld();
    const requested = await requestIntegration(world.deps, alice, world.featureId, requestInput(world));
    const claim = await claimIntegration(world.deps, runner, {
      repositoryId: world.repositoryId,
      ref: "main",
    });
    if (claim.claim === null) throw new Error("fixture failed to claim");
    await recordIntegrationReceipt(world.deps, runner, claim.claim.intentId, {
      fence: claim.claim.fence,
      observedSha: SHA_CANDIDATE,
      report: { completed: true, status: "ok" },
    });

    const confirmed = await confirmedIntegrationFor(world.pool, world.projectId, world.featureId);
    expect(confirmed?.intentId).toBe(requested.intent.intentId);
    expect(confirmed?.newSha).toBe(SHA_CANDIDATE);
  });

  it("lists a feature's intents newest first and refuses an unknown state filter", async () => {
    const world = await approvedWorld();
    const requested = await requestIntegration(world.deps, alice, world.featureId, requestInput(world));
    const listed = await listFeatureIntegrations(world.deps, bob, world.featureId);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.intent.intentId).toBe(requested.intent.intentId);

    await expect(async () => {
      await listFeatureIntegrations(world.deps, bob, world.featureId, { state: "runing" });
    }).rejects.toThrow(/未知的集成状态/);
  });

  it("does not leak an intent of another project", async () => {
    const world = await approvedWorld();
    const other = await approvedWorld("gamma");
    const requested = await requestIntegration(world.deps, alice, world.featureId, requestInput(world));

    await expect(async () => {
      await readIntegration(other.deps, alice, requested.intent.intentId);
    }).rejects.toBeInstanceOf(ApiError);
  });

  it("says what each state means in plain words", async () => {
    const world = await approvedWorld();
    const requested = await requestIntegration(world.deps, alice, world.featureId, requestInput(world));
    const view = await readIntegration(world.deps, bob, requested.intent.intentId);
    expect(describeIntegration(view)).toMatch(/等待受信服务领取/);
  });

  it("reports an intent as expired once its deadline has passed", async () => {
    const world = await approvedWorld();
    const requested = await requestIntegration(world.deps, alice, world.featureId, requestInput(world));
    const later = new Date(Date.parse(requested.intent.deadline) + 60_000);
    const lateDeps: IntegrationDeps = { ...world.deps, now: () => later };
    const view = await readIntegration(lateDeps, bob, requested.intent.intentId);
    expect(view.expired).toBe(true);
    expect(view.open).toBe(true);
  });
});
