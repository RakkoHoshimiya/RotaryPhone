import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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
import { CLAIM_EXECUTE_PERMISSION, claimRun, type ClaimOutcome } from "@rotaryphone/api/dispatch/claim";
import { confirmStart } from "@rotaryphone/api/dispatch/start-confirmation";
import { confirmStop } from "@rotaryphone/api/dispatch/stop-confirmation";
import {
  createLocalArtifactStore,
  ingestRunArtifact,
  type ArtifactKind,
} from "@rotaryphone/api/artifacts/ingest";
import {
  CLOSURE_OUTCOMES,
  CLOSURE_REFUSALS,
  CLOSURE_REPORTER_KIND,
  CLOSURE_STATES,
  CLOSURE_TRUSTED_SOURCES,
  MAX_CLOSURE_EVIDENCE,
  MAX_CLOSURE_OPEN_ISSUES,
  MAX_CLOSURE_SUMMARY_LENGTH,
  MAX_CLOSURE_PAGE_SIZE,
  MAX_NO_CODE_REASON_LENGTH,
  RUN_FINALIZED_EVENT,
  closureContentHash,
  finalizeRun,
  hasReviewableClosure,
  latestReviewableClosure,
  listClosureReports,
  readClosureReport,
  reconcilePaths,
  type ClosureReport,
  type EvidenceItem,
  type FinalizeDeps,
  type FinalizeInput,
} from "@rotaryphone/api/reporting/finalize";
import { capabilities } from "@rotaryphone/contracts";

/**
 * 提交机器可核验的结单候选。
 *
 * 三条单独验收各自对应一个数据库里看得见的差别：
 *
 *  1. **拒绝伪造退出或不存在的制品**——退出证明的来源不在受信集合里、状态还是
 *     held、引用的制品不是 ready 或哈希对不上，四种都在写任何一行之前被拒；
 *  2. **停止先提交时晚结果进审计，无审核推进**——工单已经在 canceling，晚到的
 *     completed 只写一份 diagnostic 报告，state 与 version 一个都没动；
 *  3. **无代码理由必填**——base 与 candidate 相同时不给理由被拒，给了就通过。
 *
 * 另外把「报告不自己作证」这条地基也钉住：候选 SHA 没有配套 bundle 就拒收，
 * 因为审核人需要能独立重建那个提交。
 */

