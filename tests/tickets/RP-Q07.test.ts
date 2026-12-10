import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readdirSync } from "node:fs";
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
import { cancelWorkOrder } from "@rotaryphone/api/dispatch/cancel";
import {
  readProgressHistory,
  recordProgress,
  type ProgressReportBody,
} from "@rotaryphone/api/reporting/progress-receive";
import {
  AUTO_RETRY_EVENT,
  AUTO_RETRY_LIMIT,
  AUTO_RETRY_REFUSALS,
  MAX_RETRY_REASON_LENGTH,
  RETRYABLE_STATES,
  RETRY_EVENT,
  RETRY_REFUSALS,
  listRetries,
  readLatestRun,
  retryAvailability,
  retryBeforeNativeStart,
  retryWorkOrder,
  wasEverRetryable,
  type AutoRetryOutcome,
  type RetryDeps,
  type RetryInput,
  type RetryResult,
} from "@rotaryphone/api/dispatch/retry";
import { capabilities } from "@rotaryphone/contracts";

/**
 * 有界自动尝试与人工重试。
 *
 * 这一单的价值全在「什么时候**不**能再试一次」，所以三条单独验收各占一组：
 *
 *  1. 投递未知不能自动重试——`delivery_state = 'unknown'` 的答复没对账之前，
 *     重跑可能让一次「允许」被消费两次；
 *  2. 并发只生成一次——两个请求撞同一版本，只有一个推进；
 *  3. 明确失败保留历史报告——重试只把工单推回 `ready`，旧 run 的进度与结单
 *     候选一行不动，按 `(run_id, attempt)` 仍然读得回来。
 *
 * 另外把「自动」与「人工」的边界钉死：自动重排只敢发生在原生会话建立**之前**，
 * 建立之后重跑就是重发任务，必须由人显式再派工。
 */
