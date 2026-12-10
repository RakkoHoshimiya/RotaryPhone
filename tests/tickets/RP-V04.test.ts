import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";
import { ApiError } from "@rotaryphone/api/http/errors";
import type { Principal } from "@rotaryphone/api/auth/principal";
import type { ServiceGrant } from "@rotaryphone/api/auth/project-guard";
import { createProject } from "@rotaryphone/api/projects/create";
import { createFeature } from "@rotaryphone/api/features/mutations";
import { createWorkOrder, type WorkOrder } from "@rotaryphone/api/work-orders/draft";
import { createDocument } from "@rotaryphone/api/documents/revision";
import { reviewRevision } from "@rotaryphone/api/documents/review";
import { createPackage, getPackage } from "@rotaryphone/api/packages/draft";
import { publishPackage, setVerificationProfile } from "@rotaryphone/api/packages/publish";
import { registerRepository } from "@rotaryphone/api/repos/registry";
import { registerBaseline } from "@rotaryphone/api/repos/baseline";
import {
  recordHealth,
  registerInstance,
  type HarnessInstanceConfig,
} from "@rotaryphone/api/harness/instances";
import { selectHarness } from "@rotaryphone/api/work-orders/select-harness";
import { dispatchWorkOrder } from "@rotaryphone/api/dispatch/enqueue";
import { CLAIM_EXECUTE_PERMISSION, claimRun } from "@rotaryphone/api/dispatch/claim";
import { confirmStart } from "@rotaryphone/api/dispatch/start-confirmation";
import { confirmStop } from "@rotaryphone/api/dispatch/stop-confirmation";
import {
  createLocalArtifactStore,
  ingestRunArtifact,
  type ArtifactKind,
} from "@rotaryphone/api/artifacts/ingest";
import {
  finalizeRun,
  type EvidenceItem,
  type FinalizeInput,
} from "@rotaryphone/api/reporting/finalize";
import {
  DEFAULT_VALIDATION_PAGE_SIZE,
  MAX_CLOCK_SKEW_MS,
  MAX_EVIDENCE_ITEMS,
  MAX_NOTE_LENGTH,
  MAX_VALIDATION_PAGE_SIZE,
  RUN_VALIDATION_EVENT,
  VALIDATION_REJECTIONS,
  VALIDATION_REPORTER_KIND,
  VALIDATION_STATUSES,
  failedAssertionsFor,
  hasPassingValidation,
  latestValidationForCandidate,
  listValidations,
  readValidation,
  recordValidation,
  toVerificationRecord,
  type RecordValidationInput,
  type ValidationDeps,
  type ValidationRecord,
} from "@rotaryphone/api/quality/validation-receive";
import { profileFingerprint } from "@rotaryphone/contracts/quality/verification-result";
import { capabilities } from "@rotaryphone/contracts";

/**
 * 登记固定候选的测试记录。
 *
 * 三条单独验收各自对应一个数据库里看得见的差别：
 *
 *  1. **同运行重放幂等**——同一份结果送两次拿到同一条记录（`replayed`），
 *     而同一个 `testRunId` 送来不同的结果必须冲突，不能让后到的悄悄覆盖；
 *  2. **错误 SHA 和未完成制品被拒**——候选号不是这条 run 结单时那个就拒，
 *     制品没 ready、摘要对不上、跨项目跨 run 都拒，且拒绝留下原因码；
 *  3. **可保留失败结果供替代工单引用**——红的那条照写，`failedAssertionsFor`
 *     能把「哪几条标准没通过」单独取出来给 RP-W13 界定返工范围。
 *
 * 另外钉住两件事：
 *  - 状态是**算出来的**：客户端说 passed 但退出码是 1，必须 `verdict-inconsistent`；
 *  - 库层影子约束真的在：直接 UPDATE 出一条「passed 却退出码 1」的行会被数据库拒。
 */

const MIGRATIONS_DIR = fileURLToPath(new URL("../../infra/migrations/", import.meta.url));

async function readMigrationFiles(): Promise<MigrationFile[]> {
  const names = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith(".sql")).sort();
  const files: MigrationFile[] = [];
  for (const name of names) {
    files.push({
      id: name.replace(/\.sql$/, ""),
      sql: await readFile(join(MIGRATIONS_DIR, name), "utf8"),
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
      `RP-V04 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;
const cleanup: Array<{ pool: Pool; root?: string }> = [];

async function freshSchema(max = 6): Promise<{ pool: Pool }> {
  const schema = `rp_v04_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max });
  await migrate(pool, await readMigrationFiles());
  return { pool };
}

afterAll(async () => {
  for (const item of cleanup) {
    await item.pool.end();
    if (item.root !== undefined) await rm(item.root, { recursive: true, force: true });
  }
});

const alice: Principal = { kind: "human", id: "alice@example.test" };
const bob: Principal = { kind: "human", id: "bob@example.test" };
const dave: Principal = { kind: "human", id: "dave@example.test" };
const outsider: Principal = { kind: "human", id: "outsider@example.test" };
const coordinator: Principal = { kind: "coordinator", id: "coordinator@example.test" };
const runnerA: Principal = { kind: "runner", id: "runner-a@example.test" };
const verifier: Principal = { kind: "runner", id: "verifier@example.test" };

const SHA_HEAD = "c1".repeat(20);
const SHA_CANDIDATE = "c2".repeat(20);
const SHA_OTHER = "c3".repeat(20);
const ADMINS = [alice.id];
const T0 = new Date("2026-11-30T12:00:00.000Z");
const at = (seconds: number): Date => new Date(T0.getTime() + seconds * 1000);

