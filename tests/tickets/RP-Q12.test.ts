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
import { cancelWorkOrder, type CancelResult } from "@rotaryphone/api/dispatch/cancel";
import {
  DEFINITIVE_SOURCES,
  DEFAULT_PROOF_PAGE_SIZE,
  EXIT_SOURCES,
  EXIT_STATUSES,
  HELD_REASONS,
  MAX_PROOF_PAGE_SIZE,
  PROOF_DISPOSITIONS,
  RUN_STOPPED_EVENT,
  STOP_REPORTER_KIND,
  STOP_REFUSAL_REASONS,
  confirmStop,
  countUnsettledRuns,
  hasStoppedProof,
  holdsSlot,
  judgeProof,
  listExitProofs,
  readExitProof,
  readHeldProofs,
  readRunSettlement,
  type StopConfirmation,
  type StopConfirmationDeps,
} from "@rotaryphone/api/dispatch/stop-confirmation";
import { capabilities } from "@rotaryphone/contracts";

/**
 * 退出证明是释放槽位的唯一凭据。
 *
 * 三条验收都落在数据库能看见的差别上，所以这一组跑真 PostgreSQL：
 *
 *  1. 重复证明无二次释放——同 attempt 的第二份证明只加 attempts，租约早已 released；
 *  2. 退出未知不取消状态、不释放容量——held 的行写进去了，run 与工单一个字没动；
 *  3. 旧运行不能覆盖当前工单——迟到的证明只能结束它自己的 run。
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
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-Q12 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 6): Promise<{ pool: Pool }> {
  const schema = `rp_q12_${process.pid}_${schemaCounter++}`;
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
  runId: string | null;
  workerId: string | null;
  fence: string | null;
}

/**
 * 一条已派工、可领取的工单。
 *
 * `claim: false` 用来造「从未领取」的 run——那种 run 没有容器，也没有
 * 退出可言，上报应该被拒。
 */
async function seed(options: { claim?: boolean; dispatch?: boolean } = {}): Promise<Seeded> {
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

  if (options.dispatch === false) {
    return { pool, projectId: project.id, featureId: feature.id, design, runId: null, workerId: null, fence: null };
  }

  const order = await readOrderRow(pool, design.id);
  const dispatched = await dispatchWorkOrder({ pool }, alice, project.id, design.id, {
    expectedVersion: order.version,
    generation: order.generation,
    commandKey: "dispatch-1",
  });

  if (options.claim === false) {
    return {
      pool,
      projectId: project.id,
      featureId: feature.id,
      design,
      runId: dispatched.runId,
      workerId: null,
      fence: null,
    };
  }

  const proof = await leased({ pool, projectId: project.id });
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
  const row = rows.rows[0];
  if (row === undefined) throw new Error(`run ${runId} vanished`);
  return row.state;
}

async function activeLeases(pool: Pool, runId: string): Promise<number> {
  const rows = await pool.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM run_leases WHERE run_id = $1 AND state = 'active'",
    [runId],
  );
  return Number(rows.rows[0]?.count ?? "0");
}

async function proofRows(pool: Pool, runId: string): Promise<number> {
  const rows = await pool.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM run_exit_proofs WHERE run_id = $1",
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

function deps(pool: Pool, when: Date = T0): StopConfirmationDeps {
  return { pool, now: () => when };
}

/** 把工单推到 canceling、run 推到 stopping，模拟一次已受理的取消。 */
async function canceled(seeded: Seeded): Promise<CancelResult> {
  const order = await readOrderRow(seeded.pool, seeded.design.id);
  return cancelWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
    expectedVersion: order.version,
    reason: "需求方撤回",
  });
}

