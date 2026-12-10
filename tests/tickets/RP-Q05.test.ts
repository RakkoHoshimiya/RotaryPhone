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
  type HarnessInstanceView,
} from "@rotaryphone/api/harness/instances";
import { selectHarness } from "@rotaryphone/api/work-orders/select-harness";
import { dispatchWorkOrder } from "@rotaryphone/api/dispatch/enqueue";
import { CLAIM_EXECUTE_PERMISSION, claimRun, type ClaimOutcome } from "@rotaryphone/api/dispatch/claim";
import { confirmStart } from "@rotaryphone/api/dispatch/start-confirmation";
import {
  ACTIVE_RUN_STATES,
  CANCEL_DISPOSITIONS,
  CANCEL_DISPOSITION_LABELS,
  CANCEL_EVENT,
  CANCEL_PERMISSION,
  MAX_CANCEL_REASON_LENGTH,
  SLOT_HOLDING_RUN_STATES,
  cancelWorkOrder,
  describeCancel,
  listCancelRequests,
  readCancelRequest,
  type CancelDeps,
  type CancelResult,
} from "@rotaryphone/api/dispatch/cancel";
import { capabilities } from "@rotaryphone/contracts";

/**
 * 取消是「预约」，不是「结束」。
 *
 * 三条验收都落在数据库能看见的差别上，所以这一组跑真 PostgreSQL：
 *
 *  1. 取消与完成竞态按相同锁序——两条路径都先拿项目、再拿工单、最后拿 run；
 *  2. 运行中取消尚不释放槽——run 进 stopping，租约照样 active；
 *  3. 重复命令只写一次意图——同一 run 只有一行，重复只把 attempts 加一。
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
  ["060-harness-instances", "060-harness-instances.sql"],
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-Q05 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 6): Promise<{ pool: Pool }> {
  const schema = `rp_q05_${process.pid}_${schemaCounter++}`;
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
const erin: Principal = { kind: "human", id: "erin@example.test" };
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
  instance: HarnessInstanceView;
  runId: string | null;
}

/**
 * 一条可取消的工单与它的 run。
 *
 * `dispatch: false` 用来造「没有 run 的工单」：ready 状态下取消走的是
 * `ready --cancel--> canceled`，不碰 runs 表。
 */