function instanceConfig(overrides: Partial<HarnessInstanceConfig> = {}): HarnessInstanceConfig {
  return {
    executable: "/opt/codex/bin/codex",
    args: ["app-server"],
    imageDigest: `sha256:${"a".repeat(64)}`,
    envRefs: ["CODEX_HOME"],
    credentialRef: "codex-primary",
    concurrency: 1,
    model: "gpt-6.2-sol",
    reasoningEffort: "high",
    ...overrides,
  };
}

const READY_CAPABILITIES = capabilities({
  "session.resume": true,
  "activity.stream": true,
  "approval.request": true,
  "run.cancel": true,
  "end.stopReason": true,
  "session.multiTurn": true,
});

const PROFILE = {
  profileRev: 1,
  imageDigest: `ghcr.io/rotaryphone/verify@sha256:${"b".repeat(64)}`,
  suiteRef: "suites/acceptance",
  suiteDigest: "d".repeat(64),
  trustedEntry: "run-suite.sh",
  requiredAssertions: ["AC-01", "AC-02"],
  auxiliaryCommands: [],
};

interface Seeded {
  pool: Pool;
  projectId: string;
  featureId: string;
  design: WorkOrder;
  runId: string;
  workerId: string;
  fence: string;
  artifactRoot: string;
}

async function seed(label = "alpha"): Promise<Seeded> {
  const { pool } = await freshSchema();
  const artifactRoot = await mkdtemp(join(tmpdir(), "rp-v04-artifacts-"));
  const project = await createProject(
    alice,
    { slug: label, name: "Alpha", timeZone: "Asia/Shanghai" },
    { pool },
  );
  cleanup.push({ pool, root: artifactRoot });
  await pool.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1,$2,'author',$3), ($1,$4,'viewer',$3)",
    [project.id, bob.id, alice.id, dave.id],
  );
  const feature = await createFeature({ pool }, alice, project.id, {
    title: "功能 A",
    ownerId: alice.id,
    summary: "",
  });

  const design = await createWorkOrder({ pool }, alice, project.id, {
    type: "design",
    title: "设计单",
    goal: "给出设计",
    scope: "设计范围",
    deliverables: ["设计说明"],
    criteria: ["设计标准"],
    featureId: feature.id,
    commandKey: "wo-design",
  });

  const requirement = await createDocument({ pool }, bob, project.id, {
    scope: "feature",
    kind: "requirement",
    featureId: feature.id,
    title: "需求文档",
    body: "# 需求\n\n内容。\n",
    commandKey: "doc-req",
  });
  await reviewRevision({ pool }, bob, project.id, requirement.id, 1, {
    action: "submit",
    expectedVersion: 1,
    commandKey: "submit-req",
  });
  await reviewRevision({ pool }, alice, project.id, requirement.id, 1, {
    action: "approve",
    expectedVersion: 1,
    commandKey: "approve-req",
  });

  await setVerificationProfile({ pool }, alice, project.id, PROFILE);

  const pkg = await createPackage({ pool }, alice, project.id, {
    featureId: feature.id,
    kind: "planning",
    workOrderIds: [design.id],
    commandKey: "pkg-1",
  });
  await publishPackage({ pool }, alice, project.id, pkg.id, { commandKey: "pub-1" });
  await getPackage({ pool }, alice, project.id, pkg.id);

  const instance = await registerInstance({ pool, admins: ADMINS }, alice, {
    name: "codex-primary",
    kind: "codex",
    config: instanceConfig(),
    capabilities: READY_CAPABILITIES,
  });
  await recordHealth({ pool, admins: ADMINS }, instance.id, {
    status: "ready",
    probedAt: new Date("2026-11-30T10:00:00.000Z"),
  });

  const repository = await registerRepository({ pool }, alice, project.id, {
    name: "rotaryphone",
    sourceRef: "https://git.example.test/team/rotaryphone.git",
    allowedRefs: ["main"],
  });
  await registerBaseline({ pool ,
      services: [{ serviceId: coordinator.id, projectId: project.id, permissions: ["project.read"], enabled: true }],
    }, coordinator, project.id, repository.id, {
    ref: "main",
    sha: SHA_HEAD,
    observedAt: new Date("2026-11-30T09:00:00.000Z"),
  });

  const beforePick = await readOrderRow(pool, design.id);
  await selectHarness({ pool, admins: ADMINS }, alice, project.id, design.id, {
    instanceId: instance.id,
    expectedVersion: beforePick.version,
    commandKey: "pick-1",
  });

  const order = await readOrderRow(pool, design.id);
  const dispatched = await dispatchWorkOrder({ pool }, alice, project.id, design.id, {
    expectedVersion: order.version,
    generation: order.generation,
    commandKey: "dispatch-1",
  });

  const proof = await leased({ pool, projectId: project.id });
  await confirmStart({ pool, now: () => at(1) }, runnerA, dispatched.runId, {
    workerId: proof.workerId,
    fence: proof.fence,
    nativeSessionId: "sess-0001",
    nativeTurnId: "turn-0001",
  });

  return {
    pool,
    projectId: project.id,
    featureId: feature.id,
    design,
    runId: dispatched.runId,
    workerId: proof.workerId,
    fence: proof.fence,
    artifactRoot,
  };
}

interface OrderRowState {
  version: number;
  generation: number;
  state: string;
}

async function readOrderRow(pool: Pool, workOrderId: string): Promise<OrderRowState> {
  const rows = await pool.query<{ version: number; generation: number; state: string }>(
    "SELECT version, generation, state FROM work_orders WHERE id = $1",
    [workOrderId],
  );
  const row = rows.rows[0];
  if (row === undefined) throw new Error(`work order ${workOrderId} vanished`);
  return { version: row.version, generation: row.generation, state: row.state };
}

