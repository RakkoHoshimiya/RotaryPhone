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
import { createPackage } from "@rotaryphone/api/packages/draft";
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
  type ClosureReport,
  type EvidenceItem,
  type FinalizeInput,
} from "@rotaryphone/api/reporting/finalize";
import {
  CANDIDATE_EVIDENCE_EVENT,
  verifyCandidateEvidence,
  type CandidateEvidenceDeps,
  type CandidateEvidenceRecord,
  type CandidateRebuilder,
  type RebuildRequest,
  type RebuildResult,
} from "@rotaryphone/api/quality/candidate-evidence";
import {
  recordValidation,
  type LatestValidation,
  type RecordValidationInput,
  type ValidationDeps,
  type ValidationRecord,
} from "@rotaryphone/api/quality/validation-receive";
import {
  DECISION_EVENTS,
  DECISION_TARGETS,
  DEFAULT_REVIEW_PAGE_SIZE,
  DELIVERY_REVIEWED_EVENT,
  MAX_BLOCKER_DETAIL_LENGTH,
  MAX_REVIEW_PAGE_SIZE,
  MAX_REVIEW_REASON_LENGTH,
  REVIEW_BLOCKERS,
  REVIEW_DECISIONS,
  REVIEW_FINDINGS,
  REVIEW_PERMISSION,
  REVIEW_READ_PERMISSION,
  REVIEWER_KIND,
  countReviews,
  hasAcceptedReview,
  judgeGate,
  latestReview,
  listReviews,
  readReview,
  reviewWorkOrder,
  type DeliveryReview,
  type GateInput,
  type ReviewDeps,
  type SignatureFact,
  type SignatureLookup,
} from "@rotaryphone/api/quality/review-order";
import { capabilities } from "@rotaryphone/contracts";

/**
 * 审核工单交付与测试结果。
 *
 * 三条单独验收各自对应一种「不该被判通过却很容易被判通过」的场面：
 *
 *  1. **无候选或旧证据退不进 done**——工单没有候选证据、结单摘要对不上、
 *     版本已经往后走了，都只能退或挂起，不能通过。
 *  2. **开发候选可交独立测试**——开发门的「候选可还原」只认 RP-V01 校验过的
 *     证据；校验通过之后这张单才允许进 done。
 *  3. **测试失败留证据并挂起**——测试门只认 RP-V04 的验证记录，红的就是红的，
 *     失败本身就是证据，返工时 W13 能按那条记录界定范围。
 *
 * 另外钉住四件事：
 *  - 门判定是纯函数：给定四份输入就能说清「为什么不能通过」，不需要数据库；
 *  - 同一版本只审一次：同结论同摘要回放，异结论冲突，后到的不覆盖先到的；
 *  - 审核是人做的判断：服务身份（包括 runner）连入口都进不去；
 *  - 库层约束真的在：`pass` 带阻塞、验收单 pass 缺签署都被数据库拒。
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
      `RP-V03 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

let schemaCounter = 0;
const cleanup: Array<{ pool: Pool; root?: string }> = [];

async function freshSchema(max = 6): Promise<{ pool: Pool }> {
  const schema = `rp_v03_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max });
  await migrate(pool, await readMigrationFiles());
  return { pool };
}

afterAll(async () => {
  await admin.end();
});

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
  // 验收条件同时出现在工单的 criteria 里——发布交付包时要求覆盖。
  requiredAssertions: ["AC-01", "AC-02"],
  auxiliaryCommands: [],
};

const OBSERVED_PATH = "apps/api/src/quality/review-order.ts";

/**
 * 一个已经能派工的世界：项目、功能、两份已批准文档、验证配置、实例、仓库基线。
 *
 * 工单本身由调用方按需创建——同一张世界里可以开设计单、开发单、测试单、
 * 验收单，然后只派工其中的一张。
 */
interface World {
  pool: Pool;
  projectId: string;
  featureId: string;
  artifactRoot: string;
}

async function setup(label = "alpha"): Promise<World> {
  const { pool } = await freshSchema();
  const artifactRoot = await mkdtemp(join(tmpdir(), "rp-v03-artifacts-"));
  cleanup.push({ pool, root: artifactRoot });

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

  for (const [kind, suffix] of [
    ["requirement", "req"],
    ["plan", "plan"],
  ] as const) {
    const doc = await createDocument({ pool }, bob, project.id, {
      scope: "feature",
      kind,
      featureId: feature.id,
      title: `${kind} 文档`,
      body: `# ${kind}\n\n内容。\n`,
      commandKey: `doc-${suffix}`,
    });
    await reviewRevision({ pool }, bob, project.id, doc.id, 1, {
      action: "submit",
      expectedVersion: 1,
      commandKey: `submit-${suffix}`,
    });
    await reviewRevision({ pool }, alice, project.id, doc.id, 1, {
      action: "approve",
      expectedVersion: 1,
      commandKey: `approve-${suffix}`,
    });
  }

  await setVerificationProfile({ pool }, alice, project.id, PROFILE);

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

  return { pool, projectId: project.id, featureId: feature.id, artifactRoot };
}

interface Created {
  world: World;
  order: WorkOrder;
}

async function makeOrder(
  world: World,
  type: WorkOrder["type"],
  overrides: {
    title?: string;
    criteria?: string[];
    deliverables?: string[];
    mode?: WorkOrder["mode"];
  } = {},
): Promise<Created> {
  const order = await createWorkOrder({ pool: world.pool }, alice, world.projectId, {
    type,
    title: overrides.title ?? `${type} 单`,
    goal: `完成 ${type} 阶段`,
    scope: `${type} 的范围`,
    deliverables: overrides.deliverables ?? ["交付说明", "AC-01 通过", "AC-02 通过"],
    criteria: overrides.criteria ?? ["AC-01", "AC-02"],
    featureId: world.featureId,
    ...(overrides.mode === undefined ? {} : { mode: overrides.mode }),
    commandKey: `wo-${type}-${schemaCounter}-${Math.random().toString(36).slice(2, 8)}`,
  });
  return { world, order };
}

/** 把这一张（或这几张）工单打包发布，然后只派工 `target`。 */
async function publishAndDispatch(
  world: World,
  orders: WorkOrder[],
  target: WorkOrder,
  kind: "planning" | "delivery" = "planning",
  options: { alreadyPublished?: boolean } = {},
): Promise<Running> {
  if (options.alreadyPublished !== true) {
    const pkg = await createPackage({ pool: world.pool }, alice, world.projectId, {
      featureId: world.featureId,
      kind,
      workOrderIds: orders.map((item) => item.id),
      commandKey: `pkg-${kind}-${schemaCounter}-${Math.random().toString(36).slice(2, 8)}`,
    });
    await publishPackage({ pool: world.pool }, alice, world.projectId, pkg.id, {
      commandKey: `pub-${pkg.id.slice(0, 8)}`,
    });
  }

  const before = await readOrderRow(world.pool, target.id);
  const instances = await world.pool.query<{ id: string }>(
    "SELECT id FROM harness_instances WHERE kind = 'codex' LIMIT 1",
  );
  const instanceId = instances.rows[0]?.id;
  if (instanceId === undefined) throw new Error("no harness instance");
  await selectHarness({ pool: world.pool, admins: ADMINS }, alice, world.projectId, target.id, {
    instanceId,
    expectedVersion: before.version,
    commandKey: `pick-${target.id.slice(0, 8)}`,
  });

  const after = await readOrderRow(world.pool, target.id);
  const dispatched = await dispatchWorkOrder({ pool: world.pool }, alice, world.projectId, target.id, {
    expectedVersion: after.version,
    generation: after.generation,
    commandKey: `dispatch-${target.id.slice(0, 8)}`,
  });

  const leased = await claimRun(
    {
      pool: world.pool,
      now: () => T0,
      services: [
        {
          serviceId: runnerA.id,
          projectId: world.projectId,
          permissions: [CLAIM_EXECUTE_PERMISSION, "workOrder.read"],
          enabled: true,
        } satisfies ServiceGrant,
      ],
    },
    runnerA,
    { instances: ["codex-primary"], workerId: "worker-1" },
  );
  if (leased.claim === null) throw new Error(`claim missed: ${leased.reason ?? "unknown"}`);
  const { workerId, fence } = leased.claim;
  await confirmStart({ pool: world.pool, now: () => at(1) }, runnerA, dispatched.runId, {
    workerId,
    fence,
    nativeSessionId: "sess-0001",
    nativeTurnId: "turn-0001",
  });
  return { world, runId: dispatched.runId, workerId, fence, order: target };
}