async function seed(options: { claim?: boolean; dispatch?: boolean } = {}): Promise<Seeded> {
  const { pool } = await freshSchema();
  const project = await createProject(alice, { slug: "alpha", name: "Alpha", timeZone: "Asia/Shanghai" }, { pool });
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
    return { pool, projectId: project.id, featureId: feature.id, design, instance, runId: null };
  }

  const order = await readOrderRow(pool, design.id);
  const dispatched = await dispatchWorkOrder({ pool }, alice, project.id, design.id, {
    expectedVersion: order.version,
    generation: order.generation,
    commandKey: "dispatch-1",
  });

  if (options.claim === true) {
    await leased({ pool, projectId: project.id });
  }

  return {
    pool,
    projectId: project.id,
    featureId: feature.id,
    design,
    instance,
    runId: dispatched.runId,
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

async function stopRequests(pool: Pool, workOrderId: string): Promise<number> {
  const rows = await pool.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM run_stop_requests WHERE work_order_id = $1",
    [workOrderId],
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

function deps(pool: Pool, when: Date = T0): CancelDeps {
  return { pool, now: () => when };
}

async function cancel(
  seeded: { pool: Pool; projectId: string },
  who: Principal,
  workOrderId: string,
  options: { reason?: string; commandKey?: string; expectedVersion?: number } = {},
): Promise<CancelResult> {
  const order = await readOrderRow(seeded.pool, workOrderId);
  return cancelWorkOrder(deps(seeded.pool), who, seeded.projectId, workOrderId, {
    expectedVersion: options.expectedVersion ?? order.version,
    reason: options.reason ?? "需求方撤回",
    commandKey: options.commandKey,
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

describe("RP-Q05 vocabulary", () => {
  it("names the three ways a cancel can land", () => {
    expect([...CANCEL_DISPOSITIONS]).toEqual([
      "canceled-unclaimed",
      "stop-requested",
      "canceled-without-run",
    ]);
  });

  it("labels every disposition", () => {
    for (const value of CANCEL_DISPOSITIONS) {
      expect(CANCEL_DISPOSITION_LABELS[value]).toBeTruthy();
    }
  });

  it("separates the states that hold a slot from the ones that do not", () => {
    // queued 没有进程、没有租约：取消它是可以原子结束的。
    expect([...ACTIVE_RUN_STATES]).toEqual(["queued", "claimed", "running", "stopping"]);
    expect([...SLOT_HOLDING_RUN_STATES]).toEqual(["claimed", "running", "stopping"]);
    for (const value of SLOT_HOLDING_RUN_STATES) {
      expect([...ACTIVE_RUN_STATES]).toContain(value);
    }
    expect([...SLOT_HOLDING_RUN_STATES]).not.toContain("queued");
  });

  it("stops a run as dispatch authority, not as an edit", () => {
    // 能改文案不等于能拔插头。
    expect(CANCEL_PERMISSION).toBe("workOrder.dispatch");
  });

  it("publishes the event type it writes", () => {
    expect(CANCEL_EVENT).toBe("work_order.cancel_requested");
    expect(CANCEL_EVENT).toMatch(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
  });

  it("caps the reason at what the column allows", () => {
    expect(MAX_CANCEL_REASON_LENGTH).toBe(500);
  });
});

/* ================================================================== */

describe("RP-Q05 cancelling a queued run", () => {
  it("ends both the queue entry and the order", async () => {
    const seeded = await seed();
    const runId = seeded.runId!;
    expect(await runState(seeded.pool, runId)).toBe("queued");

    const result = await cancel(seeded, alice, seeded.design.id);

    expect(result.disposition).toBe("canceled-unclaimed");
    expect(result.leaseReleased).toBe(true);
    expect(result.runStateBefore).toBe("queued");
    expect(result.runState).toBe("canceled");
    expect(result.workOrderState).toBe("canceled");
    expect(await runState(seeded.pool, runId)).toBe("canceled");
    expect((await readOrderRow(seeded.pool, seeded.design.id)).state).toBe("canceled");
  });

  it("stamps canceled_at on the run it ends", async () => {
    const seeded = await seed();
    await cancel(seeded, alice, seeded.design.id);
    const rows = await seeded.pool.query<{ canceled_at: Date | null; stop_requested_at: Date | null }>(
      "SELECT canceled_at, stop_requested_at FROM runs WHERE id = $1",
      [seeded.runId],
    );
    expect(rows.rows[0]?.canceled_at).not.toBeNull();
    // 从未进入停止窗口：没有 stop_requested_at。
    expect(rows.rows[0]?.stop_requested_at).toBeNull();
  });

  it("leaves no lease behind because there never was one", async () => {
    const seeded = await seed();
    await cancel(seeded, alice, seeded.design.id);
    expect(await activeLeases(seeded.pool, seeded.runId!)).toBe(0);
  });
});

/* ================================================================== */

describe("RP-Q05 cancelling a claimed run", () => {
  it("writes the intent and keeps the slot", async () => {
    const seeded = await seed({ claim: true });
    const runId = seeded.runId!;
    expect(await runState(seeded.pool, runId)).toBe("claimed");
    expect(await activeLeases(seeded.pool, runId)).toBe(1);

    const result = await cancel(seeded, alice, seeded.design.id);

    expect(result.disposition).toBe("stop-requested");
    expect(result.leaseReleased).toBe(false);
    expect(result.runState).toBe("stopping");
    expect(result.runStateBefore).toBe("claimed");
    expect(result.workOrderState).toBe("canceling");
    expect(result.stopRequestedAt).not.toBeNull();
    expect(await runState(seeded.pool, runId)).toBe("stopping");
    expect((await readOrderRow(seeded.pool, seeded.design.id)).state).toBe("canceling");
  });

  it("does not release the lease it does not own", async () => {
    const seeded = await seed({ claim: true });
    await cancel(seeded, alice, seeded.design.id);
    // 槽位释放要等 RP-Q12 的退出证明；取消只写意图。
    expect(await activeLeases(seeded.pool, seeded.runId!)).toBe(1);
  });

  it("keeps the stop window anchored at the first request", async () => {
    const seeded = await seed({ claim: true });
    const first = await cancel(seeded, alice, seeded.design.id);
    const again = await cancelWorkOrder(deps(seeded.pool, at(30)), alice, seeded.projectId, seeded.design.id, {
      expectedVersion: first.version,
      reason: "再点一次",
    });
    const rows = await seeded.pool.query<{ stop_requested_at: Date }>(
      "SELECT stop_requested_at FROM runs WHERE id = $1",
      [seeded.runId],
    );
    expect(again.stopRequestedAt).not.toBeNull();
    // 重复取消不改第一次的时刻——停止窗口不因重试而延长。
    expect(rows.rows[0]?.stop_requested_at.toISOString()).toBe(first.requestedAt);
  });
});

/* ================================================================== */

describe("RP-Q05 cancelling a running order", () => {
  it("moves a running order to canceling and the run to stopping", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId!, {
      workerId: proof.workerId,
      fence: proof.fence,
      nativeSessionId: "sess-0001",
    });
    expect(await runState(seeded.pool, seeded.runId!)).toBe("running");
    expect((await readOrderRow(seeded.pool, seeded.design.id)).state).toBe("running");

    const result = await cancel(seeded, alice, seeded.design.id);

    expect(result.disposition).toBe("stop-requested");
    expect(result.runStateBefore).toBe("running");
    expect(result.runState).toBe("stopping");
    expect(result.workOrderState).toBe("canceling");
    expect(await activeLeases(seeded.pool, seeded.runId!)).toBe(1);
  });

  it("a late native confirmation after a cancel only records a diagnosis", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    await cancel(seeded, alice, seeded.design.id);
    // Q04 在停止窗口里收到的回执：写诊断，不往回拽状态。
    const confirmation = await confirmStart(deps(seeded.pool, at(10)), runnerA, seeded.runId!, {
      workerId: proof.workerId,
      fence: proof.fence,
      nativeSessionId: "sess-late",
    });
    expect(confirmation.disposition).toBe("diagnostic");
    expect(await runState(seeded.pool, seeded.runId!)).toBe("stopping");
  });
});

/* ================================================================== */

describe("RP-Q05 the order that never had a run", () => {
  it("cancels a ready order without writing a run", async () => {
    const seeded = await seed({ dispatch: false });
    const result = await cancel(seeded, alice, seeded.design.id);

    expect(result.disposition).toBe("canceled-without-run");
    expect(result.runId).toBeNull();
    expect(result.leaseReleased).toBe(false);
    expect(result.workOrderStateBefore).toBe("ready");
    expect(result.workOrderState).toBe("canceled");
    expect((await readOrderRow(seeded.pool, seeded.design.id)).state).toBe("canceled");
    expect(await stopRequests(seeded.pool, seeded.design.id)).toBe(1);
  });
});

/* ================================================================== */

describe("RP-Q05 repeat is not a new fact", () => {
  it("returns the same request and bumps the counter", async () => {
    const seeded = await seed({ claim: true });
    const first = await cancel(seeded, alice, seeded.design.id);
    const second = await cancelWorkOrder(deps(seeded.pool, at(5)), alice, seeded.projectId, seeded.design.id, {
      expectedVersion: first.version,
      reason: "再点一次",
    });

    expect(second.requestId).toBe(first.requestId);
    expect(second.alreadyRequested).toBe(true);
    expect(second.attempts).toBe(2);
    expect(await stopRequests(seeded.pool, seeded.design.id)).toBe(1);
    // 第二次没有再推进版本。
    expect(second.version).toBe(first.version);
  });

  it("does not add a second event for the repeat", async () => {
    const seeded = await seed({ claim: true });
    const first = await cancel(seeded, alice, seeded.design.id);
    await cancelWorkOrder(deps(seeded.pool, at(5)), alice, seeded.projectId, seeded.design.id, {
      expectedVersion: first.version,
      reason: "再点一次",
    });
    const rows = await seeded.pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM project_events WHERE type = $1",
      [CANCEL_EVENT],
    );
    expect(Number(rows.rows[0]?.count ?? "0")).toBe(1);
  });

  it("replays a repeated command key instead of recording again", async () => {
    const seeded = await seed({ claim: true });
    // 重放必须原样重发那次请求：同一个命令键、同一个 expectedVersion、同一个理由。
    // 换个版本再发同一把键是「另一条命令借用了旧键」，收据会（正确地）回 IDEMPOTENCY_MISMATCH。
    const before = await readOrderRow(seeded.pool, seeded.design.id);
    const first = await cancelWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
      expectedVersion: before.version,
      reason: "需求方撤回",
      commandKey: "cancel-1",
    });
    const replay = await cancelWorkOrder(deps(seeded.pool, at(5)), alice, seeded.projectId, seeded.design.id, {
      expectedVersion: before.version,
      reason: "需求方撤回",
      commandKey: "cancel-1",
    });
    expect(replay.requestId).toBe(first.requestId);
    expect(replay.replayed).toBe(true);
    expect(await stopRequests(seeded.pool, seeded.design.id)).toBe(1);
  });

  it("answers a stale repeat with the stored intent, not with a version error", async () => {
    const seeded = await seed({ claim: true });
    const first = await cancel(seeded, alice, seeded.design.id);
    const again = await cancelWorkOrder(deps(seeded.pool, at(5)), alice, seeded.projectId, seeded.design.id, {
      // 故意给一个过期版本：意图已经记下了，这时报「版本过期」会把事实藏起来。
      expectedVersion: 1,
      reason: "再点一次",
    });
    expect(again.alreadyRequested).toBe(true);
    expect(again.requestId).toBe(first.requestId);
  });
});

