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
import {
  INSUFFICIENT_EVIDENCE,
  RUN_STARTED_EVENT,
  START_EVIDENCE,
  START_REJECTION_CODES,
  START_REPORTER_KIND,
  START_TIMEOUT_SECONDS,
  confirmStart,
  hasAcceptedSession,
  listRunSessions,
  listStartRejections,
  readStartConfirmation,
  stopWasRequested,
  type StartConfirmation,
  type StartConfirmationDeps,
} from "@rotaryphone/api/dispatch/start-confirmation";
import { capabilities } from "@rotaryphone/contracts";

/**
 * 「进程起来了」和「原生接下了」是两件事，而只有后者能让工单 running。
 *
 * 三条验收都落在数据库能看见的差别上，所以这一组跑真 PostgreSQL：
 *
 *  1. 仅进程启动不能让工单 running——拒绝要留痕，run 与工单都停在原位；
 *  2. 重试回执不回退——同一 attempt 同一会话是重放，换会话才是冲突；
 *  3. 停止意图优先时只保存诊断——回执写下了，但状态不往回拽。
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
  ["060-harness-instances", "060-harness-instances.sql"],
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-Q04 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 6): Promise<{ pool: Pool }> {
  const schema = `rp_q04_${process.pid}_${schemaCounter++}`;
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

const SHA_HEAD = "c1".repeat(20);
const ADMINS = [alice.id];
/** 控制面时钟。所有 observedAt 相对它算。 */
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
  runId: string;
}