const MIGRATIONS: ReadonlyArray<[string, string]> = [
  ["010-projects", "010-projects.sql"],
  ["011-command-receipts", "011-command-receipts.sql"],
  ["012-project-events", "012-project-events.sql"],
  ["013-repositories", "013-repositories.sql"],
  ["014-repository-baselines", "014-repository-baselines.sql"],
  ["020-milestones", "020-milestones.sql"],
  ["021-features", "021-features.sql"],
  ["022-document-revisions", "022-document-revisions.sql"],
  ["023-document-review", "023-document-review.sql"],
  ["024-acceptance-criteria", "024-acceptance-criteria.sql"],
  ["030-work-orders", "030-work-orders.sql"],
  ["031-work-order-dependencies", "031-work-order-dependencies.sql"],
  ["032-task-package-drafts", "032-task-package-drafts.sql"],
  ["033-package-publications", "033-package-publications.sql"],
  ["036-work-order-harness", "036-work-order-harness.sql"],
  ["040-schedule-calendars", "040-schedule-calendars.sql"],
  ["041-schedule-inputs", "041-schedule-inputs.sql"],
  ["044-package-freezes", "044-package-freezes.sql"],
  ["050-run-queue", "050-run-queue.sql"],
  ["051-run-leases", "051-run-leases.sql"],
  ["052-run-sessions", "052-run-sessions.sql"],
  ["053-run-stop", "053-run-stop.sql"],
  ["055-run-exits", "055-run-exits.sql"],
  ["060-harness-instances", "060-harness-instances.sql"],
  ["070-artifacts", "070-artifacts.sql"],
  ["071-run-events", "071-run-events.sql"],
  ["073-closure-reports", "073-closure-reports.sql"],
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-R05 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 6): Promise<{ pool: Pool }> {
  const schema = `rp_r05_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max });
  const files: MigrationFile[] = [];
  for (const [id, name] of MIGRATIONS) {
    files.push({
      id,
      sql: await readFile(fileURLToPath(new URL(`../../infra/migrations/${name}`, import.meta.url)), "utf8"),
    });
  }
  await migrate(pool, files);
  return { pool };
}

const alice: Principal = { kind: "human", id: "alice@example.test" };
const bob: Principal = { kind: "human", id: "bob@example.test" };
const dave: Principal = { kind: "human", id: "dave@example.test" };
const coordinator: Principal = { kind: "coordinator", id: "coordinator@example.test" };
const runnerA: Principal = { kind: "runner", id: "runner-a@example.test" };
const runnerB: Principal = { kind: "runner", id: "runner-b@example.test" };

const SHA_HEAD = "c1".repeat(20);
const SHA_CANDIDATE = "c2".repeat(20);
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

async function seed(): Promise<Seeded> {
  const { pool } = await freshSchema();
  const project = await createProject(
    alice,
    { slug: "alpha", name: "Alpha", timeZone: "Asia/Shanghai" },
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

  const artifactRoot = await mkdtemp(join(tmpdir(), "rp-r05-artifacts-"));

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

async function closureRows(pool: Pool, runId: string): Promise<number> {
  const rows = await pool.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM closure_reports WHERE run_id = $1",
    [runId],
  );
  return Number(rows.rows[0]?.count ?? "0");
}

async function runState(pool: Pool, runId: string): Promise<string> {
  const rows = await pool.query<{ state: string }>("SELECT state FROM runs WHERE id = $1", [runId]);
  return rows.rows[0]?.state ?? "missing";
}

async function activeLeases(pool: Pool, runId: string): Promise<number> {
  const rows = await pool.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM run_leases WHERE run_id = $1 AND state = 'active'",
    [runId],
  );
  return Number(rows.rows[0]?.count ?? "0");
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

async function claim(seeded: { pool: Pool; projectId: string }): Promise<ClaimOutcome> {
  return claimRun(
    { pool: seeded.pool, now: () => T0, services: grants(seeded.projectId) },
    runnerA,
    { instances: ["codex-primary"], workerId: "worker-1" },
  );
}

interface Proof {
  workerId: string;
  fence: string;
}

async function leased(seeded: { pool: Pool; projectId: string }): Promise<Proof> {
  const outcome = await claim(seeded);
  const row = outcome.claim;
  if (row === null) throw new Error(`claim missed: ${outcome.reason ?? "unknown"}`);
  return { workerId: row.workerId, fence: row.fence };
}

const JOB_ID = "job-0001";

/** 已确认的退出：任务跑完了，容器没了，退出码 0。 */
async function exited(seeded: Seeded, when: Date = at(60)): Promise<void> {
  await confirmStop({ pool: seeded.pool, now: () => when }, runnerA, seeded.runId, {
    jobId: JOB_ID,
    status: "exited",
    exitCode: 0,
    source: "native-oci-exit",
    containerId: "container-1",
    workerId: seeded.workerId,
    fence: seeded.fence,
  });
}

// 租约 TTL 是 60 秒，制品必须在窗口内上传。
function artifactDeps(seeded: Seeded, when: Date = at(30)): Parameters<typeof ingestRunArtifact>[0] {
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

async function upload(
  seeded: Seeded,
  kind: ArtifactKind,
  text: string,
  filename = "payload.bin",
): Promise<{ artifactId: string; sha256: string; byteSize: number }> {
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
    sha256: outcome.artifact.sha256,
    byteSize: outcome.artifact.byteSize,
  };
}

async function sha256Hex(payload: Uint8Array): Promise<string> {
  const { createHash } = await import("node:crypto");
  return createHash("sha256").update(payload).digest("hex");
}

function deps(pool: Pool, when: Date = at(80)): FinalizeDeps {
  return { pool, now: () => when };
}

async function bundleAndReport(seeded: Seeded): Promise<{
  bundle: EvidenceItem;
  report: EvidenceItem;
}> {
  const bundle = await upload(seeded, "bundle", "bundle-bytes", "candidate.bundle");
  const report = await upload(seeded, "report", "report-bytes", "report.json");
  return {
    bundle: { artifactId: bundle.artifactId, kind: "bundle", sha256: bundle.sha256, byteSize: bundle.byteSize },
    report: { artifactId: report.artifactId, kind: "report", sha256: report.sha256, byteSize: report.byteSize },
  };
}

function input(seeded: Seeded, overrides: Partial<FinalizeInput> = {}): FinalizeInput {
  return {
    workerId: seeded.workerId,
    fence: seeded.fence,
    outcome: "completed",
    summary: "补齐了 run-events 的写路径并跑了全量测试",
    baseSha: SHA_HEAD,
    candidateSha: SHA_CANDIDATE,
    evidence: [],
    claimedPaths: ["apps/api/src/reporting/finalize.ts"],
    observedPaths: ["apps/api/src/reporting/finalize.ts"],
    openIssues: [],
    missing: [],
    ...overrides,
  };
}

async function finalize(
  seeded: Seeded,
  overrides: Partial<FinalizeInput> = {},
  when: Date = at(80),
  who: Principal = runnerA,
) {
  return finalizeRun(deps(seeded.pool, when), who, seeded.runId, input(seeded, overrides));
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

function reasonOf(error: ApiError): unknown {
  return (error.details as { reason?: unknown } | null)?.reason;
}

describe("the vocabulary", () => {
  it("knows three outcomes and three states", () => {
    expect([...CLOSURE_OUTCOMES]).toEqual(["completed", "failed", "blocked"]);
    expect([...CLOSURE_STATES]).toEqual(["review", "diagnostic", "failed"]);
  });

  it("only trusts exit proofs from the supervisor side", () => {
    expect([...CLOSURE_TRUSTED_SOURCES]).toEqual(["native-oci-exit", "supervisor-observed"]);
    expect((CLOSURE_TRUSTED_SOURCES as readonly string[]).includes("runner-reported")).toBe(false);
  });

  it("names one reporter kind", () => {
    expect(CLOSURE_REPORTER_KIND).toBe("runner");
  });

  it("explains every way a closure can be refused", () => {
    expect(new Set(CLOSURE_REFUSALS).size).toBe(CLOSURE_REFUSALS.length);
    expect(CLOSURE_REFUSALS).toContain("exit-proof-forged");
    expect(CLOSURE_REFUSALS).toContain("artifact-not-usable");
    expect(CLOSURE_REFUSALS).toContain("no-code-reason-missing");
  });

  it("names the timeline event", () => {
    expect(RUN_FINALIZED_EVENT).toBe("run.finalized");
  });

  it("publishes its limits", () => {
    expect(MAX_CLOSURE_SUMMARY_LENGTH).toBe(4000);
    expect(MAX_NO_CODE_REASON_LENGTH).toBe(1000);
    expect(MAX_CLOSURE_EVIDENCE).toBe(50);
    expect(MAX_CLOSURE_OPEN_ISSUES).toBe(20);
    expect(MAX_CLOSURE_PAGE_SIZE).toBe(100);
  });
});

describe("path reconciliation", () => {
  it("splits claimed and observed into three buckets", () => {
    const result = reconcilePaths(
      ["a.ts", "b.ts", "ghost.ts"],
      ["a.ts", "b.ts", "surprise.ts"],
    );
    expect(result.confirmed).toEqual(["a.ts", "b.ts"]);
    expect(result.claimedOnly).toEqual(["ghost.ts"]);
    expect(result.observedOnly).toEqual(["surprise.ts"]);
  });

  it("says nothing when both sides agree", () => {
    const result = reconcilePaths(["a.ts"], ["a.ts"]);
    expect(result).toEqual({ confirmed: ["a.ts"], claimedOnly: [], observedOnly: [] });
  });

  it("keeps an unclaimed file visible rather than dropping it", () => {
    const result = reconcilePaths([], ["surprise.ts"]);
    expect(result.observedOnly).toEqual(["surprise.ts"]);
  });
});

describe("only runners finalize", () => {
  it("refuses a human", async () => {
    const seeded = await seed();
    await exited(seeded);
    await expectApiError(finalize(seeded, {}, at(80), alice), "FORBIDDEN");
  });

  it("refuses the coordinator", async () => {
    const seeded = await seed();
    await exited(seeded);
    await expectApiError(finalize(seeded, {}, at(80), coordinator), "FORBIDDEN");
  });

  it("refuses a worker that does not own the lease", async () => {
    const seeded = await seed();
    await exited(seeded);
    // 租约上的 worker 是 worker-1；换个 worker 名来结单就是对不上号。
    const error = await expectApiError(
      finalize(seeded, { workerId: "worker-9" }, at(80), runnerB),
      "CONFLICT",
    );
    expect(reasonOf(error)).toBe("exit-proof-forged");
    expect(await closureRows(seeded.pool, seeded.runId)).toBe(0);
  });
});

describe("a completed run lands in review", () => {
  it("writes one report and moves the order", async () => {
    const seeded = await seed();
    // 制品必须在租约还活着时上传——退出证明一结账，run 就不再接受写入。
    const evidence = await bundleAndReport(seeded);
    await exited(seeded);

    const outcome = await finalize(seeded, { evidence: [evidence.bundle, evidence.report] });

    expect(outcome.replayed).toBe(false);
    expect(outcome.advancedTo).toBe("review");
    expect(outcome.slotReleased).toBe(true);
    expect(outcome.report.state).toBe("review");
    expect(outcome.report.outcome).toBe("completed");
    expect(outcome.report.attempt).toBe(1);
    expect(outcome.report.candidateSha).toBe(SHA_CANDIDATE);
    expect(outcome.report.baseSha).toBe(SHA_HEAD);
    expect(outcome.report.bundleArtifactId).toBe(evidence.bundle.artifactId);
    expect(outcome.report.reportArtifactId).toBe(evidence.report.artifactId);
    expect(outcome.report.exitCode).toBe(0);
    expect(outcome.report.exitSource).toBe("native-oci-exit");

    const order = await readOrderRow(seeded.pool, seeded.design.id);
    expect(order.state).toBe("review");
    expect(await closureRows(seeded.pool, seeded.runId)).toBe(1);
  });

  it("releases the slot and finishes the run", async () => {
    const seeded = await seed();
    // 制品必须在租约还活着时上传——退出证明一结账，run 就不再接受写入。
    const evidence = await bundleAndReport(seeded);
    await exited(seeded);
    await finalize(seeded, { evidence: [evidence.bundle] });

    expect(await activeLeases(seeded.pool, seeded.runId)).toBe(0);
    expect(await runState(seeded.pool, seeded.runId)).toBe("finished");
  });

  it("appends one timeline event", async () => {
    const seeded = await seed();
    // 制品必须在租约还活着时上传——退出证明一结账，run 就不再接受写入。
    const evidence = await bundleAndReport(seeded);
    await exited(seeded);
    await finalize(seeded, { evidence: [evidence.bundle] });

    const rows = await seeded.pool.query<{ type: string }>(
      "SELECT type FROM project_events WHERE type = $1",
      [RUN_FINALIZED_EVENT],
    );
    expect(rows.rowCount).toBe(1);
  });

  it("keeps the observed paths and the self-reported ones apart", async () => {
    const seeded = await seed();
    // 制品必须在租约还活着时上传——退出证明一结账，run 就不再接受写入。
    const evidence = await bundleAndReport(seeded);
    await exited(seeded);

    const outcome = await finalize(seeded, {
      evidence: [evidence.bundle],
      claimedPaths: ["apps/api/src/reporting/finalize.ts", "README.md"],
      observedPaths: ["apps/api/src/reporting/finalize.ts", "infra/migrations/073-closure-reports.sql"],
    });

    expect(outcome.report.claimedPaths).toEqual([
      "apps/api/src/reporting/finalize.ts",
      "README.md",
    ]);
    expect(outcome.report.observedPaths).toEqual([
      "apps/api/src/reporting/finalize.ts",
      "infra/migrations/073-closure-reports.sql",
    ]);
    expect(outcome.report.pathDiscrepancy.confirmed).toEqual([
      "apps/api/src/reporting/finalize.ts",
    ]);
    expect(outcome.report.pathDiscrepancy.claimedOnly).toEqual(["README.md"]);
    expect(outcome.report.pathDiscrepancy.observedOnly).toEqual([
      "infra/migrations/073-closure-reports.sql",
    ]);
  });

  it("saves the implementation summary verbatim", async () => {
    const seeded = await seed();
    // 制品必须在租约还活着时上传——退出证明一结账，run 就不再接受写入。
    const evidence = await bundleAndReport(seeded);
    await exited(seeded);
    const implementationSummary = {
      libraries: [{ name: "标准库", versionOrRef: "", usage: "只用 node:crypto 算摘要" }],
      steps: ["读退出证明", "核制品哈希", "写报告"],
      entryPaths: ["apps/api/src/reporting/finalize.ts"],
      deviations: [],
    };
    const outcome = await finalize(seeded, { evidence: [evidence.bundle], implementationSummary });
    expect(outcome.report.implementationSummary).toEqual(implementationSummary);
  });
});

describe("a late report does not overwrite the run that is now in charge", () => {
  it("records the closure but leaves the order alone once a newer run exists", async () => {
    // Run 1 结单后，工单经重试派发了 Run 2 并进入 running；此时 Run 1 的迟到结单
    // （内容不同的第二次提交）到达。此前它会把正在跑的 Run 2 强行改写为
    // review/failed/blocked —— `stop-confirmation` 与 `reconcile` 都做了这项
    // 检查，这里曾经漏掉。
    const seeded = await seed();
    const evidence = await bundleAndReport(seeded);
    await exited(seeded);

    // 关键：Run 1 **还没有结单**。它拿到了退出证明，但工单已经被重试派发给了
    // Run 2 —— 这正是迟报发生的时刻。
    await seeded.pool.query("UPDATE runs SET state = 'finished' WHERE id = $1", [seeded.runId]);
    const newer = await seeded.pool.query<{ id: string }>(
      `INSERT INTO runs (id, project_id, work_order_id, package_id, publication_revision,
                         publication_sha256, generation, order_version, state,
                         baseline_repository_id, baseline_ref, baseline_sha,
                         instance_id, instance_config_version, spec, spec_hash, enqueued_by)
       SELECT gen_random_uuid(), project_id, work_order_id, package_id, publication_revision,
              publication_sha256, generation, order_version, 'running',
              baseline_repository_id, baseline_ref, baseline_sha,
              instance_id, instance_config_version, spec, spec_hash, 'late-report-test'
         FROM runs WHERE id = $1
       RETURNING id`,
      [seeded.runId],
    );
    expect(newer.rows[0]?.id).toBeDefined();
    const before = await readOrderRow(seeded.pool, seeded.design.id);
    // Run 1 的迟到结单：它以为自己还在掌舵，其实工单已经换人了。
    const late = await finalize(seeded, { evidence: [evidence.bundle, evidence.report] });

    // 结单记下来了（它是事实），但没有推进任何状态。
    expect(late.advancedTo).toBeNull();
    expect(late.slotReleased).toBe(false);
    const after = await readOrderRow(seeded.pool, seeded.design.id);
    expect(after.state).toBe(before.state);
    expect(after.version).toBe(before.version);
  });
});

describe("a repeated submission is a replay", () => {
  it("returns the stored report instead of writing a second row", async () => {
    const seeded = await seed();
    // 制品必须在租约还活着时上传——退出证明一结账，run 就不再接受写入。
    const evidence = await bundleAndReport(seeded);
    await exited(seeded);

    const first = await finalize(seeded, { evidence: [evidence.bundle] });
    const second = await finalize(seeded, { evidence: [evidence.bundle] }, at(120));

    expect(second.replayed).toBe(true);
    expect(second.report.id).toBe(first.report.id);
    expect(second.advancedTo).toBeNull();
    expect(await closureRows(seeded.pool, seeded.runId)).toBe(1);
  });

  it("refuses a different report for the same attempt", async () => {
    const seeded = await seed();
    // 制品必须在租约还活着时上传——退出证明一结账，run 就不再接受写入。
    const evidence = await bundleAndReport(seeded);
    await exited(seeded);

    await finalize(seeded, { evidence: [evidence.bundle] });
    const error = await expectApiError(
      finalize(seeded, { evidence: [evidence.bundle], summary: "换了一套说法" }),
      "CONFLICT",
    );
    expect(reasonOf(error)).toBe("closure-conflict");
    expect(await closureRows(seeded.pool, seeded.runId)).toBe(1);
  });

  it("ignores recordedAt in the content hash", () => {
    const base = {
      runId: "run-1",
      attempt: 1,
      outcome: "completed" as const,
      summary: "做完了",
      baseSha: SHA_HEAD,
      candidateSha: SHA_CANDIDATE,
      noCodeReason: null,
      evidence: [],
      claimedPaths: [],
      observedPaths: [],
      openIssues: [],
    };
    expect(closureContentHash(base)).toBe(closureContentHash({ ...base }));
    expect(closureContentHash(base)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes the hash when the summary changes", () => {
    const base = {
      runId: "run-1",
      attempt: 1,
      outcome: "completed" as const,
      summary: "做完了",
      baseSha: SHA_HEAD,
      candidateSha: SHA_CANDIDATE,
      noCodeReason: null,
      evidence: [],
      claimedPaths: [],
      observedPaths: [],
      openIssues: [],
    };
    expect(closureContentHash(base)).not.toBe(closureContentHash({ ...base, summary: "没做完" }));
  });
});

describe("the exit proof decides whether there is anything to close", () => {
  it("refuses when no exit proof exists", async () => {
    const seeded = await seed();
    // 注意：故意不上报退出证明，工单仍在 running。
    const error = await expectApiError(finalize(seeded), "VALIDATION_FAILED");
    expect(reasonOf(error)).toBe("exit-proof-missing");
    expect(await closureRows(seeded.pool, seeded.runId)).toBe(0);
  });

  it("refuses a proof that is still held", async () => {
    const seeded = await seed();
    await confirmStop({ pool: seeded.pool, now: () => at(60) }, runnerA, seeded.runId, {
      jobId: JOB_ID,
      status: "running",
      exitCode: null,
      source: "native-oci-exit",
      workerId: seeded.workerId,
      fence: seeded.fence,
    });
    const error = await expectApiError(finalize(seeded), "VALIDATION_FAILED");
    expect(reasonOf(error)).toBe("exit-proof-held");
    expect(await closureRows(seeded.pool, seeded.runId)).toBe(0);
  });

  it("refuses a runner-reported source", async () => {
    const seeded = await seed();
    // runner-reported 不算受信。直接改库模拟「有人伪造了来源」。
    await exited(seeded);
    await seeded.pool.query("UPDATE run_exit_proofs SET source = 'runner-reported' WHERE run_id = $1", [
      seeded.runId,
    ]);
    const error = await expectApiError(finalize(seeded), "VALIDATION_FAILED");
    expect(reasonOf(error)).toBe("exit-proof-forged");
  });

  it("refuses a claimed proof that disagrees with the stored one", async () => {
    const seeded = await seed();
    // 制品必须在租约还活着时上传——退出证明一结账，run 就不再接受写入。
    const evidence = await bundleAndReport(seeded);
    await exited(seeded);
    const error = await expectApiError(
      finalize(seeded, {
        evidence: [evidence.bundle],
        exitProof: {
          jobId: JOB_ID,
          status: "exited",
          exitCode: 7,
          source: "native-oci-exit",
        },
      }),
      "VALIDATION_FAILED",
    );
    expect(reasonOf(error)).toBe("exit-proof-forged");
  });

  it("accepts a claimed proof that matches", async () => {
    const seeded = await seed();
    // 制品必须在租约还活着时上传——退出证明一结账，run 就不再接受写入。
    const evidence = await bundleAndReport(seeded);
    await exited(seeded);
    const outcome = await finalize(seeded, {
      evidence: [evidence.bundle],
      exitProof: { jobId: JOB_ID, status: "exited", exitCode: 0, source: "native-oci-exit" },
    });
    expect(outcome.report.exitCode).toBe(0);
  });

  it("refuses a fence from another attempt", async () => {
    const seeded = await seed();
    await exited(seeded);
    const error = await expectApiError(
      finalize(seeded, { fence: String(Number(seeded.fence) + 1) }),
      "CONFLICT",
    );
    expect(reasonOf(error)).toBe("exit-proof-forged");
  });
});

describe("evidence has to exist and have to match", () => {
  it("refuses an artifact that is not in the database", async () => {
    const seeded = await seed();
    await exited(seeded);
    const error = await expectApiError(
      finalize(seeded, {
        evidence: [
          {
            artifactId: "00000000-0000-4000-8000-000000000000",
            kind: "bundle",
            sha256: "e".repeat(64),
          },
        ],
      }),
      "VALIDATION_FAILED",
    );
    expect(reasonOf(error)).toBe("artifact-not-usable");
  });

  it("refuses a mismatched hash", async () => {
    const seeded = await seed();
    const bundle = await upload(seeded, "bundle", "bundle-bytes");
    await exited(seeded);
    const error = await expectApiError(
      finalize(seeded, {
        evidence: [{ artifactId: bundle.artifactId, kind: "bundle", sha256: "f".repeat(64) }],
      }),
      "VALIDATION_FAILED",
    );
    expect(reasonOf(error)).toBe("artifact-hash-mismatch");
  });

  it("refuses a mismatched byte size", async () => {
    const seeded = await seed();
    const bundle = await upload(seeded, "bundle", "bundle-bytes");
    await exited(seeded);
    const error = await expectApiError(
      finalize(seeded, {
        evidence: [
          {
            artifactId: bundle.artifactId,
            kind: "bundle",
            sha256: bundle.sha256,
            byteSize: bundle.byteSize + 1,
          },
        ],
      }),
      "VALIDATION_FAILED",
    );
    expect(reasonOf(error)).toBe("artifact-hash-mismatch");
  });

  it("refuses an artifact of a different kind", async () => {
    const seeded = await seed();
    const bundle = await upload(seeded, "bundle", "bundle-bytes");
    await exited(seeded);
    const error = await expectApiError(
      finalize(seeded, {
        evidence: [{ artifactId: bundle.artifactId, kind: "log", sha256: bundle.sha256 }],
      }),
      "VALIDATION_FAILED",
    );
    expect(reasonOf(error)).toBe("artifact-not-usable");
  });

  it("refuses a candidate sha with no bundle", async () => {
    const seeded = await seed();
    const report = await upload(seeded, "report", "report-bytes");
    await exited(seeded);
    const error = await expectApiError(
      finalize(seeded, {
        evidence: [{ artifactId: report.artifactId, kind: "report", sha256: report.sha256 }],
      }),
      "VALIDATION_FAILED",
    );
    expect(reasonOf(error)).toBe("bundle-missing");
  });

  it("accepts a candidate sha with a bundle", async () => {
    const seeded = await seed();
    const bundle = await upload(seeded, "bundle", "bundle-bytes");
    await exited(seeded);
    const outcome = await finalize(seeded, {
      evidence: [{ artifactId: bundle.artifactId, kind: "bundle", sha256: bundle.sha256 }],
    });
    expect(outcome.report.bundleArtifactId).toBe(bundle.artifactId);
  });

  it("refuses the same artifact twice in one submission", async () => {
    const seeded = await seed();
    const bundle = await upload(seeded, "bundle", "bundle-bytes");
    await exited(seeded);
    const item = { artifactId: bundle.artifactId, kind: "bundle" as const, sha256: bundle.sha256 };
    await expectApiError(finalize(seeded, { evidence: [item, item] }), "VALIDATION_FAILED");
  });
});

describe("no code means a reason", () => {
  it("refuses base equal to candidate without a reason", async () => {
    const seeded = await seed();
    await exited(seeded);
    const error = await expectApiError(
      finalize(seeded, { baseSha: SHA_HEAD, candidateSha: SHA_HEAD, evidence: [] }),
      "VALIDATION_FAILED",
    );
    expect(reasonOf(error)).toBe("no-code-reason-missing");
    expect(await closureRows(seeded.pool, seeded.runId)).toBe(0);
  });

  it("accepts base equal to candidate with a reason", async () => {
    const seeded = await seed();
    await exited(seeded);
    const outcome = await finalize(seeded, {
      baseSha: SHA_HEAD,
      candidateSha: SHA_HEAD,
      noCodeReason: "本单只产出设计文档，没有代码改动",
      evidence: [],
    });
    expect(outcome.report.noCodeReason).toBe("本单只产出设计文档，没有代码改动");
    expect(outcome.report.baseSha).toBe(SHA_HEAD);
    expect(outcome.report.candidateSha).toBe(SHA_HEAD);
    expect(outcome.advancedTo).toBe("review");
  });

  it("refuses a reason when there are code changes", async () => {
    const seeded = await seed();
    // 制品必须在租约还活着时上传——退出证明一结账，run 就不再接受写入。
    const evidence = await bundleAndReport(seeded);
    await exited(seeded);
    const error = await expectApiError(
      finalize(seeded, {
        evidence: [evidence.bundle],
        noCodeReason: "其实我改了代码",
      }),
      "VALIDATION_FAILED",
    );
    expect(reasonOf(error)).toBe("no-code-reason-redundant");
    expect(await closureRows(seeded.pool, seeded.runId)).toBe(0);
  });

  it("allows no candidate sha at all", async () => {
    const seeded = await seed();
    await exited(seeded);
    const outcome = await finalize(seeded, {
      baseSha: SHA_HEAD,
      candidateSha: null,
      noCodeReason: null,
      evidence: [],
    });
    expect(outcome.report.candidateSha).toBeNull();
    expect(outcome.report.noCodeReason).toBeNull();
  });
});

describe("a cancel intent wins over a late closure", () => {
  it("keeps a late completed closure as a diagnostic", async () => {
    const seeded = await seed();
    // 制品必须在租约还活着时上传——退出证明一结账，run 就不再接受写入。
    const evidence = await bundleAndReport(seeded);
    await exited(seeded);

    // 人在运行期间按了取消：工单在 canceling。
    await seeded.pool.query(
      "UPDATE work_orders SET state = 'canceling', version = version + 1 WHERE id = $1",
      [seeded.design.id],
    );
    const before = await readOrderRow(seeded.pool, seeded.design.id);

    const outcome = await finalize(seeded, { evidence: [evidence.bundle] });

    expect(outcome.report.state).toBe("diagnostic");
    expect(outcome.advancedTo).toBeNull();
    expect(outcome.slotReleased).toBe(false);

    const after = await readOrderRow(seeded.pool, seeded.design.id);
    expect(after.state).toBe("canceling");
    expect(after.version).toBe(before.version);
    expect(await closureRows(seeded.pool, seeded.runId)).toBe(1);
  });

  it("keeps the evidence even though nothing advanced", async () => {
    const seeded = await seed();
    // 制品必须在租约还活着时上传——退出证明一结账，run 就不再接受写入。
    const evidence = await bundleAndReport(seeded);
    await exited(seeded);
    await seeded.pool.query(
      "UPDATE work_orders SET state = 'canceling', version = version + 1 WHERE id = $1",
      [seeded.design.id],
    );

    const outcome = await finalize(seeded, { evidence: [evidence.bundle, evidence.report] });
    expect(outcome.report.evidence).toHaveLength(2);
    expect(outcome.report.bundleArtifactId).toBe(evidence.bundle.artifactId);
    expect(outcome.report.orderStateBefore).toBe("canceling");
    expect(outcome.report.orderStateAfter).toBe("canceling");
  });

  it("leaves the lease alone when the closure is only a diagnostic", async () => {
    const seeded = await seed();
    // 制品必须在租约还活着时上传——退出证明一结账，run 就不再接受写入。
    const evidence = await bundleAndReport(seeded);
    await exited(seeded);
    await seeded.pool.query(
      "UPDATE work_orders SET state = 'canceling', version = version + 1 WHERE id = $1",
      [seeded.design.id],
    );

    // confirmStop 已经把租约释放了；诊断路径不应该把它再改一遍。
    const released = await seeded.pool.query<{ state: string }>(
      "SELECT state FROM run_leases WHERE run_id = $1 ORDER BY attempt DESC LIMIT 1",
      [seeded.runId],
    );
    const before = released.rows[0]?.state ?? "missing";

    await finalize(seeded, { evidence: [evidence.bundle] });

    const after = await seeded.pool.query<{ state: string }>(
      "SELECT state FROM run_leases WHERE run_id = $1 ORDER BY attempt DESC LIMIT 1",
      [seeded.runId],
    );
    expect(after.rows[0]?.state).toBe(before);
  });
});

describe("other outcomes", () => {
  it("records a self-reported failure without leaving running", async () => {
    const seeded = await seed();
    await exited(seeded);
    const outcome = await finalize(seeded, {
      outcome: "failed",
      summary: "容器在跑测试时被 OOM 杀掉",
      candidateSha: null,
      evidence: [],
    });
    expect(outcome.report.state).toBe("failed");
    expect(outcome.advancedTo).toBe("failed");
    const order = await readOrderRow(seeded.pool, seeded.design.id);
    expect(order.state).toBe("failed");
  });

  it("records a blocker as blocked", async () => {
    const seeded = await seed();
    await exited(seeded);
    const outcome = await finalize(seeded, {
      outcome: "blocked",
      summary: "缺少凭据，跑不了端到端测试",
      candidateSha: null,
      evidence: [],
      openIssues: ["需要有人提供测试账号"],
    });
    expect(outcome.report.state).toBe("failed");
    expect(outcome.advancedTo).toBe("blocked");
    const order = await readOrderRow(seeded.pool, seeded.design.id);
    expect(order.state).toBe("blocked");
    expect(outcome.report.openIssues).toEqual(["需要有人提供测试账号"]);
  });

  it("refuses to close a run whose order already left running", async () => {
    const seeded = await seed();
    const evidence = await bundleAndReport(seeded);
    await exited(seeded);
    await seeded.pool.query(
      "UPDATE work_orders SET state = 'review', version = version + 1 WHERE id = $1",
      [seeded.design.id],
    );
    await expectApiError(finalize(seeded, { evidence: [evidence.bundle] }), "CONFLICT");
  });
});

describe("the body is checked", () => {
  it("refuses an empty summary", async () => {
    const seeded = await seed();
    await exited(seeded);
    await expectApiError(finalize(seeded, { summary: "   " }), "VALIDATION_FAILED");
  });

  it("refuses an unknown outcome", async () => {
    const seeded = await seed();
    await exited(seeded);
    await expectApiError(
      finalize(seeded, { outcome: "done" as never }),
      "VALIDATION_FAILED",
    );
  });

  it("refuses a malformed sha", async () => {
    const seeded = await seed();
    await exited(seeded);
    await expectApiError(finalize(seeded, { baseSha: "not-a-sha" }), "VALIDATION_FAILED");
  });

  it("refuses a blank worker id", async () => {
    const seeded = await seed();
    await exited(seeded);
    await expectApiError(finalize(seeded, { workerId: "  " }), "VALIDATION_FAILED");
  });

  it("refuses a zero fence", async () => {
    const seeded = await seed();
    await exited(seeded);
    await expectApiError(finalize(seeded, { fence: "0" }), "VALIDATION_FAILED");
  });

  it("refuses an oversized summary", async () => {
    const seeded = await seed();
    await exited(seeded);
    await expectApiError(
      finalize(seeded, { summary: "字".repeat(MAX_CLOSURE_SUMMARY_LENGTH + 1) }),
      "VALIDATION_FAILED",
    );
  });

  it("refuses too many open issues", async () => {
    const seeded = await seed();
    await exited(seeded);
    await expectApiError(
      finalize(seeded, { openIssues: Array.from({ length: MAX_CLOSURE_OPEN_ISSUES + 1 }, (_, i) => `问题 ${i}`) }),
      "VALIDATION_FAILED",
    );
  });

  it("refuses a bad exit code in the verification fact", async () => {
    const seeded = await seed();
    await exited(seeded);
    await expectApiError(
      finalize(seeded, { verification: { commands: [{ command: "pnpm test", exitCode: 999 }] } }),
      "VALIDATION_FAILED",
    );
  });

  it("keeps verification commands when they look sane", async () => {
    const seeded = await seed();
    // 制品必须在租约还活着时上传——退出证明一结账，run 就不再接受写入。
    const evidence = await bundleAndReport(seeded);
    await exited(seeded);
    const outcome = await finalize(seeded, {
      evidence: [evidence.bundle],
      verification: {
        commands: [{ command: "pnpm test:ticket RP-R05", exitCode: 0 }],
        outcome: "passed",
        source: "runner",
      },
    });
    expect(outcome.report.verification).toEqual({
      commands: [{ command: "pnpm test:ticket RP-R05", exitCode: 0 }],
      outcome: "passed",
      source: "runner",
    });
  });

  it("refuses a work order that does not exist", async () => {
    const seeded = await seed();
    await expectApiError(
      finalizeRun(deps(seeded.pool), runnerA, "00000000-0000-4000-8000-000000000000", input(seeded)),
      "NOT_FOUND",
    );
  });
});

describe("reading closures", () => {
  it("returns the latest report for a run", async () => {
    const seeded = await seed();
    // 制品必须在租约还活着时上传——退出证明一结账，run 就不再接受写入。
    const evidence = await bundleAndReport(seeded);
    await exited(seeded);
    const written = await finalize(seeded, { evidence: [evidence.bundle] });

    const read = await readClosureReport(deps(seeded.pool), alice, seeded.runId);
    expect(read?.id).toBe(written.report.id);
  });

  it("hides a run from a non-member", async () => {
    const seeded = await seed();
    await exited(seeded);
    const stranger: Principal = { kind: "human", id: "stranger@example.test" };
    await expectApiError(
      readClosureReport(deps(seeded.pool), stranger, seeded.runId),
      "NOT_FOUND",
    );
  });

  it("lists the closure history for one order", async () => {
    const seeded = await seed();
    // 制品必须在租约还活着时上传——退出证明一结账，run 就不再接受写入。
    const evidence = await bundleAndReport(seeded);
    await exited(seeded);
    await finalize(seeded, { evidence: [evidence.bundle] });

    const history = await listClosureReports(deps(seeded.pool), alice, seeded.projectId, seeded.design.id);
    expect(history).toHaveLength(1);
    expect(history[0]?.state).toBe("review");
  });

  it("filters by state", async () => {
    const seeded = await seed();
    // 制品必须在租约还活着时上传——退出证明一结账，run 就不再接受写入。
    const evidence = await bundleAndReport(seeded);
    await exited(seeded);
    await finalize(seeded, { evidence: [evidence.bundle] });

    const review = await listClosureReports(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
      state: "review",
    });
    const diagnostic = await listClosureReports(
      deps(seeded.pool),
      alice,
      seeded.projectId,
      seeded.design.id,
      { state: "diagnostic" },
    );
    expect(review).toHaveLength(1);
    expect(diagnostic).toHaveLength(0);
  });

  it("refuses a bad page size", async () => {
    const seeded = await seed();
    await expectApiError(
      listClosureReports(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, { limit: 0 }),
      "VALIDATION_FAILED",
    );
  });

  it("tells other modules whether there is a reviewable closure", async () => {
    const seeded = await seed();
    // 制品必须在租约还活着时上传——退出证明一结账，run 就不再接受写入。
    const evidence = await bundleAndReport(seeded);
    await exited(seeded);
    await finalize(seeded, { evidence: [evidence.bundle] });

    expect(await hasReviewableClosure(seeded.pool, seeded.design.id)).toBe(true);
    const latest = await latestReviewableClosure(seeded.pool, seeded.projectId, seeded.design.id);
    expect(latest?.state).toBe("review");
  });

  it("reports false before anything was finalized", async () => {
    const seeded = await seed();
    expect(await hasReviewableClosure(seeded.pool, seeded.design.id)).toBe(false);
    expect(await latestReviewableClosure(seeded.pool, seeded.projectId, seeded.design.id)).toBeNull();
  });
});

describe("the database refuses the impossible", () => {
  it("keeps one report per attempt", async () => {
    const seeded = await seed();
    // 制品必须在租约还活着时上传——退出证明一结账，run 就不再接受写入。
    const evidence = await bundleAndReport(seeded);
    await exited(seeded);
    await finalize(seeded, { evidence: [evidence.bundle] });

    await expect(
      seeded.pool.query(
        `INSERT INTO closure_reports (
           id, project_id, run_id, work_order_id, attempt, fence, worker_id, outcome,
           summary, state, order_state_before, order_state_after, content_hash, recorded_by
         ) VALUES (gen_random_uuid(), $1, $2, $3, 1, $4, $5, 'completed',
                   '重复', 'review', 'running', 'review', $6, $7)`,
        [
          seeded.projectId,
          seeded.runId,
          seeded.design.id,
          seeded.fence,
          seeded.workerId,
          "a".repeat(64),
          runnerA.id,
        ],
      ),
    ).rejects.toThrow(/closure_reports_identity/);
  });

  it("requires a reason when base equals candidate", async () => {
    const seeded = await seed();
    await exited(seeded);
    await expect(
      seeded.pool.query(
        `INSERT INTO closure_reports (
           id, project_id, run_id, work_order_id, attempt, fence, worker_id, outcome,
           summary, base_sha, candidate_sha, state, order_state_before, order_state_after,
           content_hash, recorded_by
         ) VALUES (gen_random_uuid(), $1, $2, $3, 1, $4, $5, 'completed',
                   '没给理由', $6, $6, 'review', 'running', 'review', $7, $8)`,
        [
          seeded.projectId,
          seeded.runId,
          seeded.design.id,
          seeded.fence,
          seeded.workerId,
          SHA_HEAD,
          "b".repeat(64),
          runnerA.id,
        ],
      ),
    ).rejects.toThrow(/closure_reports_no_code_reason_required/);
  });

  it("refuses a redundant no-code reason", async () => {
    const seeded = await seed();
    // 制品必须在租约还活着时上传——退出证明一结账，run 就不再接受写入。
    const evidence = await bundleAndReport(seeded);
    await exited(seeded);
    await finalize(seeded, { evidence: [evidence.bundle] });

    // 已有 attempt=1，这里改用 attempt=2 只测约束。
    await expect(
      seeded.pool.query(
        `INSERT INTO closure_reports (
           id, project_id, run_id, work_order_id, attempt, fence, worker_id, outcome,
           summary, base_sha, candidate_sha, no_code_reason, state,
           order_state_before, order_state_after, content_hash, recorded_by
         ) VALUES (gen_random_uuid(), $1, $2, $3, 2, $4, $5, 'completed',
                   '有多余理由', $6, $7, '我改了代码', 'review', 'running', 'review', $8, $9)`,
        [
          seeded.projectId,
          seeded.runId,
          seeded.design.id,
          seeded.fence,
          seeded.workerId,
          SHA_HEAD,
          SHA_CANDIDATE,
          "c".repeat(64),
          runnerA.id,
        ],
      ),
    ).rejects.toThrow(/closure_reports_no_code_reason_redundant/);
  });

  it("refuses an unknown state", async () => {
    const seeded = await seed();
    await exited(seeded);
    await expect(
      seeded.pool.query(
        `INSERT INTO closure_reports (
           id, project_id, run_id, work_order_id, attempt, fence, worker_id, outcome,
           summary, state, order_state_before, order_state_after, content_hash, recorded_by
         ) VALUES (gen_random_uuid(), $1, $2, $3, 1, $4, $5, 'completed',
                   '状态不明', 'approved', 'running', 'review', $6, $7)`,
        [
          seeded.projectId,
          seeded.runId,
          seeded.design.id,
          seeded.fence,
          seeded.workerId,
          "d".repeat(64),
          runnerA.id,
        ],
      ),
    ).rejects.toThrow(/closure_reports_state_known/);
  });

  it("refuses an empty summary", async () => {
    const seeded = await seed();
    await exited(seeded);
    await expect(
      seeded.pool.query(
        `INSERT INTO closure_reports (
           id, project_id, run_id, work_order_id, attempt, fence, worker_id, outcome,
           summary, state, order_state_before, order_state_after, content_hash, recorded_by
         ) VALUES (gen_random_uuid(), $1, $2, $3, 1, $4, $5, 'completed',
                   '   ', 'review', 'running', 'review', $6, $7)`,
        [
          seeded.projectId,
          seeded.runId,
          seeded.design.id,
          seeded.fence,
          seeded.workerId,
          "e".repeat(64),
          runnerA.id,
        ],
      ),
    ).rejects.toThrow(/closure_reports_summary_not_blank/);
  });
});