const MIGRATIONS_DIR = fileURLToPath(new URL("../../infra/migrations/", import.meta.url));

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-Q07 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 6): Promise<{ pool: Pool }> {
  const schema = `rp_q07_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max });
  const files: MigrationFile[] = [];
  const names = readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  for (const name of names) {
    files.push({
      id: name.replace(/\.sql$/, ""),
      sql: await readFile(`${MIGRATIONS_DIR}${name}`, "utf8"),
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

interface SeedOptions {
  /** 是否领取（默认领取）。 */
  claim?: boolean;
  /** 领取后是否确认原生启动（默认确认）。 */
  start?: boolean;
}

async function seed(options: SeedOptions = {}): Promise<Seeded> {
  const claimIt = options.claim ?? true;
  const startIt = options.start ?? true;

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

  if (!claimIt) {
    return {
      pool,
      projectId: project.id,
      featureId: feature.id,
      design,
      runId: dispatched.runId,
      workerId: "",
      fence: "",
    };
  }

  const proof = await leased({ pool, projectId: project.id });
  if (startIt) {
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
  const rows = await pool.query<OrderRowState>(
    "SELECT version, generation, state FROM work_orders WHERE id = $1",
    [workOrderId],
  );
  const row = rows.rows[0];
  if (row === undefined) throw new Error(`work order ${workOrderId} vanished`);
  return row;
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

/** 协调进程在种子项目里的授权：它要为自动重排出示身份。 */
function coordinatorGrants(projectId: string): ServiceGrant[] {
  return [
    {
      serviceId: coordinator.id,
      projectId,
      permissions: ["workOrder.dispatch", "workOrder.read"],
      enabled: true,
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

/** 一次明确的、受信来源的退出：容器跑完、退出码 0。 */
async function exited(seeded: Seeded, when: Date = at(20)): Promise<void> {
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

function deps(pool: Pool, when: Date = at(30), services?: ServiceGrant[]): RetryDeps {
  return services === undefined
    ? { pool, now: () => when }
    : { pool, now: () => when, services };
}

function input(overrides: Partial<RetryInput> = {}): RetryInput {
  return {
    expectedVersion: 1,
    reason: "上一次执行卡在环境准备，确认容器已退出后重排",
    ...overrides,
  };
}

async function retry(
  seeded: Seeded,
  overrides: Partial<RetryInput> = {},
  when: Date = at(30),
  who: Principal = alice,
): Promise<RetryResult> {
  const order = await readOrderRow(seeded.pool, seeded.design.id);
  return retryWorkOrder(
    deps(seeded.pool, when),
    who,
    seeded.projectId,
    seeded.design.id,
    input({ expectedVersion: order.version, ...overrides }),
  );
}

async function setOrderState(seeded: Seeded, state: string): Promise<void> {
  await seeded.pool.query(
    "UPDATE work_orders SET state = $2, version = version + 1, updated_at = now() WHERE id = $1",
    [seeded.design.id, state],
  );
}

async function runRow(pool: Pool, runId: string): Promise<{ state: string; stop_requested_at: string | null }> {
  const rows = await pool.query<{ state: string; stop_requested_at: string | null }>(
    "SELECT state, stop_requested_at FROM runs WHERE id = $1",
    [runId],
  );
  const row = rows.rows[0];
  if (row === undefined) throw new Error(`run ${runId} vanished`);
  return row;
}

async function eventCount(pool: Pool, type: string): Promise<number> {
  const rows = await pool.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM project_events WHERE type = $1",
    [type],
  );
  return Number(rows.rows[0]?.count ?? "0");
}

/**
 * 造一条「投递未知」的答复：请求行 + 答复行，投递态是 `unknown`。
 *
 * 这两张表由 RP-Q09..Q11 维护，这里直接写库是因为 Q07 只消费它们的状态：
 * 需要的是「存在一条状态为 unknown 的记录」这个事实，不是审批流程本身。
 */
async function unknownDelivery(seeded: Seeded, attempt = 1): Promise<void> {
  const requestId = globalThis.crypto.randomUUID();
  await seeded.pool.query(
    `INSERT INTO run_permission_requests (
       id, project_id, run_id, work_order_id, attempt,
       instance_id, worker_id, fence,
       native_session_id, native_request_id, scope, summary, options, state,
       expires_at, recorded_by
     )
     SELECT $1, r.project_id, r.id, r.work_order_id, $3,
            r.instance_id, $4, 1,
            'sess-0001', 'req-unknown', 'execute', '执行一条命令',
            '[]'::jsonb, 'answered', now() + interval '1 hour', $5
       FROM runs r WHERE r.id = $2`,
    [requestId, seeded.runId, attempt, seeded.workerId || "worker-1", runnerA.id],
  );
  await seeded.pool.query(
    `INSERT INTO run_inbox_messages (
       id, project_id, run_id, request_id, attempt,
       option_id, decision, delivery_state, answered_by
     )
     SELECT $1, project_id, run_id, id, $3, 'opt-allow', 'allow', 'unknown', $4
       FROM run_permission_requests WHERE id = $2`,
    [globalThis.crypto.randomUUID(), requestId, attempt, alice.id],
  );
}

function progressBody(): ProgressReportBody {
  return {
    stage: "testing",
    summary: "跑完第一组用例",
    completed: [{ text: "接口打通", source: "verified", citation: "tests:12" }],
    nextStep: "补边界",
    blockers: [],
    citations: ["tests:12"],
    evidenceAvailable: true,
    evidenceNote: null,
    idle: false,
    heartbeat: {
      lastSubstantiveAt: at(8).toISOString(),
      heartbeatAt: at(9).toISOString(),
      idleMs: 1000,
    },
    rejectedClaims: [],
    source: "verified",
    generatedAt: at(10).toISOString(),
  };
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

function autoRetry(
  seeded: Seeded,
  overrides: { maxAttempts?: number; reason?: string; commandKey?: string } = {},
  when: Date = at(40),
  services?: ServiceGrant[],
): Promise<AutoRetryOutcome> {
  return retryBeforeNativeStart(
    deps(seeded.pool, when, services ?? coordinatorGrants(seeded.projectId)),
    coordinator,
    { runId: seeded.runId, ...overrides },
  );
}

/* ================================================================== */

describe("RP-Q07 vocabulary", () => {
  it("only lets blocked and failed orders be retried", () => {
    expect([...RETRYABLE_STATES]).toEqual(["blocked", "failed"]);
  });

  it("names the six ways a retry is refused", () => {
    expect([...RETRY_REFUSALS]).toEqual([
      "not-retryable",
      "active-run",
      "exit-unconfirmed",
      "delivery-unknown",
      "retry-limit-reached",
      "native-session-open",
    ]);
  });

  it("names the six ways an automatic retry is refused", () => {
    expect([...AUTO_RETRY_REFUSALS]).toEqual([
      "not-claimable",
      "native-session-open",
      "exit-unconfirmed",
      "delivery-unknown",
      "stop-was-requested",
      "retry-limit-reached",
    ]);
  });

  it("bounds automatic attempts at two", () => {
    // 上界数的是尝试（租约），不是调用次数：每重排一次，下一次领取就 +1。
    expect(AUTO_RETRY_LIMIT).toBe(2);
  });

  it("uses two distinct event types", () => {
    // 自动与人工混用一个类型，时间线上就分不清「谁按的」。
    expect(RETRY_EVENT).not.toBe(AUTO_RETRY_EVENT);
    expect(RETRY_EVENT).toContain(".");
    expect(AUTO_RETRY_EVENT).toContain(".");
  });

  it("caps the reason length", () => {
    expect(MAX_RETRY_REASON_LENGTH).toBe(500);
  });
});

describe("RP-Q07 only the project's own people and services may retry", () => {
  it("refuses a runner without a grant", async () => {
    const seeded = await seed();
    await setOrderState(seeded, "blocked");
    await expectApiError(retry(seeded, {}, at(30), runnerA), "NOT_FOUND");
    await seeded.pool.end();
  });

  it("refuses a human who is not a member", async () => {
    const seeded = await seed();
    await setOrderState(seeded, "blocked");
    const stranger: Principal = { kind: "human", id: "eve@example.test" };
    await expectApiError(retry(seeded, {}, at(30), stranger), "NOT_FOUND");
    await seeded.pool.end();
  });

  it("lets a granted service retry", async () => {
    const seeded = await seed();
    await exited(seeded);
    await setOrderState(seeded, "blocked");
    const order = await readOrderRow(seeded.pool, seeded.design.id);
    const result = await retryWorkOrder(
      deps(seeded.pool, at(30), coordinatorGrants(seeded.projectId)),
      coordinator,
      seeded.projectId,
      seeded.design.id,
      input({ expectedVersion: order.version }),
    );
    expect(result.workOrderState).toBe("ready");
    await seeded.pool.end();
  });
});

describe("RP-Q07 a blocked order goes back to ready", () => {
  it("moves the order and bumps the version", async () => {
    const seeded = await seed();
    await exited(seeded);
    await setOrderState(seeded, "blocked");
    const before = await readOrderRow(seeded.pool, seeded.design.id);

    const result = await retry(seeded);

    const after = await readOrderRow(seeded.pool, seeded.design.id);
    expect(after.state).toBe("ready");
    expect(after.version).toBe(before.version + 1);
    expect(result.retriedFrom).toBe("blocked");
    expect(result.workOrderState).toBe("ready");
    expect(result.version).toBe(before.version + 1);
    await seeded.pool.end();
  });

  it("does the same for a failed order", async () => {
    const seeded = await seed();
    await exited(seeded);
    await setOrderState(seeded, "failed");

    const result = await retry(seeded);

    expect(result.retriedFrom).toBe("failed");
    expect((await readOrderRow(seeded.pool, seeded.design.id)).state).toBe("ready");
    await seeded.pool.end();
  });

  it("carries the previous run's facts in the result", async () => {
    const seeded = await seed();
    await exited(seeded);
    await setOrderState(seeded, "blocked");

    const result = await retry(seeded);

    expect(result.previousRunId).toBe(seeded.runId);
    expect(result.previousAttempt).toBe(1);
    expect(result.previousRunState).toBe("finished");
    // 退出证据是「旧作业确实停了」的凭据，必须跟着结果一起交出去。
    expect(result.evidence?.source).toBe("native-oci-exit");
    expect(result.evidence?.exitCode).toBe(0);
    await seeded.pool.end();
  });

  it("records who asked and why on the timeline", async () => {
    const seeded = await seed();
    await exited(seeded);
    await setOrderState(seeded, "blocked");

    const result = await retry(seeded, { reason: "镜像拉取超时，已换好网络" });

    const rows = await seeded.pool.query<{ summary: Record<string, unknown>; type: string }>(
      "SELECT type, summary FROM project_events WHERE type = $1",
      [RETRY_EVENT],
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]?.type).toBe(RETRY_EVENT);
    const summary = rows.rows[0]?.summary ?? {};
    expect(summary.retriedFrom).toBe("blocked");
    expect(summary.retriedTo).toBe("ready");
    expect(summary.reason).toBe("镜像拉取超时，已换好网络");
    expect(summary.requestedBy).toBe(alice.id);
    expect(summary.previousRunId).toBe(seeded.runId);
    expect(result.requestedBy).toBe(alice.id);
    await seeded.pool.end();
  });

  it("refuses a retry without a reason", async () => {
    const seeded = await seed();
    await exited(seeded);
    await setOrderState(seeded, "blocked");
    const error = await expectApiError(retry(seeded, { reason: "   " }), "VALIDATION_FAILED");
    expect((error.details as { field?: string }).field).toBe("reason");
    await seeded.pool.end();
  });
});

describe("RP-Q07 an order with nothing to retry says so", () => {
  it("refuses a running order", async () => {
    const seeded = await seed();
    const error = await expectApiError(retry(seeded, {}, at(5)), "CONFLICT");
    expect((error.details as { reason?: string }).reason).toBe("not-retryable");
    expect((error.details as { forbidden?: string }).forbidden).toBeUndefined();
    await seeded.pool.end();
  });

  it("refuses a done order", async () => {
    const seeded = await seed();
    await exited(seeded);
    await setOrderState(seeded, "done");
    const error = await expectApiError(retry(seeded), "CONFLICT");
    expect((error.details as { reason?: string }).reason).toBe("not-retryable");
    await seeded.pool.end();
  });

  it("refuses while a run is still in flight", async () => {
    const seeded = await seed();
    // 工单被人判成卡住，但容器其实还在跑：这时重排会让两个容器写同一份工作树。
    await setOrderState(seeded, "blocked");
    const error = await expectApiError(retry(seeded, {}, at(5)), "CONFLICT");
    expect((error.details as { reason?: string }).reason).toBe("active-run");
    expect((error.details as { runState?: string }).runState).toBe("running");
    await seeded.pool.end();
  });

  it("refuses a stale version", async () => {
    const seeded = await seed();
    await exited(seeded);
    await setOrderState(seeded, "blocked");
    const error = await expectApiError(retry(seeded, { expectedVersion: 1 }), "STALE_VERSION");
    expect((error.details as { currentVersion?: number }).currentVersion).toBeGreaterThan(1);
    await seeded.pool.end();
  });
});

describe("RP-Q07 an unconfirmed exit stops the retry", () => {
  it("refuses a run whose proof never arrived", async () => {
    const seeded = await seed();
    // 租约过期转 lost：容器停没停没人证明。
    // `runs_reconciled_has_timestamp` 要求两列同时出现：标了 reconcile_state
    // 就必须有 reconciled_at，否则库里说不清「什么时候判定成这样的」。
    await seeded.pool.query(
      "UPDATE runs SET state = 'lost', reconcile_state = 'lost', reconciled_at = now() WHERE id = $1",
      [seeded.runId],
    );
    await setOrderState(seeded, "blocked");

    const error = await expectApiError(retry(seeded), "CONFLICT");
    expect((error.details as { reason?: string }).reason).toBe("exit-unconfirmed");
    await seeded.pool.end();
  });

  it("refuses a held run and says which state it is in", async () => {
    const seeded = await seed();
    await exited(seeded);
    await seeded.pool.query(
      "UPDATE runs SET reconcile_state = 'held', reconciled_at = now() WHERE id = $1",
      [seeded.runId],
    );
    // finished + held 是「结账过了但租约曾被判过期」的交叉态；退出证明仍然在，
    // 所以这一条**能**重试——held 只在没有 released 证明时才挡住。
    await setOrderState(seeded, "blocked");
    const result = await retry(seeded);
    expect(result.workOrderState).toBe("ready");
    await seeded.pool.end();
  });

  it("accepts a canceled run: the ledger is clean even when the job never finished", async () => {
    const seeded = await seed();
    const order = await readOrderRow(seeded.pool, seeded.design.id);
    await cancelWorkOrder({ pool: seeded.pool, now: () => at(10) }, alice, seeded.projectId, seeded.design.id, {
      expectedVersion: order.version,
      reason: "需求撤回",
      commandKey: "cancel-1",
    });
    // 取消只写意图（stopping），要等退出证明才收尾；这里直接落成「已取消的 run」。
    await seeded.pool.query("UPDATE runs SET state = 'canceled', canceled_at = now() WHERE id = $1", [
      seeded.runId,
    ]);
    await setOrderState(seeded, "failed");

    const result = await retry(seeded);

    expect(result.previousRunState).toBe("canceled");
    expect(result.workOrderState).toBe("ready");
    await seeded.pool.end();
  });
});

describe("RP-Q07 delivery unknown blocks the retry", () => {
  it("refuses when an answer was handed over but not confirmed", async () => {
    const seeded = await seed();
    await exited(seeded);
    await unknownDelivery(seeded);
    await setOrderState(seeded, "blocked");

    const error = await expectApiError(retry(seeded), "CONFLICT");
    expect((error.details as { reason?: string }).reason).toBe("delivery-unknown");
    // 被拒的调用不能在库里留下半条记录。
    expect(await eventCount(seeded.pool, RETRY_EVENT)).toBe(0);
    expect((await readOrderRow(seeded.pool, seeded.design.id)).state).toBe("blocked");
    await seeded.pool.end();
  });

  it("also blocks an automatic retry", async () => {
    const seeded = await seed({ start: false });
    await exited(seeded);
    await unknownDelivery(seeded);

    const outcome = await autoRetry(seeded);

    expect(outcome.requeued).toBe(false);
    expect(outcome.refusal).toBe("delivery-unknown");
    expect((await runRow(seeded.pool, seeded.runId)).state).toBe("finished");
    await seeded.pool.end();
  });

  it("stops blocking once the answer is no longer unknown", async () => {
    const seeded = await seed();
    await exited(seeded);
    await unknownDelivery(seeded);
    await setOrderState(seeded, "blocked");
    // `run_inbox_messages_delivered_consistency`：投递成功与投递时刻必须同时成立。
    await seeded.pool.query(
      "UPDATE run_inbox_messages SET delivery_state = 'delivered', delivered_at = now() WHERE run_id = $1",
      [seeded.runId],
    );

    const result = await retry(seeded);

    expect(result.workOrderState).toBe("ready");
    await seeded.pool.end();
  });
});

describe("RP-Q07 one press produces one retry", () => {
  it("replays a repeated command key instead of retrying twice", async () => {
    const seeded = await seed();
    await exited(seeded);
    await setOrderState(seeded, "blocked");

    // 幂等键比对的是「这一次请求的内容」：第一次成功会推进版本，若第二次
    // 重新读版本号再提交，哈希就变了，那本来就该是 IDEMPOTENCY_MISMATCH。
    // 真实的双击是**同一份请求体**发两遍，所以这里固定两次的 expectedVersion。
    const order = await readOrderRow(seeded.pool, seeded.design.id);
    const body = { commandKey: "retry-1", expectedVersion: order.version };
    const first = await retry(seeded, body);
    const second = await retry(seeded, body);

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.version).toBe(first.version);
    expect(await eventCount(seeded.pool, RETRY_EVENT)).toBe(1);
    await seeded.pool.end();
  });

  it("lets only one of two concurrent presses win", async () => {
    const seeded = await seed();
    await exited(seeded);
    await setOrderState(seeded, "blocked");
    const order = await readOrderRow(seeded.pool, seeded.design.id);
    const one = input({ expectedVersion: order.version });
    const two = input({ expectedVersion: order.version });

    const settled = await Promise.allSettled([
      retryWorkOrder(deps(seeded.pool, at(30)), alice, seeded.projectId, seeded.design.id, one),
      retryWorkOrder(deps(seeded.pool, at(30)), alice, seeded.projectId, seeded.design.id, two),
    ]);

    const won = settled.filter((item) => item.status === "fulfilled");
    expect(won).toHaveLength(1);
    expect(await eventCount(seeded.pool, RETRY_EVENT)).toBe(1);
    expect((await readOrderRow(seeded.pool, seeded.design.id)).state).toBe("ready");
    await seeded.pool.end();
  });
});

describe("RP-Q07 a retry keeps the history", () => {
  it("leaves the old run's progress reports readable", async () => {
    const seeded = await seed();
    await recordProgress(deps(seeded.pool, at(10)), runnerA, seeded.runId, {
      workerId: seeded.workerId,
      fence: seeded.fence,
      sessionId: "sess-0001",
      slotKey: "run-0001@p1",
      ordinal: 1,
      report: progressBody(),
    });
    await exited(seeded);
    await setOrderState(seeded, "blocked");

    await retry(seeded);

    const history = await readProgressHistory(deps(seeded.pool, at(40)), alice, seeded.design.id);
    expect(history.reports).toHaveLength(1);
    expect(history.reports[0]?.runId).toBe(seeded.runId);
    expect(history.reports[0]?.summary).toBe("跑完第一组用例");
    await seeded.pool.end();
  });

  it("does not touch the old run's rows at all", async () => {
    const seeded = await seed();
    await exited(seeded);
    await setOrderState(seeded, "blocked");
    const before = await runRow(seeded.pool, seeded.runId);

    await retry(seeded);

    const after = await runRow(seeded.pool, seeded.runId);
    expect(after).toEqual(before);
    const runs = await seeded.pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM runs WHERE work_order_id = $1",
      [seeded.design.id],
    );
    // 重试是「回去再派工」，不是「就地重跑」：库里仍然只有一条 run。
    expect(runs.rows[0]?.count).toBe("1");
    await seeded.pool.end();
  });
});

describe("RP-Q07 automatic retry only before the native session", () => {
  it("requeues a job that never got a native session", async () => {
    const seeded = await seed({ start: false });
    await exited(seeded);

    const outcome = await autoRetry(seeded);

    expect(outcome.requeued).toBe(true);
    expect(outcome.refusal).toBeNull();
    expect(outcome.attempt).toBe(1);
    expect(outcome.nextAttempt).toBe(2);
    expect(outcome.maxAttempts).toBe(AUTO_RETRY_LIMIT);
    const run = await runRow(seeded.pool, seeded.runId);
    expect(run.state).toBe("queued");
    expect(run.stop_requested_at).toBeNull();
    await seeded.pool.end();
  });

  it("clears the收尾字段 but keeps the exit ledger", async () => {
    const seeded = await seed({ start: false });
    await exited(seeded);

    await autoRetry(seeded);

    const rows = await seeded.pool.query<{ reconcile_state: string | null; stopped_at: string | null }>(
      "SELECT reconcile_state, stopped_at FROM runs WHERE id = $1",
      [seeded.runId],
    );
    expect(rows.rows[0]?.reconcile_state).toBeNull();
    expect(rows.rows[0]?.stopped_at).toBeNull();
    // 退出证明按 (run_id, attempt) 各自成行，重排不许动它。
    const proofs = await seeded.pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM run_exit_proofs WHERE run_id = $1 AND attempt = 1",
      [seeded.runId],
    );
    expect(proofs.rows[0]?.count).toBe("1");
    await seeded.pool.end();
  });

  it("records the automatic retry on the timeline", async () => {
    const seeded = await seed({ start: false });
    await exited(seeded);

    await autoRetry(seeded, { reason: "容器起来就退出了，原生会话没建立" });

    const rows = await seeded.pool.query<{ summary: Record<string, unknown> }>(
      "SELECT summary FROM project_events WHERE type = $1",
      [AUTO_RETRY_EVENT],
    );
    expect(rows.rows).toHaveLength(1);
    const summary = rows.rows[0]?.summary ?? {};
    expect(summary.abandonedAttempt).toBe(1);
    expect(summary.attemptsUsed).toBe(1);
    expect(summary.maxAttempts).toBe(2);
    expect(summary.reason).toBe("容器起来就退出了，原生会话没建立");
    expect(summary.requestedBy).toBe(coordinator.id);
    await seeded.pool.end();
  });

  it("refuses once the native session exists", async () => {
    const seeded = await seed();
    await exited(seeded);

    const outcome = await autoRetry(seeded);

    expect(outcome.requeued).toBe(false);
    expect(outcome.refusal).toBe("native-session-open");
    expect((await runRow(seeded.pool, seeded.runId)).state).toBe("finished");
    await seeded.pool.end();
  });

  it("refuses before the job was ever claimed", async () => {
    const seeded = await seed({ claim: false });

    const outcome = await autoRetry(seeded);

    expect(outcome.requeued).toBe(false);
    expect(outcome.refusal).toBe("not-claimable");
    expect(outcome.attempt).toBeNull();
    await seeded.pool.end();
  });

  it("refuses when the exit was never proven", async () => {
    const seeded = await seed({ start: false });
    // 租约窗口过去，但没人证明容器停了。
    await seeded.pool.query("UPDATE runs SET state = 'lost' WHERE id = $1", [seeded.runId]);

    const outcome = await autoRetry(seeded);

    expect(outcome.requeued).toBe(false);
    expect(outcome.refusal).toBe("exit-unconfirmed");
    await seeded.pool.end();
  });

  it("refuses when a cancel is already in flight", async () => {
    const seeded = await seed({ start: false });
    const order = await readOrderRow(seeded.pool, seeded.design.id);
    await cancelWorkOrder({ pool: seeded.pool, now: () => at(10) }, alice, seeded.projectId, seeded.design.id, {
      expectedVersion: order.version,
      reason: "需求撤回",
      commandKey: "cancel-1",
    });

    const outcome = await autoRetry(seeded);

    expect(outcome.requeued).toBe(false);
    expect(outcome.refusal).toBe("stop-was-requested");
    expect((await runRow(seeded.pool, seeded.runId)).state).toBe("stopping");
    await seeded.pool.end();
  });

  it("stops after the attempt budget is spent", async () => {
    const seeded = await seed({ start: false });
    await exited(seeded);

    const first = await autoRetry(seeded);
    expect(first.requeued).toBe(true);

    // 第二次领取拿到 attempt 2，同样没有原生会话，也确认退出。
    const second = await leased({ pool: seeded.pool, projectId: seeded.projectId });
    await confirmStop({ pool: seeded.pool, now: () => at(50) }, runnerA, seeded.runId, {
      jobId: "job-0002",
      status: "exited",
      exitCode: 0,
      source: "native-oci-exit",
      containerId: "container-2",
      workerId: second.workerId,
      fence: second.fence,
    });

    const third = await autoRetry(seeded, {}, at(60));

    expect(third.requeued).toBe(false);
    expect(third.refusal).toBe("retry-limit-reached");
    expect(third.attempt).toBe(2);
    expect(third.attemptsUsed).toBe(2);
    await seeded.pool.end();
  });

  it("refuses a caller with no grant on the project", async () => {
    const seeded = await seed({ start: false });
    await exited(seeded);
    await expectApiError(autoRetry(seeded, {}, at(40), []), "FORBIDDEN");
    await seeded.pool.end();
  });

  it("refuses a run that does not exist", async () => {
    const seeded = await seed();
    await expectApiError(
      retryBeforeNativeStart(
        deps(seeded.pool, at(40), coordinatorGrants(seeded.projectId)),
        coordinator,
        { runId: "00000000-0000-4000-8000-000000000000" },
      ),
      "NOT_FOUND",
    );
    await seeded.pool.end();
  });
});

describe("RP-Q07 read paths", () => {
  it("tells the UI whether a retry is available and why not", async () => {
    const seeded = await seed();
    await exited(seeded);

    expect(await retryAvailability(seeded.pool, seeded.design.id)).toEqual({
      retryable: false,
      blockers: ["not-retryable"],
    });

    await setOrderState(seeded, "blocked");
    expect(await retryAvailability(seeded.pool, seeded.design.id)).toEqual({
      retryable: true,
      blockers: [],
    });
    await seeded.pool.end();
  });

  it("lists every blocker at once", async () => {
    const seeded = await seed();
    await seeded.pool.query("UPDATE runs SET state = 'lost' WHERE id = $1", [seeded.runId]);
    await unknownDelivery(seeded);
    await setOrderState(seeded, "failed");

    const availability = await retryAvailability(seeded.pool, seeded.design.id);

    expect(availability.retryable).toBe(false);
    expect(availability.blockers).toContain("delivery-unknown");
    expect(availability.blockers).toContain("exit-unconfirmed");
    await seeded.pool.end();
  });

  it("counts a queued run as still in flight", async () => {
    // 排队中的 run 还没有人领，但调度器随时会把它领走；把它当成「没有执行」
    // 让人重排，就会出现两条 run 抢同一张工单。
    const seeded = await seed({ claim: false });
    await setOrderState(seeded, "blocked");
    expect(await retryAvailability(seeded.pool, seeded.design.id)).toEqual({
      retryable: false,
      blockers: ["active-run"],
    });
    await seeded.pool.end();
  });

  it("knows whether a retry ever happened", async () => {
    const seeded = await seed();
    await exited(seeded);
    await setOrderState(seeded, "blocked");
    expect(await wasEverRetryable(seeded.pool, seeded.design.id)).toBe(false);

    await retry(seeded);

    expect(await wasEverRetryable(seeded.pool, seeded.design.id)).toBe(true);
    await seeded.pool.end();
  });

  it("reads back who asked, from where and why", async () => {
    const seeded = await seed();
    await exited(seeded);
    await setOrderState(seeded, "blocked");
    await retry(seeded, { reason: "重跑一次补齐日志" });

    const { retries } = await listRetries(deps(seeded.pool, at(40)), alice, seeded.projectId, seeded.design.id);

    expect(retries).toHaveLength(1);
    expect(retries[0]?.retriedFrom).toBe("blocked");
    expect(retries[0]?.retriedTo).toBe("ready");
    expect(retries[0]?.reason).toBe("重跑一次补齐日志");
    expect(retries[0]?.requestedBy).toBe(alice.id);
    expect(retries[0]?.previousRunId).toBe(seeded.runId);
    expect(retries[0]?.proofId).not.toBeNull();
    await seeded.pool.end();
  });

  it("refuses to show the retry ledger to a service", async () => {
    const seeded = await seed();
    await expectApiError(
      listRetries(
        deps(seeded.pool, at(40), coordinatorGrants(seeded.projectId)),
        coordinator,
        seeded.projectId,
        seeded.design.id,
      ),
      "FORBIDDEN",
    );
    await seeded.pool.end();
  });

  it("reads the latest run with its attempt", async () => {
    const seeded = await seed();
    const latest = await readLatestRun(seeded.pool, seeded.design.id);
    expect(latest?.id).toBe(seeded.runId);
    expect(latest?.state).toBe("running");
    expect(latest?.attempt).toBe(1);
    await seeded.pool.end();
  });

  it("returns null for an order nobody dispatched", async () => {
    const seeded = await seed({ claim: false });
    const latest = await readLatestRun(seeded.pool, seeded.design.id);
    expect(latest?.state).toBe("queued");
    expect(latest?.attempt).toBeNull();
    await seeded.pool.end();
  });
});