/* ================================================================== */

describe("RP-Q05 refusal", () => {
  it("will not cancel a finished order", async () => {
    const seeded = await seed({ dispatch: false });
    await seeded.pool.query("UPDATE work_orders SET state = 'done' WHERE id = $1", [seeded.design.id]);
    const error = await expectApiError(cancel(seeded, alice, seeded.design.id), "CONFLICT");
    expect(error.message).toContain("已完成");
  });

  it("will not cancel an order twice", async () => {
    const seeded = await seed({ dispatch: false });
    await cancel(seeded, alice, seeded.design.id);
    const error = await expectApiError(cancel(seeded, alice, seeded.design.id), "CONFLICT");
    expect(error.message).toContain("已经取消");
  });

  it("reports a stale version before writing anything", async () => {
    const seeded = await seed();
    const current = await readOrderRow(seeded.pool, seeded.design.id);
    const error = await expectApiError(
      cancelWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
        expectedVersion: current.version + 5,
        reason: "过期版本",
      }),
      "STALE_VERSION",
    );
    expect((error.details as { currentVersion: number }).currentVersion).toBe(current.version);
    expect(await stopRequests(seeded.pool, seeded.design.id)).toBe(0);
    expect(await runState(seeded.pool, seeded.runId!)).toBe("queued");
  });

  it("requires a reason", async () => {
    const seeded = await seed();
    await expectApiError(
      cancelWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
        expectedVersion: 1,
        reason: "   ",
      }),
      "VALIDATION_FAILED",
    );
  });

  it("keeps a viewer from stopping the fleet", async () => {
    const seeded = await seed({ claim: true });
    await expectApiError(cancel(seeded, dave, seeded.design.id), "FORBIDDEN");
    expect(await runState(seeded.pool, seeded.runId!)).toBe("claimed");
  });

  it("hides a project the caller is not in", async () => {
    const seeded = await seed();
    await expectApiError(cancel(seeded, erin, seeded.design.id), "NOT_FOUND");
  });
});