async function report(
  seeded: Seeded,
  overrides: Partial<Parameters<typeof confirmStop>[3]> = {},
  when: Date = at(30),
  who: Principal = runnerA,
): Promise<StopConfirmation> {
  return confirmStop(deps(seeded.pool, when), who, seeded.runId!, {
    jobId: "job-0001",
    status: "exited",
    exitCode: 0,
    source: "native-oci-exit",
    workerId: seeded.workerId!,
    fence: seeded.fence!,
    ...overrides,
  });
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

describe("RP-Q12 vocabulary", () => {
  it("only lets a runner report an exit", () => {
    expect(STOP_REPORTER_KIND).toBe("runner");
  });

  it("copies the four native container statuses", () => {
    expect([...EXIT_STATUSES]).toEqual(["exited", "running", "created", "unknown"]);
  });

  it("separates the sources that can prove an exit from the one that cannot", () => {
    expect([...EXIT_SOURCES]).toEqual([
      "native-oci-exit",
      "supervisor-observed",
      "runner-reported",
    ]);
    // Runner 自述也收，但不进 definitive 判定：它是 runner 说的，不是宿主看到的。
    expect([...DEFINITIVE_SOURCES]).toEqual(["native-oci-exit", "supervisor-observed"]);
    expect(DEFINITIVE_SOURCES.includes("runner-reported")).toBe(false);
  });

  it("has exactly two settlements", () => {
    expect([...PROOF_DISPOSITIONS]).toEqual(["released", "held"]);
  });

  it("names every reason a proof can be held", () => {
    expect([...HELD_REASONS]).toEqual([
      "exit-code-missing",
      "status-not-exited",
      "source-not-definitive",
      "run-already-terminal",
    ]);
  });

  it("names every reason a proof can be refused", () => {
    expect([...STOP_REFUSAL_REASONS]).toEqual([
      "never-claimed",
      "fence-mismatch",
      "proof-conflict",
    ]);
  });

  it("publishes one event name", () => {
    expect(RUN_STOPPED_EVENT).toBe("run.stopped");
  });

  it("knows which run states hold a slot", () => {
    expect(holdsSlot("claimed")).toBe(true);
    expect(holdsSlot("running")).toBe(true);
    expect(holdsSlot("stopping")).toBe(true);
    expect(holdsSlot("queued")).toBe(false);
    expect(holdsSlot("finished")).toBe(false);
    expect(holdsSlot("canceled")).toBe(false);
  });
});

describe("RP-Q12 judging a proof", () => {
  it("releases only when the native side says it exited with a code", () => {
    expect(
      judgeProof({ status: "exited", exitCode: 0, source: "native-oci-exit", runState: "stopping" }),
    ).toEqual({ disposition: "released", reason: null });
  });

  it("accepts a non-zero exit code", () => {
    // 退出码是结果，不是判决：崩了也是停了，槽位照样要还。
    expect(
      judgeProof({ status: "exited", exitCode: 137, source: "supervisor-observed", runState: "running" }),
    ).toEqual({ disposition: "released", reason: null });
  });

  it("holds a proof with no exit code", () => {
    expect(
      judgeProof({ status: "exited", exitCode: null, source: "native-oci-exit", runState: "stopping" }),
    ).toEqual({ disposition: "held", reason: "exit-code-missing" });
  });

  it("holds a proof that is not an exit", () => {
    for (const status of ["running", "created", "unknown"] as const) {
      expect(
        judgeProof({ status, exitCode: 0, source: "native-oci-exit", runState: "running" }),
      ).toEqual({ disposition: "held", reason: "status-not-exited" });
    }
  });

  it("holds a proof that only the runner itself reported", () => {
    expect(
      judgeProof({ status: "exited", exitCode: 0, source: "runner-reported", runState: "running" }),
    ).toEqual({ disposition: "held", reason: "source-not-definitive" });
  });

  it("holds anything arriving after the run already settled", () => {
    for (const runState of ["finished", "lost", "canceled"]) {
      expect(
        judgeProof({ status: "exited", exitCode: 0, source: "native-oci-exit", runState }),
      ).toEqual({ disposition: "held", reason: "run-already-terminal" });
    }
  });

  it("checks the terminal state before the evidence", () => {
    // 顺序有意义：一条已经结账的 run 收到半截证明，理由应当是「早就结了」，
    // 而不是「缺退出码」——后者会让对账去追一个已经有两个答案的问题。
    expect(
      judgeProof({ status: "unknown", exitCode: null, source: "runner-reported", runState: "canceled" }),
    ).toEqual({ disposition: "held", reason: "run-already-terminal" });
  });
});

describe("RP-Q12 releasing a slot", () => {
  it("closes the lease and cancels the order when the exit is proven", async () => {
    const seeded = await seed();
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId!, {
      workerId: seeded.workerId!,
      fence: seeded.fence!,
      nativeSessionId: "sess-0001",
    });
    await canceled(seeded);

    expect(await runState(seeded.pool, seeded.runId!)).toBe("stopping");
    expect(await activeLeases(seeded.pool, seeded.runId!)).toBe(1);
    expect((await readOrderRow(seeded.pool, seeded.design.id)).state).toBe("canceling");

    const proof = await report(seeded);

    expect(proof.disposition).toBe("released");
    expect(proof.reason).toBeNull();
    expect(proof.leaseReleased).toBe(true);
    expect(proof.runStateBefore).toBe("stopping");
    expect(proof.runStateAfter).toBe("canceled");
    expect(proof.orderStateBefore).toBe("canceling");
    expect(proof.orderStateAfter).toBe("canceled");

    expect(await runState(seeded.pool, seeded.runId!)).toBe("canceled");
    expect(await activeLeases(seeded.pool, seeded.runId!)).toBe(0);
    expect((await readOrderRow(seeded.pool, seeded.design.id)).state).toBe("canceled");
  });

  it("records when the run actually stopped", async () => {
    const seeded = await seed();
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId!, {
      workerId: seeded.workerId!,
      fence: seeded.fence!,
      nativeSessionId: "sess-0001",
    });
    await canceled(seeded);
    await report(seeded, { observedAt: at(5).toISOString() }, at(40));

    const rows = await seeded.pool.query<{
      stopped_at: Date | null;
      exit_observed_at: Date | null;
      canceled_at: Date | null;
    }>("SELECT stopped_at, exit_observed_at, canceled_at FROM runs WHERE id = $1", [seeded.runId]);
    const row = rows.rows[0];
    // 收到证明的时刻与宿主看到退出的时刻是两件事，都要留。
    expect(row?.stopped_at?.toISOString()).toBe(at(40).toISOString());
    expect(row?.exit_observed_at?.toISOString()).toBe(at(5).toISOString());
    expect(row?.canceled_at?.toISOString()).toBe(at(40).toISOString());
  });

  it("finishes a run that exited on its own", async () => {
    // 没被取消的运行退出 = 自然结束，不是 canceled。
    const seeded = await seed();
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId!, {
      workerId: seeded.workerId!,
      fence: seeded.fence!,
      nativeSessionId: "sess-0001",
    });

    const proof = await report(seeded);

    expect(proof.runStateBefore).toBe("running");
    expect(proof.runStateAfter).toBe("finished");
    expect(proof.orderStateAfter).toBe("running");
    expect(await runState(seeded.pool, seeded.runId!)).toBe("finished");
    expect(await activeLeases(seeded.pool, seeded.runId!)).toBe(0);
    // 自然结束的 run 不该顺手把工单也结了——结单是 RP-R05 的事。
    expect((await readOrderRow(seeded.pool, seeded.design.id)).state).toBe("running");
  });

  it("frees the slot for the next claim", async () => {
    const seeded = await seed();
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId!, {
      workerId: seeded.workerId!,
      fence: seeded.fence!,
      nativeSessionId: "sess-0001",
    });
    await canceled(seeded);
    expect(await countUnsettledRuns(seeded.pool, seeded.projectId)).toBe(1);

    await report(seeded);

    expect(await countUnsettledRuns(seeded.pool, seeded.projectId)).toBe(0);
  });

  it("writes one project event with scalars only", async () => {
    const seeded = await seed();
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId!, {
      workerId: seeded.workerId!,
      fence: seeded.fence!,
      nativeSessionId: "sess-0001",
    });
    await canceled(seeded);
    await report(seeded, { exitCode: 3 });

    const rows = await seeded.pool.query<{ type: string; summary: Record<string, unknown> }>(
      "SELECT type, summary FROM project_events WHERE resource_id = $1 ORDER BY seq",
      [seeded.runId],
    );
    const stopped = rows.rows.filter((r) => r.type === RUN_STOPPED_EVENT);
    expect(stopped.length).toBe(1);
    expect(stopped[0]?.summary.exitCode).toBe(3);
    expect(stopped[0]?.summary.disposition).toBe("released");
    for (const value of Object.values(stopped[0]?.summary ?? {})) {
      if (value === null) continue;
      expect(["string", "number", "boolean"]).toContain(typeof value);
    }
  });
});