/** 一条已领取的 run：规划包已发布、实例就绪、基线已登记、租约在手。 */
async function seed(options: { claim?: boolean } = {}): Promise<Seeded> {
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

  const order = await readOrderRow(pool, design.id);
  const dispatched = await dispatchWorkOrder({ pool }, alice, project.id, design.id, {
    expectedVersion: order.version,
    generation: order.generation,
    commandKey: "dispatch-1",
  });

  // 默认不领：需要 fence 的用例自己调 leased()，否则会撞空领取。
  if (options.claim === true) {
    await claim({ pool, projectId: project.id, runId: dispatched.runId });
  }

  return { pool, projectId: project.id, featureId: feature.id, design, instance, runId: dispatched.runId };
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

/** 领取这条 run，拿到 fence 与 workerId。 */
async function claim(seeded: { pool: Pool; projectId: string; runId: string }): Promise<ClaimOutcome> {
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

async function leased(seeded: { pool: Pool; projectId: string; runId: string }): Promise<Proof> {
  const outcome = await claim(seeded);
  const row = outcome.claim;
  if (row === null) throw new Error(`claim missed: ${outcome.reason ?? "unknown"}`);
  return { workerId: row.workerId, fence: row.fence };
}

function deps(pool: Pool, when: Date = T0): StartConfirmationDeps {
  return { pool, now: () => when };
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

async function sessionCount(pool: Pool, runId: string): Promise<number> {
  const rows = await pool.query<{ count: string }>("SELECT count(*)::text AS count FROM run_sessions WHERE run_id = $1", [
    runId,
  ]);
  return Number(rows.rows[0]?.count ?? "0");
}

async function rejectionRows(
  pool: Pool,
  runId: string,
): Promise<ReadonlyArray<{ code: string; attempts: number }>> {
  const rows = await pool.query<{ code: string; attempts: number }>(
    "SELECT code, attempts FROM run_start_rejections WHERE run_id = $1 ORDER BY code",
    [runId],
  );
  return rows.rows;
}

/* ================================================================== */

describe("RP-Q04 vocabulary", () => {
  it("accepts exactly the three native confirmations", () => {
    expect([...START_EVIDENCE]).toEqual([
      "native-receipt",
      "native-turn-activity",
      "native-immediate-terminal",
    ]);
  });

  it("names the evidence that is not enough on its own", () => {
    // 这三种最常被误当成接收证据：容器 running、进程在 ps 里、supervisor 报了个退出。
    expect([...INSUFFICIENT_EVIDENCE]).toEqual(["process-start", "container-started", "spawned"]);
    for (const value of INSUFFICIENT_EVIDENCE) {
      expect([...START_EVIDENCE]).not.toContain(value);
    }
  });

  it("gives startup two minutes before a receipt counts as late", () => {
    expect(START_TIMEOUT_SECONDS).toBe(120);
  });

  it("only lets a runner confirm", () => {
    expect(START_REPORTER_KIND).toBe("runner");
  });

  it("names four rejection reasons", () => {
    expect([...START_REJECTION_CODES]).toEqual([
      "process-start-only",
      "run-terminal",
      "run-not-claimed",
      "session-conflict",
    ]);
  });

  it("publishes the event type it writes", () => {
    expect(RUN_STARTED_EVENT).toBe("run.started");
    // 项目事件类型必须带点分层，否则 appendProjectEvent 会拒。
    expect(RUN_STARTED_EVENT).toMatch(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
  });
});

/* ================================================================== */

describe("RP-Q04 confirming", () => {
  it("moves the run and the work order to running", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    expect(await runState(seeded.pool, seeded.runId)).toBe("claimed");
    expect((await readOrderRow(seeded.pool, seeded.design.id)).state).toBe("queued");

    const confirmation = await confirmStart(deps(seeded.pool), runnerA, seeded.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
      nativeSessionId: "sess-0001",
      nativeTurnId: "turn-0001",
    });

    expect(confirmation.disposition).toBe("running");
    expect(confirmation.runStateAfter).toBe("running");
    expect(confirmation.workOrderStateAfter).toBe("running");
    expect(confirmation.attempt).toBe(1);
    expect(confirmation.nativeSessionId).toBe("sess-0001");
    expect(confirmation.nativeTurnId).toBe("turn-0001");
    expect(confirmation.evidence).toBe("native-receipt");
    expect(confirmation.late).toBe(false);
    expect(confirmation.replayed).toBe(false);

    expect(await runState(seeded.pool, seeded.runId)).toBe("running");
    expect((await readOrderRow(seeded.pool, seeded.design.id)).state).toBe("running");
    expect(await sessionCount(seeded.pool, seeded.runId)).toBe(1);
  });

  it("bumps the work order version exactly once", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    const before = await readOrderRow(seeded.pool, seeded.design.id);

    await confirmStart(deps(seeded.pool), runnerA, seeded.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
      nativeSessionId: "sess-0001",
    });

    const after = await readOrderRow(seeded.pool, seeded.design.id);
    expect(after.version).toBe(before.version + 1);
    // 代次是「这一版文本被发布过几次」，开工不是文本变更。
    expect(after.generation).toBe(before.generation);
  });

  it("writes one project event with the frozen references", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
      nativeSessionId: "sess-0001",
      evidence: "native-turn-activity",
    });

    const rows = await seeded.pool.query<{ summary: Record<string, unknown> }>(
      "SELECT summary FROM project_events WHERE project_id = $1 AND type = $2",
      [seeded.projectId, RUN_STARTED_EVENT],
    );
    expect(rows.rowCount).toBe(1);
    const summary = rows.rows[0]!.summary;
    expect(summary.runId).toBe(seeded.runId);
    expect(summary.workOrderId).toBe(seeded.design.id);
    expect(summary.nativeSessionId).toBe("sess-0001");
    expect(summary.evidence).toBe("native-turn-activity");
    expect(summary.disposition).toBe("running");
  });

  it("marks a receipt that arrives after the startup window", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);

    // 观察时刻在 t=0，回执在 t=200 才到：仍然算接下，只是要打折。
    // 租约只有 60 秒，迟到这么久的前提是 runner 一直在续租——所以先把截止时刻推后。
    await seeded.pool.query("UPDATE run_leases SET lease_until = $2 WHERE run_id = $1 AND state = 'active'", [
      seeded.runId,
      at(600),
    ]);
    const confirmation = await confirmStart(deps(seeded.pool, at(200)), runnerA, seeded.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
      nativeSessionId: "sess-late",
      observedAt: T0,
    });

    expect(confirmation.late).toBe(true);
    expect(confirmation.disposition).toBe("running");
    expect(await runState(seeded.pool, seeded.runId)).toBe("running");
  });

  it("accepts a receipt that is merely a few seconds behind", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    const confirmation = await confirmStart(deps(seeded.pool, at(30)), runnerA, seeded.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
      nativeSessionId: "sess-ok",
      observedAt: at(5),
    });
    expect(confirmation.late).toBe(false);
  });

  it("keeps the evidence detail verbatim", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    const confirmation = await confirmStart(deps(seeded.pool), runnerA, seeded.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
      nativeSessionId: "sess-0001",
      evidence: "native-immediate-terminal",
      evidenceDetail: { exitCode: 0, stopReason: "completed" },
    });
    expect(confirmation.evidence).toBe("native-immediate-terminal");
    expect(confirmation.evidenceDetail).toEqual({ exitCode: 0, stopReason: "completed" });
  });

  it("defaults acceptedBy to the worker that reported it", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    const confirmation = await confirmStart(deps(seeded.pool), runnerA, seeded.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
      nativeSessionId: "sess-0001",
    });
    expect(confirmation.acceptedBy).toBe("worker-1");
  });
});