function grants(projectId: string, enabled = true): ServiceGrant[] {
  return [
    {
      serviceId: runnerA.id,
      projectId,
      permissions: [CLAIM_EXECUTE_PERMISSION, "workOrder.read"],
      enabled,
    },
  ];
}

async function claim(seeded: { pool: Pool; projectId: string }) {
  return claimRun(
    { pool: seeded.pool, now: () => T0, services: grants(seeded.projectId) },
    runnerA,
    { instances: ["codex-primary"], workerId: "worker-1" },
  );
}

async function leased(seeded: { pool: Pool; projectId: string }): Promise<{
  workerId: string;
  fence: string;
}> {
  const outcome = await claim(seeded);
  const row = outcome.claim;
  if (row === null) throw new Error(`claim missed: ${outcome.reason ?? "unknown"}`);
  return { workerId: row.workerId, fence: row.fence };
}

async function exited(seeded: Seeded, when: Date = at(20)): Promise<void> {
  await confirmStop({ pool: seeded.pool, now: () => when }, runnerA, seeded.runId, {
    jobId: "job-0001",
    status: "exited",
    exitCode: 0,
    source: "native-oci-exit",
    containerId: "container-1",
    workerId: seeded.workerId,
    fence: seeded.fence,
  });
}

function artifactDeps(seeded: Seeded, when: Date = at(15)): Parameters<typeof ingestRunArtifact>[0] {
  return {
    pool: seeded.pool,
    store: createLocalArtifactStore({ root: seeded.artifactRoot }),
    now: () => when,
  };
}

function bytes(text: string): AsyncIterable<Uint8Array> {
  const payload = new TextEncoder().encode(text);
  return {
    async *[Symbol.asyncIterator]() {
      yield payload;
    },
  };
}

async function sha256Hex(payload: Uint8Array): Promise<string> {
  const { createHash } = await import("node:crypto");
  return createHash("sha256").update(payload).digest("hex");
}

async function upload(
  seeded: Seeded,
  kind: ArtifactKind,
  text: string,
  filename = "payload.bin",
): Promise<EvidenceItem> {
  const payload = new TextEncoder().encode(text);
  const sha256 = await sha256Hex(payload);
  const outcome = await ingestRunArtifact(artifactDeps(seeded), runnerA, bytes(text), {
    runId: seeded.runId,
    sha256,
    byteSize: payload.byteLength,
    kind,
    filename,
    workerId: seeded.workerId,
    fence: seeded.fence,
  });
  return {
    artifactId: outcome.artifact.id,
    kind,
    sha256: outcome.artifact.sha256,
    byteSize: outcome.artifact.byteSize,
  };
}

function finalizeInput(overrides: Partial<FinalizeInput> = {}): FinalizeInput {
  return {
    workerId: "",
    fence: "",
    outcome: "completed",
    summary: "补上了验证记录的登记路径",
    baseSha: SHA_HEAD,
    candidateSha: SHA_CANDIDATE,
    evidence: [],
    claimedPaths: ["apps/api/src/quality/validation-receive.ts"],
    observedPaths: ["apps/api/src/quality/validation-receive.ts"],
    openIssues: [],
    missing: [],
    ...overrides,
  };
}

/**
 * 走完一次真实结单：这是验证记录唯一合法的前提。
 *
 * 顺序卡住两件事：制品必须在租约窗口内上传；退出证明必须在结单之前。
 */
async function closed(
  seeded: Seeded,
  overrides: Partial<FinalizeInput> = {},
  when: Date = at(80),
): Promise<{ closureId: string; bundle: EvidenceItem; report: EvidenceItem }> {
  const bundle = await upload(seeded, "bundle", "bundle-bytes", "candidate.bundle");
  const report = await upload(seeded, "report", "report-bytes", "report.json");
  await exited(seeded);
  const outcome = await finalizeRun({ pool: seeded.pool, now: () => when }, runnerA, seeded.runId, {
    ...finalizeInput({
      workerId: seeded.workerId,
      fence: seeded.fence,
      evidence: [bundle, report],
      ...overrides,
    }),
  });
  return { closureId: outcome.report.id, bundle, report };
}

function input(overrides: Partial<RecordValidationInput> = {}): RecordValidationInput {
  return {
    testRunId: "tr-0001",
    workerId: "verifier-1",
    fence: null,
    candidateSha: SHA_CANDIDATE,
    baseSha: SHA_HEAD,
    profileRev: 1,
    argv: ["run-suite.sh", "--project", "."],
    exitCode: 0,
    timedOut: false,
    begunAt: at(90).toISOString(),
    endedAt: at(100).toISOString(),
    assertions: [
      { id: "AC-01", outcome: "passed" },
      { id: "AC-02", outcome: "passed" },
    ],
    evidence: [],
    ...overrides,
  };
}

function deps(pool: Pool, when: Date = at(120), projectId?: string): ValidationDeps {
  // `recordValidation` 现在要求这个 runner 在**这个项目**里有授权：
  // 「是某台 runner」不等于「被这个项目委托」，否则任何服务账号都能往任意
  // 项目伪造一条 passed 的独立验证记录，而审核门读的正是这张表。
  return projectId === undefined
    ? { pool, now: () => when }
    : {
        pool,
        now: () => when,
        services: [
          {
            serviceId: verifier.id,
            projectId,
            permissions: ["workOrder.read"],
            enabled: true,
          },
        ],
      };
}