describe("RP-Q12 a proof that leaves things alone", () => {
  it("holds a proof with no exit code and keeps the slot", async () => {
    const seeded = await seed();
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId!, {
      workerId: seeded.workerId!,
      fence: seeded.fence!,
      nativeSessionId: "sess-0001",
    });
    await canceled(seeded);

    const proof = await report(seeded, { exitCode: null });

    expect(proof.disposition).toBe("held");
    expect(proof.reason).toBe("exit-code-missing");
    expect(proof.leaseReleased).toBe(false);
    expect(proof.runStateAfter).toBe("stopping");
    expect(proof.orderStateAfter).toBe("canceling");
    // 状态与容量一个都不能动。
    expect(await runState(seeded.pool, seeded.runId!)).toBe("stopping");
    expect(await activeLeases(seeded.pool, seeded.runId!)).toBe(1);
    expect((await readOrderRow(seeded.pool, seeded.design.id)).state).toBe("canceling");
    expect(await countUnsettledRuns(seeded.pool, seeded.projectId)).toBe(1);
  });

  it("holds a container that is still running", async () => {
    const seeded = await seed();
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId!, {
      workerId: seeded.workerId!,
      fence: seeded.fence!,
      nativeSessionId: "sess-0001",
    });
    await canceled(seeded);

    const proof = await report(seeded, { status: "running", exitCode: null });

    expect(proof.disposition).toBe("held");
    expect(proof.reason).toBe("status-not-exited");
    expect(await activeLeases(seeded.pool, seeded.runId!)).toBe(1);
  });

  it("holds the runner's own word", async () => {
    const seeded = await seed();
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId!, {
      workerId: seeded.workerId!,
      fence: seeded.fence!,
      nativeSessionId: "sess-0001",
    });
    await canceled(seeded);

    const proof = await report(seeded, { source: "runner-reported" });

    expect(proof.disposition).toBe("held");
    expect(proof.reason).toBe("source-not-definitive");
    expect(await activeLeases(seeded.pool, seeded.runId!)).toBe(1);
  });

  it("stores held proofs instead of dropping them", async () => {
    // 「不知道」是对账要读的输入，不是无事发生。
    const seeded = await seed();
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId!, {
      workerId: seeded.workerId!,
      fence: seeded.fence!,
      nativeSessionId: "sess-0001",
    });
    await canceled(seeded);
    await report(seeded, { exitCode: null });

    expect(await proofRows(seeded.pool, seeded.runId!)).toBe(1);
    const held = await readHeldProofs(seeded.pool);
    expect(held.length).toBe(1);
    expect(held[0]?.runId).toBe(seeded.runId);
    expect(held[0]?.reason).toBe("exit-code-missing");
    expect(held[0]?.leaseReleased).toBe(false);
  });

  it("does not mark a held run as stopped", async () => {
    const seeded = await seed();
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId!, {
      workerId: seeded.workerId!,
      fence: seeded.fence!,
      nativeSessionId: "sess-0001",
    });
    await canceled(seeded);
    await report(seeded, { exitCode: null });

    expect(await hasStoppedProof(seeded.pool, seeded.runId!)).toBe(false);
    const settlement = await readRunSettlement(seeded.pool, seeded.runId!);
    expect(settlement?.state).toBe("stopping");
    expect(settlement?.disposition).toBe("held");
    expect(settlement?.leaseState).toBe("active");
  });
});