/* ================================================================== */

describe("RP-Q04 process start is not enough", () => {
  it("refuses a process-start-only receipt and leaves both rows alone", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);

    const error = await expectApiError(
      confirmStart(deps(seeded.pool), runnerA, seeded.runId, {
        workerId: proof.workerId,
        fence: proof.fence,
        nativeSessionId: "sess-0001",
        evidence: "process-start",
      }),
      "VALIDATION_FAILED",
    );
    expect((error.details as { field: string }).field).toBe("evidence");

    // 一条都不能推进。
    expect(await runState(seeded.pool, seeded.runId)).toBe("claimed");
    expect((await readOrderRow(seeded.pool, seeded.design.id)).state).toBe("queued");
    expect(await sessionCount(seeded.pool, seeded.runId)).toBe(0);
    // 但拒绝本身要留痕，否则「为什么不 running」只能翻 runner 日志。
    expect(await rejectionRows(seeded.pool, seeded.runId)).toEqual([
      { code: "process-start-only", attempts: 1 },
    ]);
  });

  it("counts repeated process-start reports instead of forking a row each time", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    for (const evidence of ["process-start", "container-started", "spawned"] as const) {
      await expectApiError(
        confirmStart(deps(seeded.pool), runnerA, seeded.runId, {
          workerId: proof.workerId,
          fence: proof.fence,
          nativeSessionId: "sess-0001",
          evidence,
        }),
        "VALIDATION_FAILED",
      );
    }
    expect(await rejectionRows(seeded.pool, seeded.runId)).toEqual([
      { code: "process-start-only", attempts: 3 },
    ]);
  });

  it("clears the rejection trail once a real receipt lands", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    await expectApiError(
      confirmStart(deps(seeded.pool), runnerA, seeded.runId, {
        workerId: proof.workerId,
        fence: proof.fence,
        nativeSessionId: "sess-0001",
        evidence: "process-start",
      }),
      "VALIDATION_FAILED",
    );

    await confirmStart(deps(seeded.pool), runnerA, seeded.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
      nativeSessionId: "sess-0001",
    });
    expect(await rejectionRows(seeded.pool, seeded.runId)).toEqual([]);
  });
});

/* ================================================================== */

describe("RP-Q04 retries do not regress", () => {
  it("replays the same session without a second row", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    const first = await confirmStart(deps(seeded.pool), runnerA, seeded.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
      nativeSessionId: "sess-0001",
    });
    const again = await confirmStart(deps(seeded.pool, at(5)), runnerA, seeded.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
      nativeSessionId: "sess-0001",
    });

    expect(again.replayed).toBe(true);
    expect(again.runId).toBe(first.runId);
    expect(again.nativeSessionId).toBe("sess-0001");
    expect(await sessionCount(seeded.pool, seeded.runId)).toBe(1);
    expect(await runState(seeded.pool, seeded.runId)).toBe("running");
  });

  it("does not move the work order twice on replay", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
      nativeSessionId: "sess-0001",
    });
    const afterFirst = await readOrderRow(seeded.pool, seeded.design.id);

    await confirmStart(deps(seeded.pool, at(5)), runnerA, seeded.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
      nativeSessionId: "sess-0001",
    });

    expect((await readOrderRow(seeded.pool, seeded.design.id)).version).toBe(afterFirst.version);
    expect((await readOrderRow(seeded.pool, seeded.design.id)).state).toBe("running");
  });

  it("treats a different session on the same attempt as a conflict", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
      nativeSessionId: "sess-0001",
    });

    const error = await expectApiError(
      confirmStart(deps(seeded.pool, at(5)), runnerA, seeded.runId, {
        workerId: proof.workerId,
        fence: proof.fence,
        nativeSessionId: "sess-9999",
      }),
      "CONFLICT",
    );
    expect((error.details as { recordedSessionId: string }).recordedSessionId).toBe("sess-0001");
    expect(await sessionCount(seeded.pool, seeded.runId)).toBe(1);
  });
});

/* ================================================================== */