async function validate(
  seeded: Seeded,
  options: {
    input?: Partial<RecordValidationInput>;
    when?: Date;
    who?: Principal;
    runId?: string;
  } = {},
): Promise<{ validation: ValidationRecord; replayed: boolean; gatesClosure: boolean }> {
  return recordValidation(
    deps(seeded.pool, options.when ?? at(120), seeded.projectId),
    options.who ?? verifier,
    options.runId ?? seeded.runId,
    input(options.input),
  );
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

async function expectRejection(promise: Promise<unknown>, reason: string): Promise<ApiError> {
  const error = await expectApiError(promise, "CONFLICT");
  expect((error.details as { reason?: unknown } | null)?.reason).toBe(reason);
  return error;
}

async function rows(pool: Pool, runId: string): Promise<number> {
  const result = await pool.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM run_validation_runs WHERE run_id = $1",
    [runId],
  );
  return Number(result.rows[0]?.count ?? "0");
}

/** 在另一个项目里造一份真制品，用来证明「别人的字节当不了证据」。 */
async function foreignArtifact(seeded: Seeded): Promise<string> {
  const other = await createProject(
    alice,
    { slug: `other-${schemaCounter}`, name: "Other", timeZone: "Asia/Shanghai" },
    { pool: seeded.pool },
  );
  const otherFeature = await createFeature({ pool: seeded.pool }, alice, other.id, {
    title: "别人的功能",
    ownerId: alice.id,
    summary: "",
  });
  const order = await createWorkOrder({ pool: seeded.pool }, alice, other.id, {
    type: "design",
    title: "别人的设计单",
    goal: "无关",
    scope: "无关",
    deliverables: ["说明"],
    criteria: ["标准"],
    featureId: otherFeature.id,
    commandKey: `wo-other-${schemaCounter}`,
  });
  const id = globalThis.crypto.randomUUID();
  await seeded.pool.query(
    `INSERT INTO artifacts
       (id, project_id, run_id, work_order_id, actor_id, uploaded_by, source, kind,
        filename, byte_size, sha256, storage_key, state, ready_at)
     VALUES ($1,$2,NULL,$3,$4,$4,'human','report','report.json',12,$5,$6,'ready',now())`,
    [id, other.id, order.id, alice.id, "e".repeat(64), `${other.id}/human-${order.id}/${"e".repeat(64)}`],
  );
  return id;
}

// ---------------------------------------------------------------- 词汇表