describe("RP-Q12 repeats do not release twice", () => {
  it("returns the same proof and bumps the counter", async () => {
    const seeded = await seed();
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId!, {
      workerId: seeded.workerId!,
      fence: seeded.fence!,
      nativeSessionId: "sess-0001",
    });
    await canceled(seeded);

    const first = await report(seeded);
    const second = await report(seeded, {}, at(35));

    expect(second.proofId).toBe(first.proofId);
    expect(second.replayed).toBe(true);
    expect(second.attempts).toBe(2);
    // 第二次没有释放任何东西——它只是把同一份证明又收了一遍。
    expect(second.leaseReleased).toBe(false);
    expect(await proofRows(seeded.pool, seeded.runId!)).toBe(1);
  });

  it("refuses a repeat carrying an old attempt's fence", async () => {
    const seeded = await seed();
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId!, {
      workerId: seeded.workerId!,
      fence: seeded.fence!,
      nativeSessionId: "sess-0001",
    });
    await canceled(seeded);
    await report(seeded);

    // 运行又被领取了一次（重新派发），于是有了第 2 次尝试和新的 fence。
    await seeded.pool.query(
      `INSERT INTO run_leases (id, project_id, run_id, instance_id, attempt, worker_id, owner_hash, fence, state, issued_at, lease_until)
       SELECT gen_random_uuid(), project_id, run_id, instance_id, attempt + 1, worker_id, owner_hash, fence + 1000, 'active', issued_at, lease_until + interval '1 hour'
         FROM run_leases WHERE run_id = $1 AND state = 'released' ORDER BY attempt LIMIT 1`,
      [seeded.runId],
    );
    expect(await activeLeases(seeded.pool, seeded.runId!)).toBe(1);

    // 第 1 次的旧 fence 现在指向的是一张早被取代的租约，不能拿来结账。
    const error = await expectApiError(report(seeded, {}, at(40)), "CONFLICT");
    expect((error.details as { reason?: string }).reason).toBe("fence-mismatch");
    // 第 2 次尝试的活动租约没被这次上报碰过。
    expect(await activeLeases(seeded.pool, seeded.runId!)).toBe(1);
  });

  it("refuses a different proof for the same attempt", async () => {
    const seeded = await seed();
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId!, {
      workerId: seeded.workerId!,
      fence: seeded.fence!,
      nativeSessionId: "sess-0001",
    });
    await canceled(seeded);
    await report(seeded, { exitCode: 0 });

    const error = await expectApiError(report(seeded, { exitCode: 9 }, at(35)), "CONFLICT");

    expect((error.details as { reason?: string }).reason).toBe("proof-conflict");
    // 两份矛盾的证明都不能拿来结账；第一份仍然留在库里。
    expect(await proofRows(seeded.pool, seeded.runId!)).toBe(1);
    expect((await readRunSettlement(seeded.pool, seeded.runId!))?.disposition).toBe("released");
  });

  it("counts the conflicting proof so reconciliation can find it", async () => {
    const seeded = await seed();
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId!, {
      workerId: seeded.workerId!,
      fence: seeded.fence!,
      nativeSessionId: "sess-0001",
    });
    await canceled(seeded);
    await report(seeded, { exitCode: 0 });
    await expectApiError(report(seeded, { exitCode: 9 }, at(35)), "CONFLICT");

    const rows = await seeded.pool.query<{ attempts: number }>(
      "SELECT attempts FROM run_exit_proofs WHERE run_id = $1",
      [seeded.runId],
    );
    expect(rows.rows[0]?.attempts).toBe(2);
  });
});

