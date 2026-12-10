import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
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
  DEFAULT_SWEEP_LIMIT,
  MAX_JOB_ID_LENGTH,
  MAX_SWEEP_LIMIT,
  RECONCILE_DECISIONS,
  RECONCILE_REASONS,
  RECONCILE_REFUSALS,
  RUN_RECONCILED_EVENT,
  jobAnchors,
  jobIdForAttempt,
  listHeldRuns,
  listReconciliations,
  markExpired,
  occupiedSlots,
  readReconciliation,
  reportReconciled,
  runIsHeld,
  isTrustedProofSource,
  type ReconcileDeps,
  type SupervisorProof,
} from "@rotaryphone/api/dispatch/reconcile";
import { capabilities } from "@rotaryphone/contracts";

/**
 * 租约过期和运行对账。
 *
 * 这一单是「授权失效」和「容器已死」之间那道缝的缝合线，所以测试盯的是
 * 那条缝本身，而不是某个函数的返回值：
 *
 *  1. 未知作业不二次领取——过期之后座位仍被占着，第二张工单领不到；
 *  2. 旧 fence 拒绝回写——过期的那张 fence 再也写不进任何东西；
 *  3. 已确认退出才可回收——只有 `exited` 且带退出码的宿主观察能还座位；
 *  4. 重复证明不重开——同一份证据再来一次，容量与终态都不变。
 *
 * 最小复现场景（工单里逐字写的）也照做一遍：`unknown → stopped` 两次上报，
 * 第一次只标 held，第二次才释放，第三次重放什么都不改。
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
  ["058-reconciliations", "058-reconciliations.sql"],
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-Q06 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 6): Promise<{ pool: Pool }> {
  const schema = `rp_q06_${process.pid}_${schemaCounter++}`;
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
const coordinator: Principal = { kind: "coordinator", id: "coordinator@example.test" };
const runnerA: Principal = { kind: "runner", id: "runner-a@example.test" };

const SHA_HEAD = "c1".repeat(20);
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
}

async function seed(options: { start?: boolean } = {}): Promise<Seeded> {
  const { pool } = await freshSchema();
  const project = await createProject(
    alice,
    { slug: "alpha", name: "Alpha", timeZone: "Asia/Shanghai" },
    { pool },
  );
  await pool.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1,$2,'author',$3)",
    [project.id, bob.id, alice.id],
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
  if (options.start !== false) {
    await confirmStart({ pool, now: () => at(1) }, runnerA, dispatched.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
      nativeSessionId: "sess-0001",
      nativeTurnId: "turn-0001",
    });
  }

  return {
    pool,
    projectId: project.id,
    featureId: feature.id,
    design,
    runId: dispatched.runId,
    workerId: proof.workerId,
    fence: proof.fence,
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

async function runState(pool: Pool, runId: string): Promise<string> {
  const rows = await pool.query<{ state: string }>("SELECT state FROM runs WHERE id = $1", [runId]);
  return rows.rows[0]?.state ?? "missing";
}

async function reconcileState(pool: Pool, runId: string): Promise<string | null> {
  const rows = await pool.query<{ reconcile_state: string | null }>(
    "SELECT reconcile_state FROM runs WHERE id = $1",
    [runId],
  );
  return rows.rows[0]?.reconcile_state ?? null;
}

async function activeLeases(pool: Pool, runId: string): Promise<number> {
  const rows = await pool.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM run_leases WHERE run_id = $1 AND state = 'active'",
    [runId],
  );
  return Number(rows.rows[0]?.n ?? "0");
}

async function ledgerRows(pool: Pool, runId: string): Promise<number> {
  const rows = await pool.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM run_reconciliations WHERE run_id = $1",
    [runId],
  );
  return Number(rows.rows[0]?.n ?? "0");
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

function deps(pool: Pool, when: Date = at(90)): ReconcileDeps {
  return { pool, now: () => when };
}

function proof(seeded: Seeded, overrides: Partial<SupervisorProof> = {}): SupervisorProof {
  return {
    jobId: jobIdForAttempt(seeded.runId, 1),
    status: "unknown",
    exitCode: null,
    source: "supervisor-observed",
    fence: seeded.fence,
    workerId: seeded.workerId,
    containerId: "ctr-0001",
    ...overrides,
  };
}

async function report(
  seeded: Seeded,
  overrides: Partial<SupervisorProof> = {},
  when: Date = at(90),
  who: Principal = runnerA,
) {
  return reportReconciled(deps(seeded.pool, when), who, seeded.runId, proof(seeded, overrides));
}

async function sweep(
  seeded: Seeded,
  when: Date = at(90),
  who: Principal = coordinator,
  limit?: number,
) {
  return markExpired(deps(seeded.pool, when), who, limit === undefined ? {} : { limit });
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
  throw new Error(`expected ${code}, but the call resolved`);
}

function refusal(error: ApiError): string {
  return String((error.details as { reason?: unknown } | undefined)?.reason);
}

describe("the words this module uses", () => {
  it("names two decisions and nothing in between", () => {
    expect(RECONCILE_DECISIONS).toEqual(["held", "released"]);
  });

  it("gives every held reason a place to go", () => {
    expect(RECONCILE_REASONS).toEqual([
      "lease-expired",
      "state-unknown",
      "not-yet-exited",
      "exit-confirmed",
    ]);
  });

  it("lists the refusals separately from the decisions", () => {
    expect(RECONCILE_REFUSALS).toContain("job-mismatch");
    expect(RECONCILE_REFUSALS).toContain("lease-still-live");
    expect(RECONCILE_REFUSALS).toContain("untrusted-source");
  });

  it("trusts only the host's own observation", () => {
    expect(isTrustedProofSource("native-oci-exit")).toBe(true);
    expect(isTrustedProofSource("supervisor-observed")).toBe(true);
    expect(isTrustedProofSource("runner-reported")).toBe(false);
    expect(isTrustedProofSource("whatever")).toBe(false);
  });

  it("derives a job label that is stable and legal", () => {
    const jobId = jobIdForAttempt("11111111-2222-3333-4444-555555555555", 3);
    expect(jobId).toBe("job.1111111122223333.3");
    expect(jobId.length).toBeLessThanOrEqual(MAX_JOB_ID_LENGTH);
    expect(jobId).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
    expect(jobIdForAttempt("11111111-2222-3333-4444-555555555555", 3)).toBe(jobId);
  });

  it("defaults the sweep to a bounded page", () => {
    expect(DEFAULT_SWEEP_LIMIT).toBe(100);
    expect(MAX_SWEEP_LIMIT).toBe(500);
  });
});

describe("who may say it", () => {
  it("refuses a sweep from anyone but the coordinator", async () => {
    const seeded = await seed();
    await expectApiError(sweep(seeded, at(90), alice), "FORBIDDEN");
    await expectApiError(sweep(seeded, at(90), runnerA), "FORBIDDEN");
  });

  it("refuses a report from anyone but a runner host", async () => {
    const seeded = await seed();
    await expectApiError(report(seeded, {}, at(90), alice), "FORBIDDEN");
    await expectApiError(report(seeded, {}, at(90), coordinator), "FORBIDDEN");
  });
});

describe("a lease that ran out holds its seat", () => {
  it("marks the run held without releasing the seat", async () => {
    const seeded = await seed();
    const outcome = await sweep(seeded);
    expect(outcome.held).toHaveLength(1);
    const record = outcome.held[0];
    expect(record?.decision).toBe("held");
    expect(record?.reason).toBe("lease-expired");
    expect(record?.leaseReleased).toBe(false);
    // 座位没还：租约仍是 active，只是窗口已过。
    expect(await activeLeases(seeded.pool, seeded.runId)).toBe(1);
    expect(await reconcileState(seeded.pool, seeded.runId)).toBe("held");
  });

  it("leaves the work order alone", async () => {
    const seeded = await seed();
    const before = await readOrderRow(seeded.pool, seeded.design.id);
    await sweep(seeded);
    const after = await readOrderRow(seeded.pool, seeded.design.id);
    // 对账不替人做决定：工单还是 running，等证据来了再说。
    expect(after.state).toBe(before.state);
    expect(after.version).toBe(before.version);
  });

  it("keeps the run out of the terminal states", async () => {
    const seeded = await seed();
    await sweep(seeded);
    expect(await runState(seeded.pool, seeded.runId)).toBe("running");
  });

  it("counts the held seat as occupied", async () => {
    const seeded = await seed();
    const before = await occupiedSlots(seeded.pool);
    await sweep(seeded);
    const after = await occupiedSlots(seeded.pool);
    // 租约还在 active 上，所以两种算法都数得到；重点是不能因为 held 而少算。
    expect(after).toBe(before);
    expect(after).toBe(1);
  });

  it("does not sweep a lease that is still inside its window", async () => {
    const seeded = await seed();
    const outcome = await sweep(seeded, at(10));
    expect(outcome.held).toHaveLength(0);
    expect(outcome.scanned).toBe(0);
    expect(await reconcileState(seeded.pool, seeded.runId)).toBeNull();
  });

  it("counts a repeated sweep instead of writing a second row", async () => {
    const seeded = await seed();
    await sweep(seeded);
    const second = await sweep(seeded);
    expect(second.held).toHaveLength(0);
    expect(second.replayed).toHaveLength(1);
    expect(second.replayed[0]?.attempts).toBe(2);
    expect(await ledgerRows(seeded.pool, seeded.runId)).toBe(1);
  });

  it("writes a timeline event the first time only", async () => {
    const seeded = await seed();
    await sweep(seeded);
    await sweep(seeded);
    const rows = await seeded.pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM project_events WHERE type = $1",
      [RUN_RECONCILED_EVENT],
    );
    expect(Number(rows.rows[0]?.n ?? "0")).toBe(1);
  });
});

describe("an expired fence cannot write any more", () => {
  it("refuses a progress report carrying the expired fence", async () => {
    const seeded = await seed();
    await sweep(seeded);
    // 过期不等于撤销：租约行还在，所以报的是「窗口已过」而不是「没有租约」。
    const error = await expectApiError(
      (async () => {
        const { recordProgress } = await import("@rotaryphone/api/reporting/progress-receive");
        return recordProgress(
          { pool: seeded.pool, now: () => at(90) },
          runnerA,
          seeded.runId,
          {
            workerId: seeded.workerId,
            fence: seeded.fence,
            sessionId: "sess-0001",
            slotKey: "run-0001@p1",
            ordinal: 1,
            report: {
              stage: "editing",
              summary: "迟到的进度",
              completed: [],
              nextStep: null,
              blockers: [],
              citations: [],
              evidenceAvailable: true,
              evidenceNote: null,
              idle: false,
              heartbeat: {
                lastSubstantiveAt: at(20).toISOString(),
                heartbeatAt: at(29).toISOString(),
                idleMs: 9000,
              },
              rejectedClaims: [],
              source: "verified",
              generatedAt: at(30).toISOString(),
            },
          },
        );
      })(),
      "RUN_LEASE_EXPIRED",
    );
    expect(refusal(error)).toBe("expired");
  });

  it("lets the runner's own exit proof through but never twice", async () => {
    // confirmStop（RP-Q12）读的是租约行本身，不看窗口——它允许「宽限期最后
    // 一刻」的迟到证明，代价是同一份证明只能结一次账。所以这里钉住的是
    // 「重复不重开」，而不是「过期一律拒绝」。
    const seeded = await seed();
    await sweep(seeded);
    const first = await confirmStop({ pool: seeded.pool, now: () => at(90) }, runnerA, seeded.runId, {
      workerId: seeded.workerId,
      fence: seeded.fence,
      jobId: jobIdForAttempt(seeded.runId, 1),
      status: "exited",
      exitCode: 0,
      source: "native-oci-exit",
    });
    // RP-Q12 的活体通道认这份证明：来源确定、状态 exited、退出码齐了。
    expect(first.leaseReleased).toBe(true);
    const second = await confirmStop({ pool: seeded.pool, now: () => at(95) }, runnerA, seeded.runId, {
      workerId: seeded.workerId,
      fence: seeded.fence,
      jobId: jobIdForAttempt(seeded.runId, 1),
      status: "exited",
      exitCode: 0,
      source: "native-oci-exit",
    });
    expect(second.replayed).toBe(true);
    expect(second.leaseReleased).toBe(false);
    // 账本里只有扫描写的那一笔 held：活体通道结账不经过对账账本。
    expect(await ledgerRows(seeded.pool, seeded.runId)).toBe(1);
  });
});

describe("unknown is not the same as stopped", () => {
  it("holds when the supervisor says the state is unknown", async () => {
    const seeded = await seed();
    await sweep(seeded);
    const outcome = await report(seeded, { status: "unknown", exitCode: null });
    expect(outcome.reconciliation.decision).toBe("held");
    expect(outcome.reconciliation.reason).toBe("state-unknown");
    expect(outcome.replayed).toBe(false);
    expect(await activeLeases(seeded.pool, seeded.runId)).toBe(1);
    expect(await runState(seeded.pool, seeded.runId)).toBe("running");
  });

  it("holds when the container is merely created", async () => {
    const seeded = await seed();
    await sweep(seeded);
    const outcome = await report(seeded, { status: "created", exitCode: null });
    expect(outcome.reconciliation.decision).toBe("held");
    expect(outcome.reconciliation.reason).toBe("not-yet-exited");
  });

  it("holds when it is still running", async () => {
    const seeded = await seed();
    await sweep(seeded);
    const outcome = await report(seeded, { status: "running", exitCode: null });
    expect(outcome.reconciliation.decision).toBe("held");
    expect(outcome.reconciliation.reason).toBe("not-yet-exited");
  });

  it("holds when exited but the exit code is missing", async () => {
    const seeded = await seed();
    await sweep(seeded);
    const outcome = await report(seeded, { status: "exited", exitCode: null });
    // 退出码缺失时无法证明它是自己退的；宁可占着座位。
    expect(outcome.reconciliation.decision).toBe("held");
    expect(outcome.reconciliation.reason).toBe("state-unknown");
    expect(await activeLeases(seeded.pool, seeded.runId)).toBe(1);
  });

  it("will not let the runner's own word settle it", async () => {
    const seeded = await seed();
    await sweep(seeded);
    const error = await expectApiError(
      report(seeded, { status: "exited", exitCode: 0, source: "runner-reported" }),
      "FORBIDDEN",
    );
    expect(refusal(error)).toBe("untrusted-source");
  });
});

describe("a confirmed exit gives the seat back", () => {
  it("releases the lease and retires the run", async () => {
    const seeded = await seed();
    await sweep(seeded);
    const outcome = await report(seeded, { status: "exited", exitCode: 0 });
    expect(outcome.reconciliation.decision).toBe("released");
    expect(outcome.reconciliation.reason).toBe("exit-confirmed");
    expect(outcome.reconciliation.leaseReleased).toBe(true);
    expect(await activeLeases(seeded.pool, seeded.runId)).toBe(0);
    expect(await runState(seeded.pool, seeded.runId)).toBe("lost");
    expect(await reconcileState(seeded.pool, seeded.runId)).toBe("lost");
    expect(await occupiedSlots(seeded.pool)).toBe(0);
  });

  it("parks the work order so a human can decide", async () => {
    const seeded = await seed();
    await sweep(seeded);
    await report(seeded, { status: "exited", exitCode: 1 });
    const order = await readOrderRow(seeded.pool, seeded.design.id);
    // 退出证明证明的是「它停了」，不是「它做完了」，所以转 blocked 而不是 review。
    expect(order.state).toBe("blocked");
  });

  it("refuses to settle a lease that is still alive", async () => {
    const seeded = await seed();
    // 没扫过、窗口也没过：owner 还能说话，对账轮不到它。
    const error = await expectApiError(
      report(seeded, { status: "exited", exitCode: 0 }, at(10)),
      "CONFLICT",
    );
    expect(refusal(error)).toBe("lease-still-live");
  });

  it("refuses a fence that belongs to nobody", async () => {
    const seeded = await seed();
    await sweep(seeded);
    const error = await expectApiError(
      report(seeded, { fence: "999999" }),
      "CONFLICT",
    );
    expect(refusal(error)).toBe("fence-mismatch");
  });

  it("refuses a worker that did not claim the run", async () => {
    const seeded = await seed();
    await sweep(seeded);
    const error = await expectApiError(report(seeded, { workerId: "worker-9" }), "CONFLICT");
    expect(refusal(error)).toBe("worker-mismatch");
  });

  it("refuses a job label that belongs to another attempt", async () => {
    const seeded = await seed();
    await sweep(seeded);
    // 第一次上报立下锚点，之后换个标签来认领同一只容器必须被拒。
    await report(seeded, { status: "unknown", exitCode: null });
    const error = await expectApiError(
      report(seeded, { jobId: "job.someone-else.1", status: "exited", exitCode: 0 }, at(100)),
      "CONFLICT",
    );
    expect(refusal(error)).toBe("job-mismatch");
  });

  it("refuses a run that some other path already retired", async () => {
    // 别的路径（取消、另一次对账）已经把 run 推到终态：这里没有账可结。
    const seeded = await seed();
    await seeded.pool.query(
      "UPDATE runs SET state = 'canceled', canceled_at = now() WHERE id = $1",
      [seeded.runId],
    );
    const error = await expectApiError(
      reportReconciled({ pool: seeded.pool, now: () => at(90) }, runnerA, seeded.runId, {
        jobId: jobIdForAttempt(seeded.runId, 1),
        status: "exited",
        exitCode: 0,
        source: "supervisor-observed",
        fence: seeded.fence,
        workerId: seeded.workerId,
      }),
      "CONFLICT",
    );
    expect(refusal(error)).toBe("run-terminal");
  });
});

describe("the same proof twice changes nothing", () => {
  it("replays the release without moving anything", async () => {
    const seeded = await seed();
    await sweep(seeded);
    const first = await report(seeded, { status: "exited", exitCode: 0 });
    const orderAfterFirst = await readOrderRow(seeded.pool, seeded.design.id);
    const second = await report(seeded, { status: "exited", exitCode: 0 });
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.reconciliation.id).toBe(first.reconciliation.id);
    expect(second.reconciliation.attempts).toBe(2);
    const orderAfterSecond = await readOrderRow(seeded.pool, seeded.design.id);
    expect(orderAfterSecond.version).toBe(orderAfterFirst.version);
    // 账本里是两笔：扫描记的 held，上报记的 released。重放不写第三笔。
    expect(await ledgerRows(seeded.pool, seeded.runId)).toBe(2);
  });

  it("does not reopen a released run when a held proof arrives afterwards", async () => {
    const seeded = await seed();
    await sweep(seeded);
    await report(seeded, { status: "exited", exitCode: 0 });
    const late = await report(seeded, { status: "unknown", exitCode: null });
    // 已经结过账的尝试不改判：这条 run 已经 lost，座位已经还了。
    expect(late.replayed).toBe(true);
    expect(late.reconciliation.decision).toBe("released");
    expect(await runState(seeded.pool, seeded.runId)).toBe("lost");
    expect(await activeLeases(seeded.pool, seeded.runId)).toBe(0);
  });

  it("keeps the seat count steady across a replay", async () => {
    const seeded = await seed();
    await sweep(seeded);
    await report(seeded, { status: "exited", exitCode: 0 });
    const before = await occupiedSlots(seeded.pool);
    await report(seeded, { status: "exited", exitCode: 0 });
    expect(await occupiedSlots(seeded.pool)).toBe(before);
    expect(before).toBe(0);
  });
});

describe("the minimum reproduction from the ticket", () => {
  it("walks unknown then stopped and only frees the seat on the second look", async () => {
    const seeded = await seed();

    // 第一次：supervisor 说不知道。
    const swept = await sweep(seeded);
    expect(swept.held).toHaveLength(1);
    const first = await report(seeded, { status: "unknown", exitCode: null });
    expect(first.reconciliation.decision).toBe("held");
    expect(await activeLeases(seeded.pool, seeded.runId)).toBe(1);
    expect(await occupiedSlots(seeded.pool)).toBe(1);

    // 座位没还，所以第二张工单领不到东西——「未知作业不二次领取」。
    const blocked = await claimRun(
      { pool: seeded.pool, now: () => at(120), services: grants(seeded.projectId) },
      runnerA,
      { instances: ["codex-primary"], workerId: "worker-2" },
    );
    expect(blocked.claim).toBeNull();

    // 迟到上报：旧 fence 在别的通道上已经写不进任何东西了。这里用进度
    // 回报验——它走 requireLease，会如实报 expired。
    const late = await expectApiError(
      (async () => {
        const { recordProgress } = await import("@rotaryphone/api/reporting/progress-receive");
        return recordProgress({ pool: seeded.pool, now: () => at(130) }, runnerA, seeded.runId, {
          workerId: seeded.workerId,
          fence: seeded.fence,
          sessionId: "sess-0001",
          slotKey: "run-0001@p2",
          ordinal: 2,
          report: {
            stage: "editing",
            summary: "迟到的进度",
            completed: [],
            nextStep: null,
            blockers: [],
            citations: [],
            evidenceAvailable: true,
            evidenceNote: null,
            idle: false,
            heartbeat: {
              lastSubstantiveAt: at(20).toISOString(),
              heartbeatAt: at(29).toISOString(),
              idleMs: 9000,
            },
            rejectedClaims: [],
            source: "verified",
            generatedAt: at(30).toISOString(),
          },
        });
      })(),
      "RUN_LEASE_EXPIRED",
    );
    expect(refusal(late)).toBe("expired");

    // 第二次：supervisor 说停了。
    const second = await report(seeded, { status: "exited", exitCode: 2 }, at(140));
    expect(second.reconciliation.decision).toBe("released");
    expect(await activeLeases(seeded.pool, seeded.runId)).toBe(0);
    expect(await occupiedSlots(seeded.pool)).toBe(0);

    // 再重放同一份证明：容量与终态都不变。
    const again = await report(seeded, { status: "exited", exitCode: 2 }, at(150));
    expect(again.replayed).toBe(true);
    expect(await occupiedSlots(seeded.pool)).toBe(0);
    expect(await runState(seeded.pool, seeded.runId)).toBe("lost");
  });
});

describe("reading the ledger", () => {
  it("lists held runs for the operator", async () => {
    const seeded = await seed();
    await sweep(seeded);
    const held = await listHeldRuns(seeded.pool);
    expect(held).toHaveLength(1);
    expect(held[0]?.runId).toBe(seeded.runId);
    expect(held[0]?.reconcileState).toBe("held");
  });

  it("drops a run from the held list once it is settled", async () => {
    const seeded = await seed();
    await sweep(seeded);
    await report(seeded, { status: "exited", exitCode: 0 });
    const held = await listHeldRuns(seeded.pool);
    expect(held).toHaveLength(0);
  });

  it("tells a caller whether a run is being held", async () => {
    const seeded = await seed();
    expect(await runIsHeld(seeded.pool, seeded.runId)).toBe(false);
    await sweep(seeded);
    expect(await runIsHeld(seeded.pool, seeded.runId)).toBe(true);
  });

  it("reports the latest decision for a run", async () => {
    const seeded = await seed();
    await sweep(seeded);
    const latest = await readReconciliation(seeded.pool, seeded.runId);
    expect(latest?.decision).toBe("held");
    expect(latest?.reason).toBe("lease-expired");
  });

  it("handles a run that was never reconciled", async () => {
    const seeded = await seed();
    expect(await readReconciliation(seeded.pool, seeded.runId)).toBeNull();
    expect(await ledgerRows(seeded.pool, seeded.runId)).toBe(0);
  });

  it("shows the history to a project member only", async () => {
    const seeded = await seed();
    await sweep(seeded);
    const history = await listReconciliations(deps(seeded.pool), bob, seeded.runId);
    expect(history).toHaveLength(1);
    await expectApiError(
      listReconciliations(deps(seeded.pool), { kind: "human", id: "eve@example.test" }, seeded.runId),
      "NOT_FOUND",
    );
  });

  it("refuses a history read for an unknown run", async () => {
    const seeded = await seed();
    await expectApiError(
      listReconciliations(deps(seeded.pool), alice, "00000000-0000-4000-8000-000000000000"),
      "NOT_FOUND",
    );
  });
});

describe("the job anchor", () => {
  it("starts with nothing recorded and never guesses", async () => {
    const seeded = await seed();
    const anchors = await jobAnchors(seeded.pool, seeded.runId, 1);
    // 控制面算不出 supervisor 起的标签，所以第一次报告前它一无所知。
    expect(anchors.size).toBe(0);
  });

  it("remembers a label once a proof carried it", async () => {
    const seeded = await seed();
    await sweep(seeded);
    // 首次上报可以带一个非规范标签——它就此成为锚点。
    const outcome = await report(seeded, { jobId: "job.adopted-0001.1", status: "unknown" });
    expect(outcome.reconciliation.jobId).toBe("job.adopted-0001.1");
    const anchors = await jobAnchors(seeded.pool, seeded.runId, 1);
    expect(anchors.has("job.adopted-0001.1")).toBe(true);
    // 锚点立住之后，换一个名字来认领同一只容器必须被拒。
    const error = await expectApiError(
      report(seeded, { jobId: "job.impostor.1", status: "exited", exitCode: 0 }),
      "CONFLICT",
    );
    expect(refusal(error)).toBe("job-mismatch");
  });
});

describe("input is taken literally", () => {
  it("refuses a malformed job label", async () => {
    const seeded = await seed();
    await expectApiError(report(seeded, { jobId: "bad label!" }), "VALIDATION_FAILED");
  });

  it("refuses an unknown status", async () => {
    const seeded = await seed();
    await expectApiError(report(seeded, { status: "exploded" as never }), "VALIDATION_FAILED");
  });

  it("refuses an unknown source", async () => {
    const seeded = await seed();
    await expectApiError(report(seeded, { source: "carrier-pigeon" as never }), "VALIDATION_FAILED");
  });

  it("refuses an exit code outside 0-255", async () => {
    const seeded = await seed();
    await expectApiError(report(seeded, { exitCode: 3000 }), "VALIDATION_FAILED");
    await expectApiError(report(seeded, { exitCode: -1 }), "VALIDATION_FAILED");
  });

  it("refuses a fence that is not a positive integer", async () => {
    const seeded = await seed();
    await expectApiError(report(seeded, { fence: "0" }), "VALIDATION_FAILED");
    await expectApiError(report(seeded, { fence: "-3" }), "VALIDATION_FAILED");
    await expectApiError(report(seeded, { fence: "abc" }), "VALIDATION_FAILED");
  });

  it("refuses an oversized worker id", async () => {
    const seeded = await seed();
    await expectApiError(report(seeded, { workerId: "w".repeat(201) }), "VALIDATION_FAILED");
  });

  it("refuses a bad limit on the sweep", async () => {
    const seeded = await seed();
    await expectApiError(sweep(seeded, at(90), coordinator, 0), "VALIDATION_FAILED");
    await expectApiError(sweep(seeded, at(90), coordinator, MAX_SWEEP_LIMIT + 1), "VALIDATION_FAILED");
  });

  it("refuses an unparseable observedAt", async () => {
    const seeded = await seed();
    await expectApiError(report(seeded, { observedAt: "yesterday" }), "VALIDATION_FAILED");
  });
});

describe("the database refuses the impossible", () => {
  it("will not let a held decision release the lease", async () => {
    const seeded = await seed();
    await sweep(seeded);
    await expect(
      seeded.pool.query(
        `INSERT INTO run_reconciliations (
           id, project_id, run_id, work_order_id, attempt, decision, reason,
           previous_run_state, next_run_state, previous_order_state,
           next_order_state, lease_released, observed_at, recorded_by
         ) VALUES (gen_random_uuid(), $1, $2, $3, 1, 'held', 'state-unknown',
                   'running', 'running', 'running', 'running', true, now(), 'x')`,
        [seeded.projectId, seeded.runId, seeded.design.id],
      ),
    ).rejects.toThrow(/run_reconciliations_release_consistency|violates check constraint/);
  });

  it("will not let an exit-confirmed decision hold the seat", async () => {
    const seeded = await seed();
    await expect(
      seeded.pool.query(
        `INSERT INTO run_reconciliations (
           id, project_id, run_id, work_order_id, attempt, decision, reason,
           previous_run_state, next_run_state, previous_order_state,
           next_order_state, lease_released, observed_at, recorded_by
         ) VALUES (gen_random_uuid(), $1, $2, $3, 1, 'held', 'exit-confirmed',
                   'running', 'running', 'running', 'running', false, now(), 'x')`,
        [seeded.projectId, seeded.runId, seeded.design.id],
      ),
    ).rejects.toThrow(/run_reconciliations_reason_matches_decision|violates check constraint/);
  });

  it("will not let an unknown decision in", async () => {
    const seeded = await seed();
    await expect(
      seeded.pool.query(
        `INSERT INTO run_reconciliations (
           id, project_id, run_id, work_order_id, attempt, decision, reason,
           previous_run_state, next_run_state, previous_order_state,
           next_order_state, lease_released, observed_at, recorded_by
         ) VALUES (gen_random_uuid(), $1, $2, $3, 1, 'maybe', 'lease-expired',
                   'running', 'running', 'running', 'running', false, now(), 'x')`,
        [seeded.projectId, seeded.runId, seeded.design.id],
      ),
    ).rejects.toThrow(/run_reconciliations_decision_known|violates check constraint/);
  });

  it("keeps reconcile_state and reconciled_at together", async () => {
    const seeded = await seed();
    await expect(
      seeded.pool.query("UPDATE runs SET reconcile_state = 'held' WHERE id = $1", [seeded.runId]),
    ).rejects.toThrow(/runs_reconciled_has_timestamp|violates check constraint/);
  });

  it("refuses a reconcile_state it does not know", async () => {
    const seeded = await seed();
    await expect(
      seeded.pool.query(
        "UPDATE runs SET reconcile_state = 'lost-ish', reconciled_at = now() WHERE id = $1",
        [seeded.runId],
      ),
    ).rejects.toThrow(/runs_reconcile_state_known|violates check constraint/);
  });
});