describe("RP-Q04 a stop request wins", () => {
  it("records the receipt as a diagnostic without moving anything", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    await seeded.pool.query("UPDATE runs SET state = 'stopping' WHERE id = $1", [seeded.runId]);
    const before = await readOrderRow(seeded.pool, seeded.design.id);

    const confirmation = await confirmStart(deps(seeded.pool), runnerA, seeded.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
      nativeSessionId: "sess-0001",
    });

    expect(confirmation.disposition).toBe("diagnostic");
    expect(confirmation.runStateAfter).toBe("stopping");
    expect(confirmation.workOrderStateAfter).toBe("queued");
    // 迟到的好消息不能撤销人的决定。
    expect(await runState(seeded.pool, seeded.runId)).toBe("stopping");
    expect((await readOrderRow(seeded.pool, seeded.design.id)).state).toBe("queued");
    expect((await readOrderRow(seeded.pool, seeded.design.id)).version).toBe(before.version);
    // 但「原生其实收到了」是判断到底停没停的关键事实，必须留下。
    expect(await sessionCount(seeded.pool, seeded.runId)).toBe(1);
  });

  it("reports that a stop was requested", async () => {
    const seeded = await seed();
    await leased(seeded);
    expect(await stopWasRequested(seeded.pool, seeded.runId)).toBe(false);
    await seeded.pool.query("UPDATE runs SET state = 'stopping' WHERE id = $1", [seeded.runId]);
    expect(await stopWasRequested(seeded.pool, seeded.runId)).toBe(true);
  });
});

/* ================================================================== */

describe("RP-Q04 refusals", () => {
  it("refuses a person and the coordinator", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    for (const principal of [alice, coordinator]) {
      await expectApiError(
        confirmStart(deps(seeded.pool), principal, seeded.runId, {
          workerId: proof.workerId,
          fence: proof.fence,
          nativeSessionId: "sess-0001",
        }),
        "FORBIDDEN",
      );
    }
  });

  it("refuses a receipt for a finished run", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    await seeded.pool.query("UPDATE runs SET state = 'finished' WHERE id = $1", [seeded.runId]);

    await expectApiError(
      confirmStart(deps(seeded.pool), runnerA, seeded.runId, {
        workerId: proof.workerId,
        fence: proof.fence,
        nativeSessionId: "sess-0001",
      }),
      "CONFLICT",
    );
    expect(await sessionCount(seeded.pool, seeded.runId)).toBe(0);
    expect(await rejectionRows(seeded.pool, seeded.runId)).toEqual([
      { code: "run-terminal", attempts: 1 },
    ]);
  });

  it("refuses a stale fence", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    await expectApiError(
      confirmStart(deps(seeded.pool), runnerA, seeded.runId, {
        workerId: proof.workerId,
        fence: String(Number(proof.fence) + 1),
        nativeSessionId: "sess-0001",
      }),
      "RUN_LEASE_EXPIRED",
    );
    expect(await runState(seeded.pool, seeded.runId)).toBe("claimed");
  });

  it("refuses another worker", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    await expectApiError(
      confirmStart(deps(seeded.pool), runnerA, seeded.runId, {
        workerId: "worker-2",
        fence: proof.fence,
        nativeSessionId: "sess-0001",
      }),
      "RUN_LEASE_EXPIRED",
    );
  });

  it("refuses a run that was never claimed", async () => {
    const seeded = await seed({ claim: false });
    await expectApiError(
      confirmStart(deps(seeded.pool), runnerA, seeded.runId, {
        workerId: "worker-1",
        fence: "1",
        nativeSessionId: "sess-0001",
      }),
      "RUN_LEASE_EXPIRED",
    );
  });

  it("refuses an unknown session id and an unknown run", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    for (const value of ["", "   ", "x".repeat(201)]) {
      await expectApiError(
        confirmStart(deps(seeded.pool), runnerA, seeded.runId, {
          workerId: proof.workerId,
          fence: proof.fence,
          nativeSessionId: value,
        }),
        "VALIDATION_FAILED",
      );
    }
    await expectApiError(
      confirmStart(deps(seeded.pool), runnerA, "00000000-0000-4000-8000-000000000000", {
        workerId: proof.workerId,
        fence: proof.fence,
        nativeSessionId: "sess-0001",
      }),
      "NOT_FOUND",
    );
  });

  it("refuses an observedAt far ahead of the control plane", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    await expectApiError(
      confirmStart(deps(seeded.pool), runnerA, seeded.runId, {
        workerId: proof.workerId,
        fence: proof.fence,
        nativeSessionId: "sess-0001",
        observedAt: new Date(T0.getTime() + 10 * 60 * 1000),
      }),
      "VALIDATION_FAILED",
    );
  });
});

/* ================================================================== */