describe("RP-Q12 a stale run cannot move the order", () => {
  it("ends its own run without touching the order", async () => {
    const seeded = await seed();
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId!, {
      workerId: seeded.workerId!,
      fence: seeded.fence!,
      nativeSessionId: "sess-0001",
    });
    await canceled(seeded);

    // 工单已经不在 canceling 上了：对账把一次「进程状态未知」判成 blocked
    // （`mark_unknown`），而容器其实还在慢慢退出。之后那份真实的退出证明
    // 到了——它必须结束这条 run，但不能把工单从 blocked 里拽出来：blocked
    // 是人的判定，退出证明没有资格推翻它。
    await seeded.pool.query("UPDATE work_orders SET state = 'blocked', version = version + 1 WHERE id = $1", [
      seeded.design.id,
    ]);

    const proof = await report(seeded);

    expect(proof.disposition).toBe("released");
    expect(proof.runStateAfter).toBe("canceled");
    expect(proof.orderStateBefore).toBe("blocked");
    expect(proof.orderStateAfter).toBe("blocked");
    // 槽位该还的还是要还：容器确实没了。
    expect(await activeLeases(seeded.pool, seeded.runId!)).toBe(0);
    expect((await readOrderRow(seeded.pool, seeded.design.id)).state).toBe("blocked");
  });

  it("does not reopen a settled run", async () => {
    const seeded = await seed();
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId!, {
      workerId: seeded.workerId!,
      fence: seeded.fence!,
      nativeSessionId: "sess-0001",
    });
    await seeded.pool.query("UPDATE runs SET state = 'lost' WHERE id = $1", [seeded.runId]);

    const proof = await report(seeded);

    expect(proof.disposition).toBe("held");
    expect(proof.reason).toBe("run-already-terminal");
    expect(await runState(seeded.pool, seeded.runId!)).toBe("lost");
  });
});