describe("the vocabulary", () => {
  it("knows six verdicts and no seventh", () => {
    expect([...VALIDATION_STATUSES]).toEqual([
      "passed",
      "failed",
      "errored",
      "timed-out",
      "uncovered",
      "refused",
    ]);
  });

  it("names every way a record can be refused", () => {
    expect(new Set(VALIDATION_REJECTIONS).size).toBe(VALIDATION_REJECTIONS.length);
    expect(VALIDATION_REJECTIONS).toContain("candidate-mismatch");
    expect(VALIDATION_REJECTIONS).toContain("evidence-unusable");
    expect(VALIDATION_REJECTIONS).toContain("validation-conflict");
  });

  it("keeps the timeline event on the dotted namespace", () => {
    expect(RUN_VALIDATION_EVENT).toMatch(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
  });

  it("only trusts runner identities to report", () => {
    expect(VALIDATION_REPORTER_KIND).toBe("runner");
  });

  it("bounds the page and the free text", () => {
    expect(MAX_VALIDATION_PAGE_SIZE).toBeLessThanOrEqual(100);
    expect(DEFAULT_VALIDATION_PAGE_SIZE).toBeGreaterThan(0);
    expect(DEFAULT_VALIDATION_PAGE_SIZE).toBeLessThanOrEqual(MAX_VALIDATION_PAGE_SIZE);
    expect(MAX_NOTE_LENGTH).toBe(500);
    expect(MAX_EVIDENCE_ITEMS).toBe(50);
    expect(MAX_CLOCK_SKEW_MS).toBeLessThanOrEqual(15 * 60 * 1000);
  });
});

// ---------------------------------------------------------------- 谁能报

describe("who may report", () => {
  it("refuses a human, even an owner", async () => {
    const seeded = await seed();
    await closed(seeded);
    const error = await expectApiError(validate(seeded, { who: alice }), "FORBIDDEN");
    expect(error.message).toContain("受信验证器");
    expect(await rows(seeded.pool, seeded.runId)).toBe(0);
  });

  it("refuses a coordinator", async () => {
    const seeded = await seed("beta");
    await closed(seeded);
    await expectApiError(validate(seeded, { who: coordinator }), "FORBIDDEN");
  });

  it("accepts a runner identity", async () => {
    const seeded = await seed("gamma");
    await closed(seeded);
    const outcome = await validate(seeded);
    expect(outcome.validation.status).toBe("passed");
    expect(outcome.replayed).toBe(false);
    expect(outcome.gatesClosure).toBe(true);
  });

  it("404s a run that does not exist", async () => {
    const seeded = await seed("delta");
    await expectApiError(
      validate(seeded, { runId: globalThis.crypto.randomUUID() }),
      "NOT_FOUND",
    );
  });

  it("rejects a malformed run id before touching the database", async () => {
    const seeded = await seed("epsilon");
    await expectApiError(validate(seeded, { runId: "not-a-uuid" }), "VALIDATION_FAILED");
  });
});

// ---------------------------------------------------------------- 候选身份

describe("the candidate is pinned, not claimed", () => {
  it("refuses when the run has never been closed", async () => {
    const seeded = await seed("zeta");
    await expectRejection(validate(seeded), "candidate-missing");
    expect(await rows(seeded.pool, seeded.runId)).toBe(0);
  });

  it("refuses a candidate the run did not produce", async () => {
    const seeded = await seed("eta");
    await closed(seeded);
    const error = await expectRejection(
      validate(seeded, { input: { candidateSha: SHA_OTHER } }),
      "candidate-mismatch",
    );
    expect((error.details as { expected?: string }).expected).toBe(SHA_CANDIDATE);
  });

  it("takes the candidate from the closure rather than from the payload", async () => {
    const seeded = await seed("theta");
    await closed(seeded);
    const outcome = await validate(seeded, { input: { candidateSha: SHA_CANDIDATE } });
    const stored = await seeded.pool.query<{ candidate_sha: string }>(
      "SELECT candidate_sha FROM run_validation_runs WHERE id = $1",
      [outcome.validation.id],
    );
    expect(stored.rows[0]?.candidate_sha).toBe(SHA_CANDIDATE);
  });

  it("records the attempt the run actually reached", async () => {
    const seeded = await seed("iota");
    await closed(seeded);
    const outcome = await validate(seeded);
    expect(outcome.validation.attempt).toBe(1);
  });
});

// ---------------------------------------------------------------- 规则

describe("the rule that was in force", () => {
  it("refuses a revision that is not the approved one", async () => {
    const seeded = await seed("kappa");
    await closed(seeded);
    await expectRejection(validate(seeded, { input: { profileRev: 2 } }), "profile-mismatch");
  });

  it("refuses a digest that does not match the approved contents", async () => {
    const seeded = await seed("lambda");
    await closed(seeded);
    await expectRejection(
      validate(seeded, { input: { profileDigest: "f".repeat(64) } }),
      "profile-mismatch",
    );
  });

  it("accepts the digest computed from the approved contents", async () => {
    const seeded = await seed("mu");
    await closed(seeded);
    const digest = profileFingerprint({ ...PROFILE });
    const outcome = await validate(seeded, { input: { profileDigest: digest } });
    expect(outcome.validation.profileDigest).toBe(digest);
  });

  it("copies the image and suite digests from the approved rule, not the payload", async () => {
    const seeded = await seed("nu");
    await closed(seeded);
    const outcome = await validate(seeded);
    expect(outcome.validation.imageDigest).toBe(PROFILE.imageDigest);
    expect(outcome.validation.suiteDigest).toBe(PROFILE.suiteDigest);
    expect(outcome.validation.trustedEntry).toBe(PROFILE.trustedEntry);
  });

  it("refuses when the project never approved a rule", async () => {
    const seeded = await seed("xi");
    await closed(seeded);
    await seeded.pool.query("DELETE FROM verification_profiles WHERE project_id = $1", [
      seeded.projectId,
    ]);
    await expectRejection(validate(seeded), "profile-missing");
  });
});

// ---------------------------------------------------------------- 结论是算出来的

describe("the verdict is computed, never trusted", () => {
  it("refuses a declared pass with a non-zero exit code", async () => {
    const seeded = await seed("omicron");
    await closed(seeded);
    const error = await expectRejection(
      validate(seeded, { input: { status: "passed", exitCode: 1 } }),
      "verdict-inconsistent",
    );
    expect((error.details as { computed?: string }).computed).toBe("failed");
  });

  it("refuses a declared pass that leaves a required assertion uncovered", async () => {
    const seeded = await seed("pi");
    await closed(seeded);
    const error = await expectRejection(
      validate(seeded, {
        input: { status: "passed", assertions: [{ id: "AC-01", outcome: "passed" }] },
      }),
      "verdict-inconsistent",
    );
    expect((error.details as { computed?: string }).computed).toBe("uncovered");
  });

  it("derives uncovered from the approved list, in approved order", async () => {
    const seeded = await seed("rho");
    await closed(seeded);
    const outcome = await validate(seeded, {
      input: { assertions: [{ id: "AC-02", outcome: "passed" }] },
    });
    expect(outcome.validation.status).toBe("uncovered");
    expect(outcome.validation.uncovered).toEqual(["AC-01"]);
    expect(outcome.gatesClosure).toBe(false);
  });

  it("calls a non-zero exit failed", async () => {
    const seeded = await seed("sigma");
    await closed(seeded);
    const outcome = await validate(seeded, { input: { exitCode: 2 } });
    expect(outcome.validation.status).toBe("failed");
    expect(outcome.validation.exitCode).toBe(2);
    expect(outcome.gatesClosure).toBe(false);
  });

  it("calls a missing exit code errored", async () => {
    const seeded = await seed("tau");
    await closed(seeded);
    const outcome = await validate(seeded, { input: { exitCode: null } });
    expect(outcome.validation.status).toBe("errored");
  });

  it("calls a timed-out run timed-out even when the exit code looks fatal", async () => {
    // 被超时杀掉的进程退出码常常是 137；先看退出码会把「我们的期限太短」
    // 记成「被测代码坏了」。
    const seeded = await seed("upsilon");
    await closed(seeded);
    const outcome = await validate(seeded, { input: { timedOut: true, exitCode: 137 } });
    expect(outcome.validation.status).toBe("timed-out");
    expect(outcome.validation.timedOut).toBe(true);
  });

  it("calls a refused run refused and keeps the code", async () => {
    const seeded = await seed("phi");
    await closed(seeded);
    const outcome = await validate(seeded, {
      input: { refusal: "offline-network", refusalDetail: "测试机没有外网" },
    });
    expect(outcome.validation.status).toBe("refused");
    expect(outcome.validation.refusal).toBe("offline-network");
    expect(outcome.validation.refusalDetail).toBe("测试机没有外网");
  });

  it("refuses an unknown refusal code", async () => {
    const seeded = await seed("chi");
    await closed(seeded);
    await expectApiError(
      validate(seeded, { input: { refusal: "because" as never } }),
      "VALIDATION_FAILED",
    );
  });

  it("refuses two conclusions for the same assertion", async () => {
    const seeded = await seed("psi");
    await closed(seeded);
    await expectApiError(
      validate(seeded, {
        input: {
          assertions: [
            { id: "AC-01", outcome: "passed" },
            { id: "AC 01", outcome: "failed" },
            { id: "AC-02", outcome: "passed" },
          ],
        },
      }),
      "VALIDATION_FAILED",
    );
  });

  it("normalises assertion ids before comparing", async () => {
    const seeded = await seed("omega");
    await closed(seeded);
    const outcome = await validate(seeded, {
      input: {
        assertions: [
          { id: "ac-01", outcome: "passed" },
          { id: "AC 02", outcome: "passed" },
        ],
      },
    });
    expect(outcome.validation.status).toBe("passed");
    expect(outcome.validation.assertions.map((entry) => entry.id)).toEqual(["AC-01", "AC-02"]);
  });

  it("orders assertion rows by the approved list, not by arrival", async () => {
    const seeded = await seed("alpha2");
    await closed(seeded);
    const outcome = await validate(seeded, {
      input: {
        assertions: [
          { id: "AC-02", outcome: "passed" },
          { id: "AC-01", outcome: "passed" },
        ],
      },
    });
    const listed = await seeded.pool.query<{ assertion_id: string; position: number }>(
      "SELECT assertion_id, position FROM run_validation_assertions WHERE validation_id = $1 ORDER BY position",
      [outcome.validation.id],
    );
    expect(listed.rows.map((row) => row.assertion_id)).toEqual(["AC-01", "AC-02"]);
  });

  it("keeps the counts consistent with the assertions it stored", async () => {
    const seeded = await seed("beta2");
    await closed(seeded);
    const outcome = await validate(seeded, {
      input: {
        exitCode: 1,
        assertions: [
          { id: "AC-01", outcome: "failed", detail: "少了 3 毫秒" },
          { id: "AC-02", outcome: "missing" },
        ],
      },
    });
    expect(outcome.validation.assertionTotal).toBe(2);
    expect(outcome.validation.assertionFailed).toBe(1);
    expect(outcome.validation.assertionMissing).toBe(1);
    expect(outcome.validation.assertionPassed).toBe(0);
    expect(outcome.validation.assertions[0]?.detail).toBe("少了 3 毫秒");
  });
});

// ---------------------------------------------------------------- 时间窗

describe("the window must make sense", () => {
  it("refuses an end before the beginning", async () => {
    const seeded = await seed("gamma2");
    await closed(seeded);
    await expectRejection(
      validate(seeded, { input: { begunAt: at(120).toISOString(), endedAt: at(110).toISOString() } }),
      "window-inconsistent",
    );
  });

  it("refuses an end in the future beyond the tolerated skew", async () => {
    const seeded = await seed("delta2");
    await closed(seeded);
    await expectRejection(
      validate(seeded, {
        input: { begunAt: at(900).toISOString(), endedAt: at(1000).toISOString() },
      }),
      "window-inconsistent",
    );
  });

  it("derives the duration when it is not given", async () => {
    const seeded = await seed("epsilon2");
    await closed(seeded);
    const outcome = await validate(seeded);
    expect(outcome.validation.durationMs).toBe(10_000);
  });

  it("refuses a non-ISO instant", async () => {
    const seeded = await seed("zeta2");
    await closed(seeded);
    await expectApiError(
      validate(seeded, { input: { begunAt: "yesterday" } }),
      "VALIDATION_FAILED",
    );
  });
});

// ---------------------------------------------------------------- 证据

describe("evidence must be able to speak for this run", () => {
  it("refuses an artifact nobody can find", async () => {
    const seeded = await seed("eta2");
    await closed(seeded);
    await expectRejection(
      validate(seeded, {
        input: {
          evidence: [
            { artifactId: globalThis.crypto.randomUUID(), kind: "log", sha256: "a".repeat(64) },
          ],
        },
      }),
      "evidence-unusable",
    );
  });

  it("refuses an artifact that belongs to another project", async () => {
    const seeded = await seed("theta2");
    await closed(seeded);
    const foreign = await foreignArtifact(seeded);
    await expectRejection(
      validate(seeded, {
        input: { evidence: [{ artifactId: foreign, kind: "report", sha256: "e".repeat(64) }] },
      }),
      "evidence-unusable",
    );
  });

  it("refuses an artifact that is not ready yet", async () => {
    const seeded = await seed("iota2");
    const closure = await closed(seeded);
    await seeded.pool.query(
      "UPDATE artifacts SET state = 'pending', ready_at = NULL WHERE id = $1",
      [closure.report.artifactId],
    );
    await expectRejection(
      validate(seeded, {
        input: {
          evidence: [
            {
              artifactId: closure.report.artifactId,
              kind: "report",
              sha256: closure.report.sha256,
            },
          ],
        },
      }),
      "evidence-unusable",
    );
  });

  it("refuses an artifact whose digest does not match the claim", async () => {
    const seeded = await seed("kappa2");
    const closure = await closed(seeded);
    await expectRejection(
      validate(seeded, {
        input: {
          evidence: [
            { artifactId: closure.report.artifactId, kind: "report", sha256: "9".repeat(64) },
          ],
        },
      }),
      "evidence-unusable",
    );
  });

  it("refuses an artifact whose length does not match the claim", async () => {
    const seeded = await seed("lambda2");
    const closure = await closed(seeded);
    await expectRejection(
      validate(seeded, {
        input: {
          evidence: [
            {
              artifactId: closure.report.artifactId,
              kind: "report",
              sha256: closure.report.sha256,
              byteSize: 999_999,
            },
          ],
        },
      }),
      "evidence-unusable",
    );
  });

  it("accepts a log artifact uploaded by the same run", async () => {
    const seeded = await seed("mu2");
    const closure = await closed(seeded);
    const log = new TextEncoder().encode("ASSERT AC-01 passed\nASSERT AC-02 passed\n");
    const logSha = await sha256Hex(log);
    const outcome = await validate(seeded, {
      input: {
        evidence: [
          {
            artifactId: closure.report.artifactId,
            kind: "report",
            sha256: closure.report.sha256,
          },
        ],
        logSha256: logSha,
        logBytes: log.byteLength,
      },
    });
    expect(outcome.validation.logSha256).toBe(logSha);
    expect(outcome.validation.logBytes).toBe(log.byteLength);
    expect(outcome.validation.evidence).toHaveLength(1);
  });

  it("refuses half a log reference", async () => {
    const seeded = await seed("nu2");
    await closed(seeded);
    await expectApiError(
      validate(seeded, { input: { logSha256: "a".repeat(64) } }),
      "VALIDATION_FAILED",
    );
  });
});

// ---------------------------------------------------------------- 幂等

describe("the same test run is one row", () => {
  it("replays an identical report instead of writing a second row", async () => {
    const seeded = await seed("xi2");
    await closed(seeded);
    const first = await validate(seeded);
    const second = await validate(seeded, { when: at(200) });
    expect(second.replayed).toBe(true);
    expect(second.validation.id).toBe(first.validation.id);
    expect(await rows(seeded.pool, seeded.runId)).toBe(1);
  });

  it("replays even when the clocks moved, because they always do", async () => {
    const seeded = await seed("omicron2");
    await closed(seeded);
    const first = await validate(seeded);
    const second = await validate(seeded, {
      input: {
        begunAt: at(91).toISOString(),
        endedAt: at(101).toISOString(),
        durationMs: 10_000,
        note: "重发时补了一句备注",
      },
    });
    // 备注与时钟都不参与指纹：它们是同一份结果的不同叙述，不是不同结果。
    expect(second.replayed).toBe(true);
    expect(second.validation.id).toBe(first.validation.id);
  });

  it("conflicts when the same test run carries a different verdict", async () => {
    const seeded = await seed("pi2");
    await closed(seeded);
    await validate(seeded);
    const error = await expectRejection(
      validate(seeded, { input: { exitCode: 3 } }),
      "validation-conflict",
    );
    expect((error.details as { testRunId?: string }).testRunId).toBe("tr-0001");
    expect(await rows(seeded.pool, seeded.runId)).toBe(1);
  });

  it("keeps two different test runs side by side", async () => {
    const seeded = await seed("rho2");
    await closed(seeded);
    const first = await validate(seeded, { input: { testRunId: "tr-0001" } });
    const second = await validate(seeded, {
      input: { testRunId: "tr-0002" },
      when: at(200),
    });
    expect(second.validation.id).not.toBe(first.validation.id);
    expect(await rows(seeded.pool, seeded.runId)).toBe(2);
  });

  it("refuses a test run id with characters that would break a query", async () => {
    const seeded = await seed("sigma2");
    await closed(seeded);
    await expectApiError(
      validate(seeded, { input: { testRunId: "tr 0001/../x" } }),
      "VALIDATION_FAILED",
    );
  });
});

// ---------------------------------------------------------------- 失败也是资产

describe("a red record is an asset, not a mess", () => {
  it("stores a failed run and says which criteria went red", async () => {
    const seeded = await seed("tau2");
    await closed(seeded);
    const outcome = await validate(seeded, {
      input: {
        exitCode: 1,
        assertions: [
          { id: "AC-01", outcome: "failed", detail: "少了 3 毫秒" },
          { id: "AC-02", outcome: "passed" },
        ],
      },
    });
    expect(outcome.validation.status).toBe("failed");
    expect(outcome.gatesClosure).toBe(false);
    const red = await failedAssertionsFor(seeded.pool, seeded.projectId, SHA_CANDIDATE);
    expect(red).toEqual(["AC-01"]);
  });

  it("keeps the history of a candidate that failed then passed", async () => {
    const seeded = await seed("upsilon2");
    await closed(seeded);
    await validate(seeded, {
      input: { testRunId: "tr-red", exitCode: 1 },
    });
    const green = await validate(seeded, { input: { testRunId: "tr-green" }, when: at(200) });
    expect(green.validation.status).toBe("passed");
    expect(await rows(seeded.pool, seeded.runId)).toBe(2);
    const latest = await latestValidationForCandidate(seeded.pool, seeded.projectId, SHA_CANDIDATE);
    expect(latest?.status).toBe("passed");
    expect(latest?.testRunId).toBe("tr-green");
  });

  it("does not count a red record as passing the work order", async () => {
    const seeded = await seed("phi2");
    await closed(seeded);
    await validate(seeded, { input: { exitCode: 1 } });
    expect(await hasPassingValidation(seeded.pool, seeded.design.id)).toBe(false);
  });

  it("counts a green record as passing the work order", async () => {
    const seeded = await seed("chi2");
    await closed(seeded);
    await validate(seeded);
    expect(await hasPassingValidation(seeded.pool, seeded.design.id)).toBe(true);
  });
});

// ---------------------------------------------------------------- 读

describe("reading back", () => {
  it("returns the newest record for a run", async () => {
    const seeded = await seed("psi2");
    await closed(seeded);
    const outcome = await validate(seeded);
    const read = await readValidation(deps(seeded.pool), dave, seeded.runId);
    expect(read?.id).toBe(outcome.validation.id);
  });

  it("returns null when nothing was recorded yet", async () => {
    const seeded = await seed("omega2");
    await closed(seeded);
    expect(await readValidation(deps(seeded.pool), dave, seeded.runId)).toBeNull();
  });

  it("hides the record from someone outside the project", async () => {
    const seeded = await seed("alpha3");
    await closed(seeded);
    await validate(seeded);
    await expectApiError(readValidation(deps(seeded.pool), outsider, seeded.runId), "NOT_FOUND");
  });

  it("lists history newest first", async () => {
    const seeded = await seed("beta3");
    await closed(seeded);
    await validate(seeded, { input: { testRunId: "tr-a" } });
    await validate(seeded, { input: { testRunId: "tr-b" }, when: at(300) });
    const listed = await listValidations(deps(seeded.pool), dave, seeded.projectId, seeded.design.id);
    expect(listed).toHaveLength(2);
    expect(listed[0]?.testRunId).toBe("tr-b");
  });

  it("filters by candidate", async () => {
    const seeded = await seed("gamma3");
    await closed(seeded);
    await validate(seeded);
    const hit = await listValidations(deps(seeded.pool), dave, seeded.projectId, seeded.design.id, {
      candidateSha: SHA_CANDIDATE,
    });
    const miss = await listValidations(deps(seeded.pool), dave, seeded.projectId, seeded.design.id, {
      candidateSha: SHA_OTHER,
    });
    expect(hit).toHaveLength(1);
    expect(miss).toHaveLength(0);
  });

  it("clamps the page size instead of trusting it", async () => {
    const seeded = await seed("delta3");
    await closed(seeded);
    await validate(seeded);
    const listed = await listValidations(deps(seeded.pool), dave, seeded.projectId, seeded.design.id, {
      limit: 10_000,
    });
    expect(listed).toHaveLength(1);
    await expectApiError(
      listValidations(deps(seeded.pool), dave, seeded.projectId, seeded.design.id, { limit: 0 }),
      "VALIDATION_FAILED",
    );
  });
});

// ---------------------------------------------------------------- 时间线

describe("the timeline says a record landed", () => {
  it("appends one event per new record, and none for a replay", async () => {
    const seeded = await seed("epsilon3");
    await closed(seeded);
    await validate(seeded);
    await validate(seeded);
    const events = await seeded.pool.query<{ summary: Record<string, unknown> }>(
      "SELECT summary FROM project_events WHERE type = $1 AND resource_id = $2",
      [RUN_VALIDATION_EVENT, seeded.runId],
    );
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0]?.summary["candidateSha"]).toBe(SHA_CANDIDATE);
    expect(events.rows[0]?.summary["status"]).toBe("passed");
  });

  it("keeps the summary flat, as the timeline requires", async () => {
    const seeded = await seed("zeta3");
    await closed(seeded);
    await validate(seeded);
    const events = await seeded.pool.query<{ summary: Record<string, unknown> }>(
      "SELECT summary FROM project_events WHERE type = $1 AND resource_id = $2",
      [RUN_VALIDATION_EVENT, seeded.runId],
    );
    for (const value of Object.values(events.rows[0]?.summary ?? {})) {
      expect(["string", "number", "boolean"]).toContain(typeof value);
    }
  });
});