/* ================================================================== */

describe("RP-Q05 cancel and claim share one lock order", () => {
  it("resolves a racing claim and cancel into one consistent outcome", async () => {
    const seeded = await seed();
    const order = await readOrderRow(seeded.pool, seeded.design.id);

    const [claimResult, cancelResult] = await Promise.allSettled([
      claim(seeded),
      cancelWorkOrder(deps(seeded.pool), alice, seeded.projectId, seeded.design.id, {
        expectedVersion: order.version,
        reason: "两条路径同时到",
      }),
    ]);

    expect(cancelResult.status).toBe("fulfilled");
    const runId = seeded.runId!;
    const state = await runState(seeded.pool, runId);
    const orderState = (await readOrderRow(seeded.pool, seeded.design.id)).state;

    if (state === "canceled") {
      // 取消先拿到锁：排队结束，领取落空。
      expect(orderState).toBe("canceled");
      expect(await activeLeases(seeded.pool, runId)).toBe(0);
      expect(claimResult.status === "fulfilled" && claimResult.value.claim === null).toBe(true);
    } else {
      // 领取先拿到锁：取消只能写意图，槽位不释放。
      expect(state).toBe("stopping");
      expect(orderState).toBe("canceling");
      expect(await activeLeases(seeded.pool, runId)).toBe(1);
      expect((cancelResult as PromiseFulfilledResult<CancelResult>).value.disposition).toBe("stop-requested");
    }
  });

  it("keeps the intent single even when both requests interleave", async () => {
    const seeded = await seed({ claim: true });
    const first = await cancel(seeded, alice, seeded.design.id);
    await Promise.allSettled([
      cancelWorkOrder(deps(seeded.pool, at(1)), alice, seeded.projectId, seeded.design.id, {
        expectedVersion: first.version,
        reason: "并发重试 A",
      }),
      cancelWorkOrder(deps(seeded.pool, at(2)), alice, seeded.projectId, seeded.design.id, {
        expectedVersion: first.version,
        reason: "并发重试 B",
      }),
    ]);
    expect(await stopRequests(seeded.pool, seeded.design.id)).toBe(1);
  });
});