describe("RP-Q12 refusals", () => {
  it("refuses a human", async () => {
    const seeded = await seed();
    const error = await expectApiError(report(seeded, {}, at(30), alice), "FORBIDDEN");
    expect(error.message).toContain("Runner");
  });

  it("refuses a coordinator", async () => {
    const seeded = await seed();
    await expectApiError(report(seeded, {}, at(30), coordinator), "FORBIDDEN");
  });

  it("refuses a run nobody ever claimed", async () => {
    const seeded = await seed({ claim: false });
    const error = await expectApiError(
      confirmStop(deps(seeded.pool), runnerA, seeded.runId!, {
        jobId: "job-0001",
        status: "exited",
        exitCode: 0,
        source: "native-oci-exit",
        workerId: "worker-1",
        fence: "1",
      }),
      "CONFLICT",
    );
    expect((error.details as { reason?: string }).reason).toBe("never-claimed");
  });

  it("refuses a proof carrying the wrong fence", async () => {
    const seeded = await seed();
    const error = await expectApiError(report(seeded, { fence: "999999" }), "CONFLICT");
    expect((error.details as { reason?: string }).reason).toBe("fence-mismatch");
    expect(await proofRows(seeded.pool, seeded.runId!)).toBe(0);
  });

  it("refuses a proof from a worker that did not claim the run", async () => {
    const seeded = await seed();
    const error = await expectApiError(
      report(seeded, { workerId: "worker-2" }, at(30), runnerB),
      "CONFLICT",
    );
    expect((error.details as { reason?: string }).reason).toBe("fence-mismatch");
  });

  it("refuses an unknown run", async () => {
    const seeded = await seed();
    await expectApiError(
      confirmStop(deps(seeded.pool), runnerA, "99999999-9999-4999-8999-999999999999", {
        jobId: "job-0001",
        status: "exited",
        exitCode: 0,
        source: "native-oci-exit",
        workerId: "worker-1",
        fence: "1",
      }),
      "NOT_FOUND",
    );
  });

  it("refuses a bad status, source or exit code before touching the database", async () => {
    const seeded = await seed();
    await expectApiError(report(seeded, { status: "finished" }), "VALIDATION_FAILED");
    await expectApiError(report(seeded, { source: "trust-me" }), "VALIDATION_FAILED");
    await expectApiError(report(seeded, { exitCode: 300 }), "VALIDATION_FAILED");
    await expectApiError(report(seeded, { jobId: "-bad-" }), "VALIDATION_FAILED");
    expect(await proofRows(seeded.pool, seeded.runId!)).toBe(0);
  });

  it("accepts a fence sent as a number", async () => {
    // 客户端会把 bigint 当数字发过来；拒绝它只会逼出「字符串拼装」的坏习惯。
    const seeded = await seed();
    const proof = await report(seeded, { fence: Number(seeded.fence!) });
    expect(proof.disposition).toBe("released");
    // 读回时 fence 是字符串：库里存的是 bigint，128 位的 fence 用 JS number
    // 读出来会被悄悄截断。
    const read = await readExitProof(deps(seeded.pool), runnerA, seeded.runId!);
    expect(read?.fence).toBe(seeded.fence);
  });
});