// ---------------------------------------------------------------- 库层影子约束

describe("the database is the shadow of the function", () => {
  it("refuses a pass that exits non-zero, even on a direct UPDATE", async () => {
    const seeded = await seed("eta3");
    await closed(seeded);
    const outcome = await validate(seeded);
    await expect(
      seeded.pool.query("UPDATE run_validation_runs SET exit_code = 1 WHERE id = $1", [
        outcome.validation.id,
      ]),
    ).rejects.toThrow(/passed_exits_zero/);
  });

  it("refuses a timed-out record whose flag is false", async () => {
    const seeded = await seed("theta3");
    await closed(seeded);
    const outcome = await validate(seeded);
    await expect(
      seeded.pool.query("UPDATE run_validation_runs SET timed_out = true WHERE id = $1", [
        outcome.validation.id,
      ]),
    ).rejects.toThrow(/timed_out_consistent|passed_exits_zero/);
  });

  it("refuses a passed record that still has uncovered assertions", async () => {
    const seeded = await seed("iota3");
    await closed(seeded);
    const outcome = await validate(seeded);
    await expect(
      seeded.pool.query(`UPDATE run_validation_runs SET uncovered = '["AC-09"]'::jsonb WHERE id = $1`, [
        outcome.validation.id,
      ]),
    ).rejects.toThrow(/passed_covers_required/);
  });

  it("refuses a second row for the same test run", async () => {
    const seeded = await seed("kappa3");
    await closed(seeded);
    const outcome = await validate(seeded);
    const copy = await seeded.pool.query<Record<string, unknown>>(
      "SELECT * FROM run_validation_runs WHERE id = $1",
      [outcome.validation.id],
    );
    expect(copy.rows).toHaveLength(1);
    await expect(
      seeded.pool.query(
        `INSERT INTO run_validation_assertions
           (id, project_id, validation_id, assertion_id, outcome, detail, position)
         VALUES ($1,$2,$3,'AC-01','passed',NULL,9)`,
        [globalThis.crypto.randomUUID(), seeded.projectId, outcome.validation.id],
      ),
    ).rejects.toThrow(/run_validation_assertions_identity/);
  });
});

// ---------------------------------------------------------------- 与契约互通

describe("the record speaks the contract's shape", () => {
  it("converts back into a VerificationRecord", async () => {
    const seeded = await seed("lambda3");
    await closed(seeded);
    const outcome = await validate(seeded, {
      input: { assertions: [{ id: "AC-01", outcome: "passed" }, { id: "AC-02", outcome: "passed" }] },
    });
    const record = toVerificationRecord(outcome.validation);
    expect(record.status).toBe("passed");
    expect(record.candidateSha).toBe(SHA_CANDIDATE);
    expect(record.assertions).toHaveLength(2);
  });

  it("refuses to convert a record with no base sha", async () => {
    const seeded = await seed("mu3");
    await closed(seeded);
    const outcome = await validate(seeded, { input: { baseSha: null } });
    expect(() => toVerificationRecord(outcome.validation)).toThrow();
  });
});