type Running = { world: World; runId: string; workerId: string; fence: string; order: WorkOrder };

async function readOrderRow(
  pool: Pool,
  workOrderId: string,
): Promise<{ version: number; generation: number; state: string }> {
  const rows = await pool.query<{ version: number; generation: number; state: string }>(
    "SELECT version, generation, state FROM work_orders WHERE id = $1",
    [workOrderId],
  );
  const row = rows.rows[0];
  if (row === undefined) throw new Error(`work order ${workOrderId} vanished`);
  return { version: row.version, generation: row.generation, state: row.state };
}

function artifactDeps(world: World, when: Date = at(15)): Parameters<typeof ingestRunArtifact>[0] {
  return {
    pool: world.pool,
    store: createLocalArtifactStore({ root: world.artifactRoot }),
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
  running: Running,
  kind: ArtifactKind,
  text: string,
  filename = "payload.bin",
): Promise<EvidenceItem> {
  const payload = new TextEncoder().encode(text);
  const sha256 = await sha256Hex(payload);
  const outcome = await ingestRunArtifact(artifactDeps(running.world), runnerA, bytes(text), {
    runId: running.runId,
    sha256,
    byteSize: payload.byteLength,
    kind,
    filename,
    workerId: running.workerId,
    fence: running.fence,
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
    summary: "把审核门接了起来",
    baseSha: SHA_HEAD,
    candidateSha: SHA_CANDIDATE,
    evidence: [],
    claimedPaths: [OBSERVED_PATH],
    observedPaths: [OBSERVED_PATH],
    openIssues: [],
    missing: [],
    ...overrides,
  };
}

/**
 * 走完一次真实结单，工单落到 review。
 *
 * 顺序卡住两件事：制品必须在租约窗口内上传；退出证明必须在结单之前。
 */
async function close(
  running: Running,
  overrides: Partial<FinalizeInput> = {},
  when: Date = at(80),
): Promise<ClosureReport> {
  const bundle = await upload(running, "bundle", "bundle-bytes", "candidate.bundle");
  const report = await upload(running, "report", "report-bytes", "report.json");
  await confirmStop({ pool: running.world.pool, now: () => at(20) }, runnerA, running.runId, {
    jobId: "job-0001",
    status: "exited",
    exitCode: 0,
    source: "native-oci-exit",
    containerId: "container-1",
    workerId: running.workerId,
    fence: running.fence,
  });
  const outcome = await finalizeRun(
    { pool: running.world.pool, now: () => when },
    runnerA,
    running.runId,
    {
      ...finalizeInput({
        workerId: running.workerId,
        fence: running.fence,
        evidence: [bundle, report],
        ...overrides,
      }),
    },
  );
  return outcome.report;
}

/** 没有代码改动的结单：base 与 candidate 相同，附一份报告。 */
async function closeWithoutCode(running: Running, when: Date = at(80)): Promise<ClosureReport> {
  const report = await upload(running, "report", "report-bytes", "report.json");
  await confirmStop({ pool: running.world.pool, now: () => at(20) }, runnerA, running.runId, {
    jobId: "job-0001",
    status: "exited",
    exitCode: 0,
    source: "native-oci-exit",
    containerId: "container-1",
    workerId: running.workerId,
    fence: running.fence,
  });
  const outcome = await finalizeRun(
    { pool: running.world.pool, now: () => when },
    runnerA,
    running.runId,
    {
      ...finalizeInput({
        workerId: running.workerId,
        fence: running.fence,
        baseSha: SHA_HEAD,
        candidateSha: SHA_HEAD,
        noCodeReason: "本单只产出文档与审核记录",
        evidence: [report],
      }),
    },
  );
  return outcome.report;
}

/** 一个永远说「重建成功」的验证器，用来隔离出下游判断对不对。 */
function goodRebuilder(overrides: Partial<RebuildResult> = {}): CandidateRebuilder {
  return {
    async rebuild(request: RebuildRequest): Promise<RebuildResult> {
      return {
        ok: true,
        detail: "重建成功",
        candidateSha: request.candidateSha,
        commitCount: 1,
        changeCount: 1,
        paths: [OBSERVED_PATH],
        ...overrides,
      };
    },
  };
}

function evidenceDeps(world: World, rebuilder?: CandidateRebuilder): CandidateEvidenceDeps {
  return {
    pool: world.pool,
    now: () => at(120),
    ...(rebuilder === undefined ? {} : { rebuilder }),
  };
}

async function verify(
  world: World,
  closureId: string,
  options: { rebuilder?: CandidateRebuilder; who?: Principal; allowedPaths?: readonly string[] } = {},
): Promise<CandidateEvidenceRecord> {
  const outcome = await verifyCandidateEvidence(
    evidenceDeps(world, options.rebuilder ?? goodRebuilder()),
    options.who ?? alice,
    world.projectId,
    {
      closureId,
      ...(options.allowedPaths === undefined ? {} : { allowedPaths: options.allowedPaths }),
    },
  );
  return outcome.evidence;
}

function validationInput(overrides: Partial<RecordValidationInput> = {}): RecordValidationInput {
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
    begunAt: at(130).toISOString(),
    endedAt: at(140).toISOString(),
    assertions: [
      { id: "AC-01", outcome: "passed" },
      { id: "AC-02", outcome: "passed" },
    ],
    evidence: [],
    ...overrides,
  };
}

function validationDeps(pool: Pool, projectId?: string): ValidationDeps {
  // 与 V04 同一原因：`recordValidation` 要求 runner 在目标项目里有授权。
  return projectId === undefined
    ? { pool, now: () => at(150) }
    : {
        pool,
        now: () => at(150),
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
  world: World,
  runId: string,
  overrides: Partial<RecordValidationInput> = {},
): Promise<ValidationRecord> {
  const outcome = await recordValidation(
    validationDeps(world.pool, world.projectId ?? undefined),
    verifier,
    runId,
    validationInput(overrides),
  );
  return outcome.validation;
}

function reviewDeps(
  pool: Pool,
  signatures?: SignatureLookup,
  services: readonly ServiceGrant[] = [],
): ReviewDeps {
  return {
    pool,
    services,
    now: () => at(200),
    ...(signatures === undefined ? {} : { signatures }),
  };
}

async function review(
  world: World,
  workOrderId: string,
  overrides: Partial<Parameters<typeof reviewWorkOrder>[4]> = {},
  options: {
    who?: Principal;
    signatures?: SignatureLookup;
    services?: readonly ServiceGrant[];
    expectedVersion?: number;
  } = {},
): Promise<{
  review: DeliveryReview;
  replayed: boolean;
  workOrderState: string;
  workOrderVersion: number;
}> {
  const rows = await world.pool.query<{ version: number }>(
    "SELECT version FROM work_orders WHERE id = $1",
    [workOrderId],
  );
  const version = rows.rows[0]?.version;
  if (version === undefined) throw new Error(`work order ${workOrderId} vanished`);
  return reviewWorkOrder(
    reviewDeps(world.pool, options.signatures, options.services),
    options.who ?? alice,
    world.projectId,
    workOrderId,
    {
      closureId: "",
      evidenceHash: "",
      expectedVersion: options.expectedVersion ?? version,
      decision: "pass",
      ...overrides,
    },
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

function blockerCodes(error: ApiError): string[] {
  const details = error.details as { blockers?: Array<{ code: string }> } | null;
  return (details?.blockers ?? []).map((item) => item.code);
}

function signaturePort(fact: SignatureFact | null, calls: string[] = []): SignatureLookup {
  return {
    async findSignature(input) {
      calls.push(input.candidateSha ?? "");
      return fact;
    },
  };
}

async function countRows(pool: Pool, workOrderId: string): Promise<number> {
  const rows = await pool.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM delivery_reviews WHERE work_order_id = $1",
    [workOrderId],
  );
  return Number(rows.rows[0]?.count ?? "0");
}

// ---------------------------------------------------------------- 纯函数：门

function gateInput(overrides: Partial<GateInput> = {}): GateInput {
  const base: GateInput = {
    workOrder: {
      type: "development",
      state: "review",
      criteria: ["AC-01"],
      publishedRevision: 1,
    },
    closure: {
      id: "11111111-1111-4111-8111-111111111111",
      attempt: 1,
      outcome: "completed",
      state: "review",
      baseSha: SHA_HEAD,
      candidateSha: SHA_CANDIDATE,
      noCodeReason: null,
      bundleArtifactId: "22222222-2222-4222-8222-222222222222",
      reportArtifactId: "33333333-3333-4333-8333-333333333333",
      claimedPaths: [OBSERVED_PATH],
      observedPaths: [OBSERVED_PATH],
      pathDiscrepancy: { confirmed: [OBSERVED_PATH], claimedOnly: [], observedOnly: [] },
      openIssues: [],
      missing: [],
      implementationSummary: { summary: "改了审核" },
      evidence: [],
      verification: {},
    } as GateInput["closure"],
    candidate: {
      fingerprint: "f".repeat(64),
      schema: 1,
      projectId: "44444444-4444-4444-8444-444444444444",
      workOrderId: "55555555-5555-4555-8555-555555555555",
      closureId: "11111111-1111-4111-8111-111111111111",
      runId: "66666666-6666-4666-8666-666666666666",
      attempt: 1,
      state: "verified",
      refusal: null,
      detail: "重建成功",
      baseSha: SHA_HEAD,
      candidateSha: SHA_CANDIDATE,
      packageRevision: 1,
      bundleArtifactId: "22222222-2222-4222-8222-222222222222",
      bundleSha256: "b".repeat(64),
      rebuildCommitCount: 1,
      rebuildChangeCount: 1,
      pathCount: 1,
      pathsSha256: "p".repeat(64),
      evidenceCount: 2,
      evidenceSha256: "e".repeat(64),
      verifierId: alice.id,
      note: null,
      verifiedAt: at(120).toISOString(),
    },
    validation: null,
    signature: null,
    reviewedCandidate: null,
    currentVersion: 3,
    expectedVersion: 3,
    closureHashMatches: true,
  };
  return { ...base, ...overrides };
}

describe("the vocabulary", () => {
  it("knows three decisions and no fourth", () => {
    expect([...REVIEW_DECISIONS]).toEqual(["pass", "return", "block"]);
  });

  it("maps every decision to an event and a landing state the state machine agrees with", () => {
    expect(DECISION_EVENTS).toEqual({ pass: "approve", return: "rework", block: "reject" });
    expect(DECISION_TARGETS).toEqual({ pass: "done", return: "ready", block: "blocked" });
  });

  it("asks for workOrder.review rather than workOrder.write", () => {
    expect(REVIEW_PERMISSION).toBe("workOrder.review");
    expect(REVIEW_READ_PERMISSION).toBe("workOrder.read");
    expect(REVIEWER_KIND).toBe("human");
  });

  it("keeps the review event on the dotted timeline namespace", () => {
    expect(DELIVERY_REVIEWED_EVENT).toMatch(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
  });

  it("names every blocker exactly once", () => {
    expect(new Set(REVIEW_BLOCKERS).size).toBe(REVIEW_BLOCKERS.length);
    for (const code of [
      "closure-hash-mismatch",
      "closure-not-reviewable",
      "stale-order-version",
      "criteria-missing",
      "candidate-missing",
      "evidence-unverified",
      "validation-missing",
      "validation-failed",
      "signature-missing",
    ]) {
      expect(REVIEW_BLOCKERS).toContain(code);
    }
  });

  it("keeps observations out of the blocker list", () => {
    expect(new Set(REVIEW_FINDINGS).size).toBe(REVIEW_FINDINGS.length);
    for (const code of REVIEW_FINDINGS) {
      expect(REVIEW_BLOCKERS as readonly string[]).not.toContain(code);
    }
  });

  it("bounds the reason more generously than a blocker detail", () => {
    expect(MAX_REVIEW_REASON_LENGTH).toBeGreaterThan(MAX_BLOCKER_DETAIL_LENGTH);
    expect(DEFAULT_REVIEW_PAGE_SIZE).toBeLessThanOrEqual(MAX_REVIEW_PAGE_SIZE);
    expect(MAX_REVIEW_PAGE_SIZE).toBeLessThanOrEqual(100);
  });
});

describe("the evidence itself has to hold up first", () => {
  it("refuses when the summary the reviewer read is no longer the stored one", () => {
    const verdict = judgeGate(gateInput({ closureHashMatches: false }));
    expect(verdict.blockers.map((item) => item.code)).toContain("closure-hash-mismatch");
  });

  it("refuses a closure that never reached review", () => {
    const verdict = judgeGate(
      gateInput({
        closure: { ...gateInput().closure, state: "diagnostic" },
      }),
    );
    expect(verdict.blockers.map((item) => item.code)).toContain("closure-not-reviewable");
  });

  it("refuses a run that reported its own failure", () => {
    const verdict = judgeGate(
      gateInput({
        closure: {
          ...gateInput().closure,
          outcome: "failed",
          missing: ["summary"],
        },
      }),
    );
    const codes = verdict.blockers.map((item) => item.code);
    expect(codes).toContain("closure-failed");
  });

  it("refuses an order with no published plan to judge against", () => {
    const verdict = judgeGate(
      gateInput({
        workOrder: { ...gateInput().workOrder, publishedRevision: null },
      }),
    );
    expect(verdict.blockers.map((item) => item.code)).toContain("no-work-order-revision");
  });

  it("refuses a judgement made against an older version of the order", () => {
    const verdict = judgeGate(gateInput({ expectedVersion: 2, currentVersion: 4 }));
    expect(verdict.blockers.map((item) => item.code)).toContain("stale-order-version");
  });

  it("says out loud when a round produced no commit, without refusing it", () => {
    const verdict = judgeGate(
      gateInput({
        workOrder: { ...gateInput().workOrder, type: "design" },
        closure: {
          ...gateInput().closure,
          candidateSha: SHA_HEAD,
          noCodeReason: "本单只产出设计文档",
          observedPaths: [],
          pathDiscrepancy: { confirmed: [], claimedOnly: [], observedOnly: [] },
        },
      }),
    );
    expect(verdict.blockers).toHaveLength(0);
    expect(verdict.findings.map((item) => item.code)).toContain("no-code-change");
  });

  it("reports path drift as something to read, not something to refuse", () => {
    const verdict = judgeGate(
      gateInput({
        closure: {
          ...gateInput().closure,
          pathDiscrepancy: {
            confirmed: [],
            claimedOnly: ["apps/api/src/old.ts"],
            observedOnly: ["apps/api/src/new.ts"],
          },
        },
      }),
    );
    expect(verdict.blockers).toHaveLength(0);
    const codes = verdict.findings.map((item) => item.code);
    expect(codes).toContain("claimed-only-paths");
    expect(codes).toContain("observed-only-paths");
  });

  it("lets a design round through when it named its criteria", () => {
    const verdict = judgeGate(
      gateInput({
        workOrder: { ...gateInput().workOrder, type: "design", criteria: ["AC-01"] },
        closure: {
          ...gateInput().closure,
          candidateSha: null,
          observedPaths: [],
          implementationSummary: null,
          pathDiscrepancy: { confirmed: [], claimedOnly: [], observedOnly: [] },
        },
      }),
    );
    expect(verdict.blockers).toHaveLength(0);
  });

  it("stops a design round that named none", () => {
    const verdict = judgeGate(
      gateInput({
        workOrder: { ...gateInput().workOrder, type: "design", criteria: [] },
      }),
    );
    expect(verdict.blockers.map((item) => item.code)).toContain("criteria-missing");
  });
});

describe("the development gate wants a candidate somebody else could check", () => {
  it("refuses a closure that claims work but has no candidate", () => {
    const verdict = judgeGate(
      gateInput({
        closure: { ...gateInput().closure, candidateSha: null },
      }),
    );
    expect(verdict.blockers.map((item) => item.code)).toContain("candidate-missing");
  });

  it("refuses a candidate nobody rebuilt in the trusted directory", () => {
    const verdict = judgeGate(gateInput({ candidate: null }));
    const blocker = verdict.blockers.find((item) => item.code === "evidence-unverified");
    expect(blocker).toBeDefined();
    expect(blocker?.detail).toContain("受信重建");
  });

  it("refuses when the verified candidate is a different commit", () => {
    const candidate = { ...gateInput().candidate!, candidateSha: SHA_OTHER };
    const verdict = judgeGate(gateInput({ candidate }));
    const blocker = verdict.blockers.find((item) => item.code === "evidence-unverified");
    expect(blocker?.detail).toContain(SHA_OTHER.slice(0, 8));
  });

  it("refuses a closure with no observed paths", () => {
    const verdict = judgeGate(
      gateInput({
        closure: {
          ...gateInput().closure,
          observedPaths: [],
          pathDiscrepancy: { confirmed: [], claimedOnly: [OBSERVED_PATH], observedOnly: [] },
        },
      }),
    );
    expect(verdict.blockers.map((item) => item.code)).toContain("paths-missing");
  });

  it("refuses a closure with no implementation summary", () => {
    const verdict = judgeGate(
      gateInput({
        closure: { ...gateInput().closure, implementationSummary: null },
      }),
    );
    expect(verdict.blockers.map((item) => item.code)).toContain(
      "implementation-summary-missing",
    );
  });

  it("refuses while the closure still lists open issues", () => {
    const verdict = judgeGate(
      gateInput({
        closure: { ...gateInput().closure, openIssues: ["迁移还没写"] },
      }),
    );
    const blocker = verdict.blockers.find((item) => item.code === "open-issues");
    expect(blocker?.detail).toContain("1 项");
  });

  it("refuses while the result declaration is missing pieces", () => {
    const verdict = judgeGate(
      gateInput({
        closure: { ...gateInput().closure, missing: ["implementationSummary"] },
      }),
    );
    expect(verdict.blockers.map((item) => item.code)).toContain("result-missing");
  });

  it("lets a fully evidenced development round through", () => {
    expect(judgeGate(gateInput()).blockers).toHaveLength(0);
  });
});

describe("the test gate only believes the trusted verifier", () => {
  const passed: LatestValidation = {
    validationId: "77777777-7777-4777-8777-777777777777",
    candidateSha: SHA_CANDIDATE,
    status: "passed",
    testRunId: "tr-0001",
    recordedAt: at(150).toISOString(),
    profileRev: 1,
  };

  it("refuses when nobody named the candidate under test", () => {
    const verdict = judgeGate(
      gateInput({
        workOrder: { ...gateInput().workOrder, type: "test" },
        reviewedCandidate: null,
      }),
    );
    expect(verdict.blockers.map((item) => item.code)).toContain("candidate-missing");
  });

  it("refuses when there is no verification record at all", () => {
    const verdict = judgeGate(
      gateInput({
        workOrder: { ...gateInput().workOrder, type: "test" },
        reviewedCandidate: SHA_CANDIDATE,
      }),
    );
    const blocker = verdict.blockers.find((item) => item.code === "validation-missing");
    expect(blocker?.detail).toContain("受信验证器");
  });

  it("refuses a record that answers about another candidate", () => {
    const verdict = judgeGate(
      gateInput({
        workOrder: { ...gateInput().workOrder, type: "test" },
        reviewedCandidate: SHA_CANDIDATE,
        validation: { ...passed, candidateSha: SHA_OTHER },
      }),
    );
    expect(verdict.blockers.map((item) => item.code)).toContain("validation-stale");
  });

  it("refuses an uncovered run: not executed is not passed", () => {
    const verdict = judgeGate(
      gateInput({
        workOrder: { ...gateInput().workOrder, type: "test" },
        reviewedCandidate: SHA_CANDIDATE,
        validation: { ...passed, status: "uncovered" },
      }),
    );
    expect(verdict.blockers.map((item) => item.code)).toContain("validation-uncovered");
  });

  it("refuses every failing verdict, timeout included", () => {
    const statuses: LatestValidation["status"][] = ["failed", "errored", "timed-out", "refused"];
    for (const status of statuses) {
      const verdict = judgeGate(
        gateInput({
          workOrder: { ...gateInput().workOrder, type: "test" },
          reviewedCandidate: SHA_CANDIDATE,
          validation: { ...passed, status },
        }),
      );
      expect(verdict.blockers.map((item) => item.code)).toContain("validation-failed");
    }
  });

  it("lets a green record through", () => {
    const verdict = judgeGate(
      gateInput({
        workOrder: { ...gateInput().workOrder, type: "test" },
        reviewedCandidate: SHA_CANDIDATE,
        validation: passed,
      }),
    );
    expect(verdict.blockers).toHaveLength(0);
  });

  it("notes a failed record found on a non-test round without refusing it", () => {
    const verdict = judgeGate(
      gateInput({
        workOrder: { ...gateInput().workOrder, type: "development" },
        validation: { ...passed, status: "failed" },
      }),
    );
    expect(verdict.blockers).toHaveLength(0);
    expect(verdict.findings.map((item) => item.code)).toContain("validation-auxiliary-only");
  });
});

describe("the acceptance gate wants a signature on the same candidate", () => {
  const signature: SignatureFact = {
    signatureId: "88888888-8888-4888-8888-888888888888",
    candidateSha: SHA_CANDIDATE,
    revoked: false,
    signedBy: alice.id,
    signedAt: at(170).toISOString(),
    // 验收门现在按 decision 判定：退回的签署不能当作通过。
    decision: "pass",
  };

  it("refuses without a signature", () => {
    const verdict = judgeGate(
      gateInput({
        workOrder: { ...gateInput().workOrder, type: "acceptance" },
        reviewedCandidate: SHA_CANDIDATE,
      }),
    );
    const blocker = verdict.blockers.find((item) => item.code === "signature-missing");
    expect(blocker?.detail).toContain("同一候选");
  });

  it("refuses a revoked signature", () => {
    const verdict = judgeGate(
      gateInput({
        workOrder: { ...gateInput().workOrder, type: "acceptance" },
        reviewedCandidate: SHA_CANDIDATE,
        signature: { ...signature, revoked: true },
      }),
    );
    expect(verdict.blockers.map((item) => item.code)).toContain("signature-revoked");
  });

  it("refuses a signature whose decision was reject", () => {
    // 退回签署和通过签署此前在门里长得一模一样：`SignatureFact` 不带 decision，
    // 于是签一次退回，反而把验收单送进了 done。
    const verdict = judgeGate(
      gateInput({
        workOrder: { ...gateInput().workOrder, type: "acceptance" },
        reviewedCandidate: SHA_CANDIDATE,
        signature: { ...signature, decision: "reject" },
      }),
    );
    expect(verdict.blockers.map((item) => item.code)).toContain("signature-rejected");
  });

  it("accepts a conditional signature", () => {
    const verdict = judgeGate(
      gateInput({
        workOrder: { ...gateInput().workOrder, type: "acceptance" },
        reviewedCandidate: SHA_CANDIDATE,
        signature: { ...signature, decision: "conditional" },
      }),
    );
    expect(verdict.blockers.map((item) => item.code)).not.toContain("signature-rejected");
  });

  it("refuses a signature on another commit", () => {
    const verdict = judgeGate(
      gateInput({
        workOrder: { ...gateInput().workOrder, type: "acceptance" },
        reviewedCandidate: SHA_CANDIDATE,
        signature: { ...signature, candidateSha: SHA_OTHER },
      }),
    );
    expect(verdict.blockers.map((item) => item.code)).toContain("signature-candidate-mismatch");
  });

  it("lets a signed acceptance through", () => {
    const verdict = judgeGate(
      gateInput({
        workOrder: { ...gateInput().workOrder, type: "acceptance" },
        reviewedCandidate: SHA_CANDIDATE,
        signature,
      }),
    );
    expect(verdict.blockers).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- 端到端

describe("only a reviewer can judge", () => {
  it("refuses a service identity before it even reads the order", async () => {
    const world = await setup("who");
    const { order } = await makeOrder(world, "design");
    const running = await publishAndDispatch(world, [order], order);
    const closure = await close(running);
    // 没授权时连项目都看不见（服务分支的 NOT_FOUND 不泄漏存在性）。
    await expectApiError(
      review(world, order.id, { closureId: closure.id, evidenceHash: closure.contentHash }, {
        who: runnerA,
      }),
      "NOT_FOUND",
    );

    // 授权齐全也过不去：审核在 HUMAN_ONLY 名单里。
    const error = await expectApiError(
      review(world, order.id, { closureId: closure.id, evidenceHash: closure.contentHash }, {
        who: runnerA,
        services: [
          {
            serviceId: runnerA.id,
            projectId: world.projectId,
            permissions: ["workOrder.review", "workOrder.read"],
            enabled: true,
          },
        ],
      }),
      "FORBIDDEN",
    );
    expect(error.message).toContain("服务身份");
  });

  it("refuses someone outside the project", async () => {
    const world = await setup("outsider");
    const { order } = await makeOrder(world, "design");
    const running = await publishAndDispatch(world, [order], order);
    const closure = await close(running);
    await expectApiError(
      review(world, order.id, { closureId: closure.id, evidenceHash: closure.contentHash }, {
        who: outsider,
      }),
      "NOT_FOUND",
    );
  });

  it("refuses a viewer: reading the plan is not reviewing it", async () => {
    const world = await setup("viewer");
    const { order } = await makeOrder(world, "design");
    const running = await publishAndDispatch(world, [order], order);
    const closure = await close(running);
    await expectApiError(
      review(world, order.id, { closureId: closure.id, evidenceHash: closure.contentHash }, {
        who: dave,
      }),
      "FORBIDDEN",
    );
  });
});

describe("the review is pinned to what the reviewer read", () => {
  it("refuses an evidence hash that does not match the stored closure", async () => {
    const world = await setup("hash");
    const { order } = await makeOrder(world, "design");
    const running = await publishAndDispatch(world, [order], order);
    const closure = await close(running);
    const error = await expectApiError(
      review(world, order.id, { closureId: closure.id, evidenceHash: "0".repeat(64) }),
      "CONFLICT",
    );
    expect(blockerCodes(error)).toContain("closure-hash-mismatch");
  });

  it("refuses a closure that belongs to another order", async () => {
    const world = await setup("foreign");
    const first = await makeOrder(world, "design", { title: "第一张", criteria: ["AC-01"] });
    const second = await makeOrder(world, "design", { title: "第二张", criteria: ["AC-01"] });
    const pkg = await createPackage({ pool: world.pool }, alice, world.projectId, {
      featureId: world.featureId,
      kind: "planning",
      workOrderIds: [first.order.id, second.order.id],
      commandKey: "pkg-foreign",
    });
    await publishPackage({ pool: world.pool }, alice, world.projectId, pkg.id, {
      commandKey: "pub-foreign",
    });
    const closures: ClosureReport[] = [];
    for (const created of [first, second]) {
      const running = await publishAndDispatch(world, [], created.order, "planning", {
        alreadyPublished: true,
      });
      closures.push(await closeWithoutCode(running, at(80 + closures.length * 10)));
    }
    // 两张单都在 review，结单是各自那一份；拿第一张的结单去审第二张必须查不到。
    await expectApiError(
      review(world, second.order.id, {
        closureId: closures[0]!.id,
        evidenceHash: closures[0]!.contentHash,
      }),
      "NOT_FOUND",
    );
  });

  it("refuses a stale version before it looks at the gates", async () => {
    const world = await setup("stale");
    const { order } = await makeOrder(world, "design");
    const running = await publishAndDispatch(world, [order], order);
    const closure = await close(running);
    const current = await readOrderRow(world.pool, order.id);
    await expectApiError(
      review(world, order.id, {
        closureId: closure.id,
        evidenceHash: closure.contentHash,
        expectedVersion: current.version - 1,
      }),
      "STALE_VERSION",
    );
  });

  it("refuses an order that is not in review", async () => {
    const world = await setup("notreview");
    const { order } = await makeOrder(world, "design");
    await publishAndDispatch(world, [order], order);
    // 还没结单，工单在 running。
    const current = await readOrderRow(world.pool, order.id);
    const error = await expectApiError(
      review(world, order.id, {
        closureId: "99999999-9999-4999-8999-999999999999",
        evidenceHash: "a".repeat(64),
        expectedVersion: current.version,
      }),
      "CONFLICT",
    );
    expect(error.message).toContain("review");
  });
});

describe("a design round can pass once its criteria are named", () => {
  it("lands the order in done and records who decided", async () => {
    const world = await setup("designok");
    const { order } = await makeOrder(world, "design", { criteria: ["AC-01"] });
    const running = await publishAndDispatch(world, [order], order);
    const closure = await closeWithoutCode(running);

    const outcome = await review(world, order.id, {
      closureId: closure.id,
      evidenceHash: closure.contentHash,
    });

    expect(outcome.review.decision).toBe("pass");
    expect(outcome.review.toState).toBe("done");
    expect(outcome.review.reviewer).toBe(alice.id);
    expect(outcome.review.closureId).toBe(closure.id);
    expect(outcome.review.evidenceHash).toBe(closure.contentHash);
    expect(outcome.review.candidateSha).toBe(SHA_HEAD);
    expect(outcome.workOrderState).toBe("done");
    expect(outcome.replayed).toBe(false);

    const row = await readOrderRow(world.pool, order.id);
    expect(row.state).toBe("done");
    expect(row.version).toBe(outcome.workOrderVersion);
  });

  it("writes a timeline event carrying scalars only", async () => {
    const world = await setup("event");
    const { order } = await makeOrder(world, "design", { criteria: ["AC-01"] });
    const running = await publishAndDispatch(world, [order], order);
    const closure = await closeWithoutCode(running);
    await review(world, order.id, { closureId: closure.id, evidenceHash: closure.contentHash });

    const events = await world.pool.query<{ summary: Record<string, unknown> }>(
      "SELECT summary FROM project_events WHERE type = $1 AND resource_id = $2",
      [DELIVERY_REVIEWED_EVENT, order.id],
    );
    expect(events.rows).toHaveLength(1);
    const summary = events.rows[0]!.summary;
    expect(summary.decision).toBe("pass");
    expect(summary.reviewer).toBe(alice.id);
    for (const value of Object.values(summary)) {
      expect(value === null || typeof value !== "object").toBe(true);
    }
  });

  it("refuses to pass a design round with no criteria", async () => {
    const world = await setup("nocriteria");
    // 建单时 criteria 非空是硬要求，所以先建再改空——模拟历史数据。
    const { order } = await makeOrder(world, "design", { criteria: ["AC-01"] });
    const running = await publishAndDispatch(world, [order], order);
    const closure = await closeWithoutCode(running);
    await world.pool.query("UPDATE work_orders SET criteria = '[]'::jsonb WHERE id = $1", [
      order.id,
    ]);
    const current = await readOrderRow(world.pool, order.id);
    const error = await expectApiError(
      review(world, order.id, {
        closureId: closure.id,
        evidenceHash: closure.contentHash,
        expectedVersion: current.version,
      }),
      "CONFLICT",
    );
    expect(blockerCodes(error)).toContain("criteria-missing");
  });
});

describe("a development round needs a rebuilt candidate", () => {
  it("refuses to pass before the trusted rebuild happened", async () => {
    const world = await setup("devnoproof");
    const { order } = await makeOrder(world, "development");
    const running = await publishAndDispatch(world, [order], order, "delivery");
    const closure = await close(running, {
      implementationSummary: { summary: "接了审核门" },
    });
    const error = await expectApiError(
      review(world, order.id, { closureId: closure.id, evidenceHash: closure.contentHash }),
      "CONFLICT",
    );
    expect(blockerCodes(error)).toContain("evidence-unverified");
  });

  it("passes once RP-V01 verified the candidate", async () => {
    const world = await setup("devok");
    const { order } = await makeOrder(world, "development");
    const running = await publishAndDispatch(world, [order], order, "delivery");
    const closure = await close(running, {
      implementationSummary: { summary: "接了审核门" },
    });
    const evidence = await verify(world, closure.id, { allowedPaths: ["apps/api/src/quality"] });
    expect(evidence.state).toBe("verified");

    const outcome = await review(world, order.id, {
      closureId: closure.id,
      evidenceHash: closure.contentHash,
    });
    expect(outcome.review.decision).toBe("pass");
    expect(outcome.workOrderState).toBe("done");
  });

  it("carries the observation about unclaimed paths without refusing", async () => {
    const world = await setup("devdrift");
    const { order } = await makeOrder(world, "development");
    const running = await publishAndDispatch(world, [order], order, "delivery");
    const closure = await close(running, {
      implementationSummary: { summary: "改了别的文件" },
      claimedPaths: ["apps/api/src/old.ts"],
      observedPaths: [OBSERVED_PATH],
    });
    await verify(world, closure.id);

    const outcome = await review(world, order.id, {
      closureId: closure.id,
      evidenceHash: closure.contentHash,
    });
    expect(outcome.review.decision).toBe("pass");
    const codes = outcome.review.findings.map((item) => item.code);
    expect(codes).toContain("claimed-only-paths");
    expect(codes).toContain("observed-only-paths");
  });
});

describe("a test round only believes the verifier", () => {
  it("refuses to pass without a validation record", async () => {
    const world = await setup("testnone");
    const { order } = await makeOrder(world, "test");
    const running = await publishAndDispatch(world, [order], order, "delivery");
    const closure = await closeWithoutCode(running);
    const error = await expectApiError(
      review(world, order.id, {
        closureId: closure.id,
        evidenceHash: closure.contentHash,
        candidateSha: SHA_CANDIDATE,
      }),
      "CONFLICT",
    );
    expect(blockerCodes(error)).toContain("validation-missing");
  });

  it("passes once the verifier registered a green record for that candidate", async () => {
    const world = await setup("testok");
    const { order } = await makeOrder(world, "test");
    const running = await publishAndDispatch(world, [order], order, "delivery");
    // 测试单自己也产生一次结单，候选就是被测的那一份。
    const closure = await close(running, { implementationSummary: { summary: "跑了验收套件" } });
    await validate(world, running.runId);

    const outcome = await review(world, order.id, {
      closureId: closure.id,
      evidenceHash: closure.contentHash,
      candidateSha: SHA_CANDIDATE,
    });
    expect(outcome.review.decision).toBe("pass");
    expect(outcome.workOrderState).toBe("done");
  });

  it("keeps a failing record as evidence and refuses to pass", async () => {
    const world = await setup("testred");
    const { order } = await makeOrder(world, "test");
    const running = await publishAndDispatch(world, [order], order, "delivery");
    const closure = await close(running, { implementationSummary: { summary: "跑了验收套件" } });
    await validate(world, running.runId, {
      exitCode: 1,
      assertions: [
        { id: "AC-01", outcome: "passed" },
        { id: "AC-02", outcome: "failed", detail: "断言超时" },
      ],
    });

    const error = await expectApiError(
      review(world, order.id, {
        closureId: closure.id,
        evidenceHash: closure.contentHash,
        candidateSha: SHA_CANDIDATE,
      }),
      "CONFLICT",
    );
    expect(blockerCodes(error)).toContain("validation-failed");

    // 「失败本身就是证据」：记录还在，W13 能按条界定返工范围。
    const failures = await world.pool.query<{ assertion_id: string }>(
      `SELECT a.assertion_id
         FROM run_validation_assertions a
         JOIN run_validation_runs r ON r.id = a.validation_id
        WHERE r.work_order_id = $1 AND a.outcome <> 'passed'`,
      [order.id],
    );
    expect(failures.rows.map((row) => row.assertion_id)).toEqual(["AC-02"]);

    // 工单留在 review，等返工或重跑。
    const row = await readOrderRow(world.pool, order.id);
    expect(row.state).toBe("review");
  });

  it("does not borrow a green record from another candidate", async () => {
    const world = await setup("teststale");
    const { order } = await makeOrder(world, "test");
    const running = await publishAndDispatch(world, [order], order, "delivery");
    const closure = await close(running, { implementationSummary: { summary: "跑了验收套件" } });
    await validate(world, running.runId);

    // 另一份候选的绿记录不算这一份的——记录是按候选查的，查不到就是查不到。
    const error = await expectApiError(
      review(world, order.id, {
        closureId: closure.id,
        evidenceHash: closure.contentHash,
        candidateSha: SHA_OTHER,
      }),
      "CONFLICT",
    );
    expect(blockerCodes(error)).toContain("validation-missing");
  });
});

describe("an acceptance round needs a signature from RP-V07", () => {
  it("refuses when no signing port is wired", async () => {
    const world = await setup("acceptnone");
    const { order } = await makeOrder(world, "acceptance");
    const running = await publishAndDispatch(world, [order], order, "delivery");
    const closure = await closeWithoutCode(running);
    const error = await expectApiError(
      review(world, order.id, {
        closureId: closure.id,
        evidenceHash: closure.contentHash,
        candidateSha: SHA_CANDIDATE,
      }),
      "CONFLICT",
    );
    expect(blockerCodes(error)).toContain("signature-missing");
  });

  it("passes when the port says the same candidate was signed", async () => {
    const world = await setup("acceptok");
    const { order } = await makeOrder(world, "acceptance");
    const running = await publishAndDispatch(world, [order], order, "delivery");
    const closure = await closeWithoutCode(running);
    const calls: string[] = [];
    const outcome = await review(
      world,
      order.id,
      {
        closureId: closure.id,
        evidenceHash: closure.contentHash,
        candidateSha: SHA_CANDIDATE,
      },
      {
        signatures: signaturePort(
          {
            signatureId: "88888888-8888-4888-8888-888888888888",
            candidateSha: SHA_CANDIDATE,
            revoked: false,
            signedBy: alice.id,
            signedAt: at(170).toISOString(),
            // 验收门现在按 decision 判定：退回的签署不能当作通过。
            decision: "pass",
          },
          calls,
        ),
      },
    );
    expect(outcome.review.decision).toBe("pass");
    expect(outcome.review.signatureId).toBe("88888888-8888-4888-8888-888888888888");
    expect(calls).toEqual([SHA_CANDIDATE]);
  });

  it("refuses a revoked signature", async () => {
    const world = await setup("acceptrevoked");
    const { order } = await makeOrder(world, "acceptance");
    const running = await publishAndDispatch(world, [order], order, "delivery");
    const closure = await closeWithoutCode(running);
    const error = await expectApiError(
      review(
        world,
        order.id,
        {
          closureId: closure.id,
          evidenceHash: closure.contentHash,
          candidateSha: SHA_CANDIDATE,
        },
        {
          signatures: signaturePort({
            signatureId: "88888888-8888-4888-8888-888888888888",
            candidateSha: SHA_CANDIDATE,
            revoked: true,
            signedBy: alice.id,
            signedAt: at(170).toISOString(),
            // 验收门现在按 decision 判定：退回的签署不能当作通过。
            decision: "pass",
          }),
        },
      ),
      "CONFLICT",
    );
    expect(blockerCodes(error)).toContain("signature-revoked");
  });
});

describe("returning and blocking", () => {
  it("sends a returned order back to ready and requires a reason", async () => {
    const world = await setup("return");
    const { order } = await makeOrder(world, "development");
    const running = await publishAndDispatch(world, [order], order, "delivery");
    const closure = await close(running);

    const withoutReason = await expectApiError(
      review(world, order.id, {
        closureId: closure.id,
        evidenceHash: closure.contentHash,
        decision: "return",
      }),
      "VALIDATION_FAILED",
    );
    expect(withoutReason.details).toMatchObject({ field: "reason" });

    const outcome = await review(world, order.id, {
      closureId: closure.id,
      evidenceHash: closure.contentHash,
      decision: "return",
      reason: "实现说明缺了对照计划的部分",
    });
    expect(outcome.review.decision).toBe("return");
    expect(outcome.workOrderState).toBe("ready");
    // 退回也记下当时的阻塞清单——返工的人要照着它改。
    expect(outcome.review.blockers.map((item) => item.code)).toContain("evidence-unverified");
  });

  it("blocks an order when the work cannot continue as planned", async () => {
    const world = await setup("block");
    const { order } = await makeOrder(world, "development");
    const running = await publishAndDispatch(world, [order], order, "delivery");
    const closure = await close(running);

    const outcome = await review(world, order.id, {
      closureId: closure.id,
      evidenceHash: closure.contentHash,
      decision: "block",
      reason: "已批准的范围变了，需要重新出方案",
    });
    expect(outcome.review.decision).toBe("block");
    expect(outcome.workOrderState).toBe("blocked");
  });
});

describe("one version is judged once", () => {
  it("replays the same decision instead of writing a second row", async () => {
    const world = await setup("replay");
    const { order } = await makeOrder(world, "design", { criteria: ["AC-01"] });
    const running = await publishAndDispatch(world, [order], order);
    const closure = await closeWithoutCode(running);

    const judgedVersion = (await readOrderRow(world.pool, order.id)).version;
    const first = await review(world, order.id, {
      closureId: closure.id,
      evidenceHash: closure.contentHash,
    });
    // 重发必须带同一份 expectedVersion——那才是「同一次请求」。
    const again = await review(world, order.id, {
      closureId: closure.id,
      evidenceHash: closure.contentHash,
      expectedVersion: judgedVersion,
    });
    expect(again.replayed).toBe(true);
    expect(again.review.id).toBe(first.review.id);
    // 回放报的是工单现在的样子，不是当时的样子。
    expect(again.workOrderState).toBe("done");
    expect(await countRows(world.pool, order.id)).toBe(1);
  });

  it("conflicts when a second person decides the same version differently", async () => {
    const world = await setup("conflict");
    const { order } = await makeOrder(world, "design", { criteria: ["AC-01"] });
    const running = await publishAndDispatch(world, [order], order);
    const closure = await closeWithoutCode(running);
    const judgedVersion = (await readOrderRow(world.pool, order.id)).version;
    await review(world, order.id, {
      closureId: closure.id,
      evidenceHash: closure.contentHash,
    });

    // 同一次请求换个结论重发：不许覆盖已写下的判断。
    const error = await expectApiError(
      review(world, order.id, {
        closureId: closure.id,
        evidenceHash: closure.contentHash,
        decision: "return",
        reason: "改主意了",
        expectedVersion: judgedVersion,
      }),
      "CONFLICT",
    );
    expect(error.message).toContain("不同的审核结论");
    expect(await countRows(world.pool, order.id)).toBe(1);
  });

  it("replays an idempotent retry through the command key", async () => {
    const world = await setup("commandkey");
    const { order } = await makeOrder(world, "design", { criteria: ["AC-01"] });
    const running = await publishAndDispatch(world, [order], order);
    const closure = await closeWithoutCode(running);

    const judgedVersion = (await readOrderRow(world.pool, order.id)).version;
    const first = await review(world, order.id, {
      closureId: closure.id,
      evidenceHash: closure.contentHash,
      commandKey: "review-1",
    });
    const again = await review(world, order.id, {
      closureId: closure.id,
      evidenceHash: closure.contentHash,
      commandKey: "review-1",
      expectedVersion: judgedVersion,
    });
    expect(again.replayed).toBe(true);
    expect(again.review.id).toBe(first.review.id);
  });
});

describe("the history is readable", () => {
  it("lists judgements newest first and answers the accepted question separately", async () => {
    const world = await setup("history");
    const { order } = await makeOrder(world, "design", { criteria: ["AC-01"] });
    const running = await publishAndDispatch(world, [order], order);
    const closure = await closeWithoutCode(running);
    const outcome = await review(world, order.id, {
      closureId: closure.id,
      evidenceHash: closure.contentHash,
    });

    const page = await listReviews(reviewDeps(world.pool), alice, world.projectId, order.id);
    expect(page.workOrderId).toBe(order.id);
    expect(page.reviews).toHaveLength(1);
    expect(page.reviews[0]!.id).toBe(outcome.review.id);

    const single = await readReview(reviewDeps(world.pool), alice, world.projectId, outcome.review.id);
    expect(single?.decision).toBe("pass");

    expect(await countReviews(world.pool, world.projectId, order.id)).toBe(1);
    expect(await hasAcceptedReview(world.pool, world.projectId, order.id)).toBe(true);
    expect(await latestReview(world.pool, world.projectId, order.id)).not.toBeNull();
  });

  it("lets a viewer read the history but not write it", async () => {
    const world = await setup("viewerread");
    const { order } = await makeOrder(world, "design", { criteria: ["AC-01"] });
    const running = await publishAndDispatch(world, [order], order);
    const closure = await closeWithoutCode(running);
    await review(world, order.id, { closureId: closure.id, evidenceHash: closure.contentHash });

    const page = await listReviews(reviewDeps(world.pool), dave, world.projectId, order.id);
    expect(page.reviews).toHaveLength(1);
  });

  it("clamps an oversized page instead of refusing it", async () => {
    const world = await setup("clamp");
    const { order } = await makeOrder(world, "design", { criteria: ["AC-01"] });
    const running = await publishAndDispatch(world, [order], order);
    const closure = await closeWithoutCode(running);
    await review(world, order.id, { closureId: closure.id, evidenceHash: closure.contentHash });
    const page = await listReviews(reviewDeps(world.pool), alice, world.projectId, order.id, {
      limit: 10_000,
    });
    expect(page.reviews).toHaveLength(1);
  });

  it("does not confuse 'done' with 'somebody approved it'", async () => {
    const world = await setup("donevapprove");
    const { order } = await makeOrder(world, "design", { criteria: ["AC-01"] });
    await world.pool.query("UPDATE work_orders SET state = 'done' WHERE id = $1", [order.id]);
    expect(await hasAcceptedReview(world.pool, world.projectId, order.id)).toBe(false);
  });
});

describe("the database holds the same rules as the service", () => {
  /**
   * 一套真实的结单行——`closure_id` 是真外键，不能编。
   *
   * 这些用例要证的是「库层也拦得住」：服务里绕过去的写法，直接写 SQL 也落地不了。
   */
  async function closureFor(world: World, label: string): Promise<{ orderId: string; closureId: string }> {
    const { order } = await makeOrder(world, "design", {
      title: `DB ${label}`,
      criteria: ["AC-01"],
    });
    const running = await publishAndDispatch(world, [order], order);
    const closure = await closeWithoutCode(running);
    return { orderId: order.id, closureId: closure.id };
  }

  async function insertReview(
    world: World,
    orderId: string,
    overrides: Partial<Record<string, unknown>> = {},
  ): Promise<void> {
    const row = {
      id: globalThis.crypto.randomUUID(),
      projectId: world.projectId,
      workOrderId: orderId,
      workOrderType: "design",
      decision: "pass",
      toState: "done",
      orderVersion: 1,
      resultingVersion: 2,
      closureId: overrides.closureId as string,
      closureAttempt: 1,
      evidenceHash: "a".repeat(64),
      candidateSha: null,
      baseSha: null,
      signatureId: null,
      blockers: "[]",
      findings: "[]",
      reason: null,
      reviewer: alice.id,
      ...overrides,
    };
    await world.pool.query(
      `INSERT INTO delivery_reviews (
         id, project_id, work_order_id, work_order_type, decision,
         from_state, to_state, order_version, resulting_version, closure_id,
         closure_attempt, evidence_hash, candidate_sha, base_sha, signature_id,
         blockers, findings, reason, reviewer
       ) VALUES (
         $1,$2,$3,$4,$5,'review',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16::jsonb,$17,$18
       )`,
      [
        row.id,
        row.projectId,
        row.workOrderId,
        row.workOrderType,
        row.decision,
        row.toState,
        row.orderVersion,
        row.resultingVersion,
        row.closureId,
        row.closureAttempt,
        row.evidenceHash,
        row.candidateSha,
        row.baseSha,
        row.signatureId,
        row.blockers,
        row.findings,
        row.reason,
        row.reviewer,
      ],
    );
  }

  it("refuses a pass that carries blockers", async () => {
    const world = await setup("dbblockers");
    const { orderId, closureId } = await closureFor(world, "blockers");
    await expect(
      insertReview(world, orderId, {
        closureId,
        blockers: JSON.stringify([{ code: "criteria-missing", detail: "没有标准" }]),
      }),
    ).rejects.toThrow(/delivery_reviews_pass_has_no_blockers/);
  });

  it("refuses an acceptance pass with no signature", async () => {
    const world = await setup("dbsignature");
    const { orderId, closureId } = await closureFor(world, "signature");
    await expect(
      insertReview(world, orderId, { closureId, workOrderType: "acceptance" }),
    ).rejects.toThrow(/delivery_reviews_acceptance_pass_signed/);
  });

  it("refuses a decision that lands somewhere else", async () => {
    const world = await setup("dbtarget");
    const { orderId, closureId } = await closureFor(world, "target");
    await expect(insertReview(world, orderId, { closureId, toState: "ready" })).rejects.toThrow(
      /delivery_reviews_decision_target/,
    );
  });

  it("refuses a return with no reason", async () => {
    const world = await setup("dbreason");
    const { orderId, closureId } = await closureFor(world, "reason");
    await expect(
      insertReview(world, orderId, { closureId, decision: "return", toState: "ready" }),
    ).rejects.toThrow(/delivery_reviews_reason_required/);
  });

  it("refuses a second judgement of the same version", async () => {
    const world = await setup("dbunique");
    const { orderId, closureId } = await closureFor(world, "unique");
    await insertReview(world, orderId, { closureId });
    await expect(
      insertReview(world, orderId, { closureId, id: globalThis.crypto.randomUUID() }),
    ).rejects.toThrow(/delivery_reviews_one_per_version/);
  });

  it("keeps the row when someone tries to update it", async () => {
    const world = await setup("dbappend");
    const { orderId, closureId } = await closureFor(world, "append");
    await insertReview(world, orderId, { closureId });
    await expect(
      world.pool.query("UPDATE delivery_reviews SET decision = 'block' WHERE work_order_id = $1", [
        orderId,
      ]),
    ).rejects.toThrow(/append-only/);
  });

  it("does not need a candidate on a design judgement and allows none", async () => {
    const world = await setup("dbnulls");
    const { orderId, closureId } = await closureFor(world, "nulls");
    await insertReview(world, orderId, { closureId, candidateSha: null, baseSha: null });
    const rows = await world.pool.query<{ candidate_sha: string | null }>(
      "SELECT candidate_sha FROM delivery_reviews WHERE work_order_id = $1",
      [orderId],
    );
    expect(rows.rows[0]?.candidate_sha).toBeNull();
  });

  it("refuses a judgement that points at a made-up closure", async () => {
    const world = await setup("dbfk");
    const { orderId } = await closureFor(world, "fk");
    await expect(
      insertReview(world, orderId, { closureId: "99999999-9999-4999-8999-999999999999" }),
    ).rejects.toThrow(/delivery_reviews_closure_fk/);
  });
});

describe("evidence is read from the run the reviewers approved", () => {
  it("verifies candidate evidence against the closure and stores one row per fingerprint", async () => {
    const world = await setup("evidence");
    const { order } = await makeOrder(world, "development");
    const running = await publishAndDispatch(world, [order], order, "delivery");
    const closure = await close(running, { implementationSummary: { summary: "改了审核" } });
    const first = await verify(world, closure.id);
    const again = await verify(world, closure.id);
    expect(again.fingerprint).toBe(first.fingerprint);
    const rows = await world.pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM project_events WHERE type = $1 AND summary->>'workOrderId' = $2",
      [CANDIDATE_EVIDENCE_EVENT, order.id],
    );
    expect(Number(rows.rows[0]?.count)).toBe(1);
  });

  it("records a refusal when the closure never reached review", async () => {
    const world = await setup("notinreview");
    const { order } = await makeOrder(world, "development");
    const running = await publishAndDispatch(world, [order], order, "delivery");
    const closure = await close(running, {
      implementationSummary: { summary: "改了审核" },
      outcome: "failed",
    });
    // 拒绝也是一份证据：留一条 failed 记录说明「为什么这份结单不该被验」，
    // 而不是让调用方拿到一个空结果。
    const record = await verify(world, closure.id);
    expect(record.state).toBe("failed");
    expect(record.refusal).toBe("closure-not-reviewable");
    expect(record.detail).toContain("failed");
  });
});