describe("RP-Q12 reading back", () => {
  it("returns the latest proof for a run", async () => {
    const seeded = await seed();
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId!, {
      workerId: seeded.workerId!,
      fence: seeded.fence!,
      nativeSessionId: "sess-0001",
    });
    await canceled(seeded);
    await report(seeded);

    const read = await readExitProof(deps(seeded.pool), runnerA, seeded.runId!);
    expect(read?.disposition).toBe("released");
    expect(read?.recordedBy).toBe(runnerA.id);
  });

  it("returns null when nothing was reported", async () => {
    const seeded = await seed();
    expect(await readExitProof(deps(seeded.pool), runnerA, seeded.runId!)).toBeNull();
  });

  it("lets a reader list a project's proofs", async () => {
    const seeded = await seed();
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId!, {
      workerId: seeded.workerId!,
      fence: seeded.fence!,
      nativeSessionId: "sess-0001",
    });
    await canceled(seeded);
    await report(seeded);

    const listed = await listExitProofs(deps(seeded.pool), bob, seeded.projectId);
    expect(listed.length).toBe(1);
    expect(listed[0]?.runId).toBe(seeded.runId);

    const held = await listExitProofs(deps(seeded.pool), bob, seeded.projectId, { disposition: "held" });
    expect(held.length).toBe(0);
  });

  it("refuses a limit outside the range", async () => {
    const seeded = await seed();
    await expectApiError(
      listExitProofs(deps(seeded.pool), bob, seeded.projectId, { limit: 0 }),
      "VALIDATION_FAILED",
    );
    await expectApiError(
      listExitProofs(deps(seeded.pool), bob, seeded.projectId, { limit: MAX_PROOF_PAGE_SIZE + 1 }),
      "VALIDATION_FAILED",
    );
    expect(DEFAULT_PROOF_PAGE_SIZE).toBe(20);
  });

  it("refuses a reader who is not a member", async () => {
    const seeded = await seed();
    await expectApiError(
      listExitProofs(deps(seeded.pool), { kind: "human", id: "stranger@example.test" }, seeded.projectId),
      "NOT_FOUND",
    );
  });

  it("describes the settlement of a run", async () => {
    const seeded = await seed();
    const before = await readRunSettlement(seeded.pool, seeded.runId!);
    expect(before?.state).toBe("claimed");
    expect(before?.leaseState).toBe("active");
    expect(before?.disposition).toBeNull();
    expect(before?.attempt).toBe(1);

    expect(await readRunSettlement(seeded.pool, "99999999-9999-4999-8999-999999999999")).toBeNull();
  });
});