/* ================================================================== */

describe("RP-Q05 reading the request back", () => {
  it("hands the operator the latest request", async () => {
    const seeded = await seed({ claim: true });
    const result = await cancel(seeded, alice, seeded.design.id);
    const stored = await readCancelRequest(deps(seeded.pool), alice, seeded.projectId, seeded.design.id);
    expect(stored?.requestId).toBe(result.requestId);
    expect(stored?.disposition).toBe("stop-requested");
    expect(stored?.leaseReleased).toBe(false);
    expect(stored?.orderStateAfter).toBe("canceling");
  });

  it("says nothing when nobody asked", async () => {
    const seeded = await seed();
    expect(await readCancelRequest(deps(seeded.pool), alice, seeded.projectId, seeded.design.id)).toBeNull();
  });

  it("lists the project's requests newest first", async () => {
    const seeded = await seed();
    await cancel(seeded, alice, seeded.design.id);
    const listed = await listCancelRequests(deps(seeded.pool), alice, seeded.projectId);
    expect(listed).toHaveLength(1);
  });

  it("bounds the page size", async () => {
    const seeded = await seed();
    await expectApiError(
      listCancelRequests(deps(seeded.pool), alice, seeded.projectId, { limit: 0 }),
      "VALIDATION_FAILED",
    );
  });

  it("describes waiting and finished differently", async () => {
    const running = describeCancel({
      disposition: "stop-requested",
      runState: "stopping",
      attempts: 3,
      alreadyRequested: true,
    });
    expect(running.waiting).toBe(true);
    expect(running.finished).toBe(false);
    expect(running.repeats).toBe(2);

    const queued = describeCancel({
      disposition: "canceled-unclaimed",
      runState: "canceled",
      attempts: 1,
      alreadyRequested: false,
    });
    expect(queued.waiting).toBe(false);
    expect(queued.finished).toBe(true);
    expect(queued.repeats).toBe(0);
  });
});

/* ================================================================== */

describe("RP-Q05 the tables refuse what the code refuses", () => {
  it("refuses a stopping intent that claims to have freed the slot", async () => {
    const seeded = await seed({ claim: true });
    await cancel(seeded, alice, seeded.design.id);
    await expect(
      seeded.pool.query("UPDATE run_stop_requests SET lease_released = true WHERE run_id = $1", [seeded.runId]),
    ).rejects.toThrow(/run_stop_requests_stopping_keeps_lease/);
  });

  it("refuses a run-scoped intent without a run", async () => {
    const seeded = await seed({ claim: true });
    await expect(
      seeded.pool.query(
        `INSERT INTO run_stop_requests
           (id, project_id, run_id, work_order_id, disposition, reason, requested_by,
            order_state_before, order_state_after)
         VALUES (gen_random_uuid(), $1, NULL, $2, 'stop-requested', '理由', 'x', 'running', 'canceling')`,
        [seeded.projectId, seeded.design.id],
      ),
    ).rejects.toThrow(/run_stop_requests_disposition_run/);
  });

  it("refuses a second intent for the same run", async () => {
    const seeded = await seed({ claim: true });
    await cancel(seeded, alice, seeded.design.id);
    await expect(
      seeded.pool.query(
        `INSERT INTO run_stop_requests
           (id, project_id, run_id, work_order_id, disposition, reason, requested_by,
            order_state_before, order_state_after, attempts)
         VALUES (gen_random_uuid(), $1, $2, $3, 'stop-requested', '理由', 'x', 'queued', 'canceling', 1)`,
        [seeded.projectId, seeded.runId, seeded.design.id],
      ),
    ).rejects.toThrow(/run_stop_requests_by_run/);
  });

  it("refuses a stopping run with no request timestamp", async () => {
    const seeded = await seed({ claim: true });
    await expect(
      seeded.pool.query("UPDATE runs SET state = 'stopping' WHERE id = $1", [seeded.runId]),
    ).rejects.toThrow(/runs_stopping_has_request/);
  });

  it("refuses an unknown order state on the request", async () => {
    const seeded = await seed();
    await expect(
      seeded.pool.query(
        `INSERT INTO run_stop_requests
           (id, project_id, run_id, work_order_id, disposition, reason, requested_by,
            order_state_before, order_state_after)
         VALUES (gen_random_uuid(), $1, $2, $3, 'canceled-unclaimed', '理由', 'x', 'nonsense', 'canceled')`,
        [seeded.projectId, seeded.runId, seeded.design.id],
      ),
    ).rejects.toThrow(/run_stop_requests_order_state_known/);
  });
});