describe("RP-Q04 reading back", () => {
  it("returns the latest attempt's confirmation", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
      nativeSessionId: "sess-0001",
    });

    const confirmation = await readStartConfirmation(deps(seeded.pool), alice, seeded.runId);
    expect(confirmation?.nativeSessionId).toBe("sess-0001");
    expect(confirmation?.workOrderId).toBe(seeded.design.id);
    expect(confirmation?.workOrderStateAfter).toBe("running");
  });

  it("returns null when nothing was confirmed", async () => {
    const seeded = await seed();
    await leased(seeded);
    expect(await readStartConfirmation(deps(seeded.pool), alice, seeded.runId)).toBeNull();
  });

  it("lists every attempt newest first", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
      nativeSessionId: "sess-0001",
    });

    const sessions = await listRunSessions(deps(seeded.pool), alice, seeded.runId);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.attempt).toBe(1);
  });

  it("tells a reader whether a native session exists", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    expect(await hasAcceptedSession(seeded.pool, seeded.runId)).toBe(false);
    await confirmStart(deps(seeded.pool), runnerA, seeded.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
      nativeSessionId: "sess-0001",
    });
    expect(await hasAcceptedSession(seeded.pool, seeded.runId)).toBe(true);
  });

  it("lists rejections for a project so an operator can see why nothing started", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    await expectApiError(
      confirmStart(deps(seeded.pool), runnerA, seeded.runId, {
        workerId: proof.workerId,
        fence: proof.fence,
        nativeSessionId: "sess-0001",
        evidence: "spawned",
      }),
      "VALIDATION_FAILED",
    );

    const rejections = await listStartRejections(deps(seeded.pool), { projectId: seeded.projectId });
    expect(rejections).toHaveLength(1);
    expect(rejections[0]!.code).toBe("process-start-only");
    expect(rejections[0]!.runId).toBe(seeded.runId);
  });
});

/* ================================================================== */

describe("RP-Q04 the table refuses what the code refuses", () => {
  it("keeps one session per attempt", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    const confirmation = await confirmStart(deps(seeded.pool), runnerA, seeded.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
      nativeSessionId: "sess-0001",
    });
    void confirmation;

    await expect(
      seeded.pool.query(
        `INSERT INTO run_sessions
                (id, project_id, run_id, attempt, instance_id, native_session_id,
                 evidence, accepted_by, observed_at, disposition, run_state_after)
         VALUES (gen_random_uuid(), $1, $2, 1, $3, 'sess-other', 'native-receipt', 'worker-1', now(), 'running', 'running')`,
        [seeded.projectId, seeded.runId, seeded.instance.id],
      ),
    ).rejects.toThrow(/run_sessions_attempt_unique/);
  });

  it("refuses a process-start evidence value even by hand", async () => {
    const seeded = await seed();
    await leased(seeded);
    await expect(
      seeded.pool.query(
        `INSERT INTO run_sessions
                (id, project_id, run_id, attempt, instance_id, native_session_id,
                 evidence, accepted_by, observed_at, disposition, run_state_after)
         VALUES (gen_random_uuid(), $1, $2, 2, $3, 'sess-x', 'process-start', 'worker-1', now(), 'running', 'running')`,
        [seeded.projectId, seeded.runId, seeded.instance.id],
      ),
    ).rejects.toThrow(/run_sessions_evidence_known/);
  });

  it("refuses a blank native session", async () => {
    const seeded = await seed();
    await leased(seeded);
    await expect(
      seeded.pool.query(
        `INSERT INTO run_sessions
                (id, project_id, run_id, attempt, instance_id, native_session_id,
                 evidence, accepted_by, observed_at, disposition, run_state_after)
         VALUES (gen_random_uuid(), $1, $2, 3, $3, '   ', 'native-receipt', 'worker-1', now(), 'running', 'running')`,
        [seeded.projectId, seeded.runId, seeded.instance.id],
      ),
    ).rejects.toThrow(/run_sessions_native_session_not_blank/);
  });

  it("refuses a diagnostic disposition that claims to have moved the run", async () => {
    const seeded = await seed();
    await leased(seeded);
    // disposition=diagnostic 时状态只能留在原地；这条由代码保证，
    // 表只管取值合法——这里验的是取值本身。
    await expect(
      seeded.pool.query(
        `INSERT INTO run_sessions
                (id, project_id, run_id, attempt, instance_id, native_session_id,
                 evidence, accepted_by, observed_at, disposition, run_state_after)
         VALUES (gen_random_uuid(), $1, $2, 4, $3, 'sess-x', 'native-receipt', 'worker-1', now(), 'moved', 'running')`,
        [seeded.projectId, seeded.runId, seeded.instance.id],
      ),
    ).rejects.toThrow(/run_sessions_disposition_known/);
  });
});