describe("RP-Q12 the tables refuse what the code refuses", () => {
  it("refuses two proofs for one attempt", async () => {
    const seeded = await seed();
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId!, {
      workerId: seeded.workerId!,
      fence: seeded.fence!,
      nativeSessionId: "sess-0001",
    });
    await canceled(seeded);
    await report(seeded);

    await expect(
      seeded.pool.query(
        `INSERT INTO run_exit_proofs (id, project_id, run_id, work_order_id, attempt, worker_id, fence,
           job_id, status, exit_code, source, observed_at, disposition, proof_key, recorded_by,
           run_state_before, run_state_after, order_state_before, order_state_after)
         SELECT gen_random_uuid(), project_id, run_id, work_order_id, attempt, worker_id, fence,
           job_id, 'exited', 1, 'native-oci-exit', now(), 'held', $2, recorded_by,
           run_state_before, run_state_after, order_state_before, order_state_after
           FROM run_exit_proofs WHERE run_id = $1`,
        [seeded.runId, "e".repeat(64)],
      ),
    ).rejects.toThrow(/run_exit_proofs_identity|duplicate key/);
  });

  it("refuses a release with no exit code", async () => {
    const seeded = await seed();
    await expect(
      seeded.pool.query(
        `INSERT INTO run_exit_proofs (id, project_id, run_id, work_order_id, attempt, worker_id, fence,
           job_id, status, exit_code, source, observed_at, disposition, proof_key, recorded_by,
           run_state_before, run_state_after, order_state_before, order_state_after)
         VALUES (gen_random_uuid(), $1, $2, $3, 1, 'w', 1, 'job-0001', 'exited', NULL,
                 'native-oci-exit', now(), 'released', $4, 'runner',
                 'stopping', 'canceled', 'canceling', 'canceled')`,
        [seeded.projectId, seeded.runId, seeded.design.id, "f".repeat(64)],
      ),
    ).rejects.toThrow(/run_exit_proofs_release_needs_exit_code/);
  });

  it("refuses an unknown disposition, status or source", async () => {
    const seeded = await seed();
    const insert = async (column: string, value: string): Promise<void> => {
      const base: Record<string, unknown> = {
        status: "exited",
        source: "native-oci-exit",
        disposition: "held",
        [column]: value,
      };
      await seeded.pool.query(
        `INSERT INTO run_exit_proofs (id, project_id, run_id, work_order_id, attempt, worker_id, fence,
           job_id, status, exit_code, source, observed_at, disposition, proof_key, recorded_by,
           run_state_before, run_state_after, order_state_before, order_state_after)
         VALUES (gen_random_uuid(), $1, $2, $3, 1, 'w', 1, 'job-0001', $4, 0, $5, now(), $6, $7, 'runner',
                 'running', 'running', 'running', 'running')`,
        [
          seeded.projectId,
          seeded.runId,
          seeded.design.id,
          base.status,
          base.source,
          base.disposition,
          "a".repeat(64),
        ],
      );
    };

    await expect(insert("status", "paused")).rejects.toThrow(/run_exit_proofs_status_known/);
    await expect(insert("source", "vibes")).rejects.toThrow(/run_exit_proofs_source_known/);
    await expect(insert("disposition", "maybe")).rejects.toThrow(/run_exit_proofs_disposition_known/);
  });

  it("refuses a proof key that is not a sha256", async () => {
    const seeded = await seed();
    await expect(
      seeded.pool.query(
        `INSERT INTO run_exit_proofs (id, project_id, run_id, work_order_id, attempt, worker_id, fence,
           job_id, status, exit_code, source, observed_at, disposition, proof_key, recorded_by,
           run_state_before, run_state_after, order_state_before, order_state_after)
         VALUES (gen_random_uuid(), $1, $2, $3, 1, 'w', 1, 'job-0001', 'exited', 0,
                 'native-oci-exit', now(), 'held', 'not-a-hash', 'runner',
                 'running', 'running', 'running', 'running')`,
        [seeded.projectId, seeded.runId, seeded.design.id],
      ),
    ).rejects.toThrow(/run_exit_proofs_proof_key_shape/);
  });

  it("refuses a stop_requested run with no request timestamp", async () => {
    const seeded = await seed();
    await expect(
      seeded.pool.query("UPDATE runs SET state = 'stopping', stop_requested_at = NULL WHERE id = $1", [
        seeded.runId,
      ]),
    ).rejects.toThrow(/runs_stopping_has_request/);
  });
});
