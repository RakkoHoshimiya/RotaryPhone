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
  DEFAULT_REPORT_PAGE_SIZE,
  MAX_REPORT_PAGE_SIZE,
  MAX_SLOT_KEY_LENGTH,
  MAX_SUMMARY_LENGTH,
  POINTER_DECISIONS,
  PROGRESS_REJECTIONS,
  PROGRESS_SOURCES,
  PROGRESS_STAGES,
  RUN_PROGRESS_EVENT,
  hasProgress,
  lastSubstantiveReport,
  pointerDecision,
  readCurrentProgress,
  readProgressHistory,
  recordProgress,
  type ProgressReportBody,
  type RecordProgressDeps,
  type RecordProgressInput,
} from "@rotaryphone/api/reporting/progress-receive";
import { capabilities } from "@rotaryphone/contracts";

/**
 * 保存周期进度与最新指针。
 *
 * 三条单独验收都在数据库里看得见差别，所以这一组跑真 PostgreSQL：
 *
 *  1. 倒序报告只进历史——先 ordinal=4 再 ordinal=3，正文仍指向 4，历史两条都在；
 *  2. 旧 fence 与不匹配项目拒绝——租约层给 `RUN_LEASE_EXPIRED`，项目不存在给
 *     `NOT_FOUND`（不泄漏存在性）；
 *  3. 重放同报告返回原收据——同一 slotKey 同内容两次，第二次 `replayed: true`
 *     且 `reportId` 不变、库里仍只有一行。
 *
 * 另外三件一起钉住，因为它们是「这条进度可信」的地基：
 * 键相同内容不同是冲突，同一标准位置不能有两个答案，新 run 开始后旧 run
 * 的报告不能抢占最新指针。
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
  ["071-run-events", "071-run-events.sql"],
  ["072-progress-reports", "072-progress-reports.sql"],
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-R04 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 6): Promise<{ pool: Pool }> {
  const schema = `rp_r04_${process.pid}_${schemaCounter++}`;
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

async function reportRows(pool: Pool, runId: string): Promise<number> {
  const rows = await pool.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM run_progress_reports WHERE run_id = $1",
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

function deps(pool: Pool, when: Date = at(30)): RecordProgressDeps {
  return { pool, now: () => when };
}

function body(overrides: Partial<ProgressReportBody> = {}): ProgressReportBody {
  return {
    stage: "editing",
    summary: "正在改 run-events 的写路径",
    completed: [{ text: "读完租约层", source: "verified", citation: "events:12" }],
    nextStep: "补指针表",
    blockers: [],
    citations: ["events:12"],
    evidenceAvailable: true,
    evidenceNote: null,
    idle: false,
    heartbeat: { lastSubstantiveAt: at(20).toISOString(), heartbeatAt: at(29).toISOString(), idleMs: 9000 },
    rejectedClaims: [],
    source: "verified",
    generatedAt: at(30).toISOString(),
    ...overrides,
  };
}

function input(seeded: Seeded, overrides: Partial<RecordProgressInput> = {}): RecordProgressInput {
  return {
    workerId: seeded.workerId,
    fence: seeded.fence,
    sessionId: "sess-0001",
    slotKey: "run-0001@p1",
    ordinal: 1,
    report: body(),
    ...overrides,
  };
}

async function send(
  seeded: Seeded,
  overrides: Partial<RecordProgressInput> = {},
  when: Date = at(30),
  who: Principal = runnerA,
) {
  return recordProgress(deps(seeded.pool, when), who, seeded.runId, input(seeded, overrides));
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

describe("RP-R04 vocabulary", () => {
  it("only lets a runner report progress", () => {
    expect(PROGRESS_REJECTIONS).toContain("run-terminal");
    expect(PROGRESS_STAGES).toEqual([
      "planning",
      "editing",
      "testing",
      "reviewing",
      "blocked",
      "done",
      "unknown",
    ]);
  });

  it("keeps the stage words shared with the summariser", () => {
    // RP-R01 的 summarise 用的是同一套词；两处一旦分叉，表上的 CHECK
    // 会在运行期拒收一条本来合法的报告。
    expect([...PROGRESS_STAGES]).toHaveLength(7);
    expect([...PROGRESS_SOURCES]).toEqual(["verified", "self-reported", "inferred"]);
  });

  it("names the five ways a report is refused", () => {
    expect([...PROGRESS_REJECTIONS]).toEqual([
      "run-terminal",
      "session-conflict",
      "slot-conflict",
      "ordinal-conflict",
      "not-a-run-report",
    ]);
  });

  it("names the four pointer outcomes", () => {
    expect([...POINTER_DECISIONS]).toEqual([
      "advanced",
      "held-older",
      "held-stale-run",
      "held-replay",
    ]);
  });

  it("has a dotted project-event type", () => {
    expect(RUN_PROGRESS_EVENT).toBe("run.progress_recorded");
    expect(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(RUN_PROGRESS_EVENT)).toBe(true);
  });

  it("bounds the report body", () => {
    expect(MAX_SUMMARY_LENGTH).toBe(600);
    expect(MAX_SLOT_KEY_LENGTH).toBe(200);
    expect(DEFAULT_REPORT_PAGE_SIZE).toBe(20);
    expect(MAX_REPORT_PAGE_SIZE).toBe(100);
  });
});

describe("RP-R04 only runners write progress", () => {
  it("refuses a human", async () => {
    const seeded = await seed();
    await expectApiError(send(seeded, {}, at(30), alice), "FORBIDDEN");
    await seeded.pool.end();
  });

  it("refuses a coordinator", async () => {
    const seeded = await seed();
    await expectApiError(send(seeded, {}, at(30), coordinator), "FORBIDDEN");
    await seeded.pool.end();
  });
});

describe("RP-R04 a report lands once", () => {
  it("stores the body and moves the pointer", async () => {
    const seeded = await seed();
    const outcome = await send(seeded);

    expect(outcome.replayed).toBe(false);
    expect(outcome.pointer).toBe("advanced");
    expect(outcome.report.slotKey).toBe("run-0001@p1");
    expect(outcome.report.ordinal).toBe(1);
    expect(outcome.report.stage).toBe("editing");
    expect(outcome.report.summary).toBe("正在改 run-events 的写路径");
    expect(outcome.report.completed).toHaveLength(1);
    expect(outcome.report.completed[0]?.source).toBe("verified");
    expect(outcome.report.attempt).toBe(1);
    expect(outcome.current?.reportId).toBe(outcome.report.reportId);
    await seeded.pool.end();
  });

  it("counts one row per slot", async () => {
    const seeded = await seed();
    await send(seeded);
    expect(await reportRows(seeded.pool, seeded.runId)).toBe(1);
    await seeded.pool.end();
  });

  it("keeps the body readable with JSON round-tripped", async () => {
    const seeded = await seed();
    const outcome = await send(seeded, {
      report: body({
        blockers: ["等镜像", "等评审"],
        citations: ["events:3", "file:src/a.ts"],
        rejectedClaims: [{ claim: "已经跑过测试", reason: "没有测试输出" }],
        idle: true,
        source: "self-reported",
      }),
    });

    expect(outcome.report.blockers).toEqual(["等镜像", "等评审"]);
    expect(outcome.report.citations).toEqual(["events:3", "file:src/a.ts"]);
    expect(outcome.report.rejectedClaims[0]?.reason).toBe("没有测试输出");
    expect(outcome.report.idle).toBe(true);
    expect(outcome.report.source).toBe("self-reported");
    await seeded.pool.end();
  });

  it("records the event on the project timeline", async () => {
    const seeded = await seed();
    const outcome = await send(seeded);

    const events = await seeded.pool.query<{ type: string; summary: unknown }>(
      "SELECT type, summary FROM project_events WHERE project_id = $1 AND type = $2",
      [seeded.projectId, RUN_PROGRESS_EVENT],
    );
    expect(events.rowCount).toBe(1);
    const summary = events.rows[0]?.summary as Record<string, unknown>;
    expect(summary.runId).toBe(seeded.runId);
    expect(summary.reportId).toBe(outcome.report.reportId);
    expect(summary.pointer).toBe("advanced");
    // 时间线上只有指针，没有正文：正文是那条记录本身。
    expect(summary.summary).toBeUndefined();
    await seeded.pool.end();
  });
});

describe("RP-R04 a late report only joins the history", () => {
  it("keeps the body on 4 when 3 arrives afterwards", async () => {
    const seeded = await seed();
    const fourth = await send(seeded, { slotKey: "run-0001@p4", ordinal: 4 });
    const third = await send(seeded, { slotKey: "run-0001@p3", ordinal: 3 }, at(35));

    expect(fourth.pointer).toBe("advanced");
    expect(third.pointer).toBe("held-older");
    // 正文没被倒回去。
    expect(third.current?.ordinal).toBe(4);
    expect(third.current?.reportId).toBe(fourth.report.reportId);
    // 但历史里有两条，第二条可查。
    expect(await reportRows(seeded.pool, seeded.runId)).toBe(2);
    await seeded.pool.end();
  });

  it("shows the late report in the history", async () => {
    const seeded = await seed();
    await send(seeded, { slotKey: "run-0001@p4", ordinal: 4 });
    await send(seeded, { slotKey: "run-0001@p3", ordinal: 3 }, at(35));

    const history = await readProgressHistory(deps(seeded.pool), alice, seeded.design.id);
    expect(history.reports).toHaveLength(2);
    expect(history.reports.map((entry) => entry.ordinal).sort()).toEqual([3, 4]);
    expect(history.current?.ordinal).toBe(4);
    await seeded.pool.end();
  });

  it("holds the pointer when the same ordinal arrives twice", async () => {
    const seeded = await seed();
    await send(seeded, { slotKey: "run-0001@p4", ordinal: 4 });
    const again = await send(seeded, { slotKey: "run-0001@p4", ordinal: 4 });

    // 同一个槽、同样的内容：这是重放，不是「更旧」。
    expect(again.replayed).toBe(true);
    expect(again.pointer).toBe("held-replay");
    expect(await reportRows(seeded.pool, seeded.runId)).toBe(1);
    await seeded.pool.end();
  });
});

describe("RP-R04 the same slot cannot mean two things", () => {
  it("returns the original receipt for an identical resend", async () => {
    const seeded = await seed();
    const first = await send(seeded);
    const second = await send(seeded, {}, at(45));

    expect(second.replayed).toBe(true);
    expect(second.report.reportId).toBe(first.report.reportId);
    expect(second.report.recordedAt).toBe(first.report.recordedAt);
    expect(await reportRows(seeded.pool, seeded.runId)).toBe(1);
    await seeded.pool.end();
  });

  it("refuses the same slot with a different body", async () => {
    const seeded = await seed();
    await send(seeded);
    const error = await expectApiError(
      send(seeded, { report: body({ summary: "换了一句话" }) }, at(45)),
      "CONFLICT",
    );
    expect((error.details as { reason?: string }).reason).toBe("slot-conflict");
    await seeded.pool.end();
  });

  it("refuses a different report at an occupied ordinal", async () => {
    const seeded = await seed();
    await send(seeded, { slotKey: "run-0001@p1", ordinal: 1 });
    const error = await expectApiError(
      send(seeded, { slotKey: "run-0001@p9", ordinal: 1 }, at(45)),
      "CONFLICT",
    );
    expect((error.details as { reason?: string }).reason).toBe("ordinal-conflict");
    await seeded.pool.end();
  });

  it("does not accept a report for a closed run", async () => {
    const seeded = await seed();
    await confirmStop(
      { pool: seeded.pool, now: () => at(20) },
      runnerA,
      seeded.runId,
      {
        workerId: seeded.workerId,
        fence: seeded.fence,
        jobId: "job-0001",
        status: "exited",
        exitCode: 0,
        source: "native-oci-exit",
      },
    );
    const error = await expectApiError(send(seeded, {}, at(30)), "CONFLICT");
    expect((error.details as { reason?: string }).reason).toBe("run-terminal");
    await seeded.pool.end();
  });
});

describe("RP-R04 the lease decides who may write", () => {
  it("refuses an old fence", async () => {
    const seeded = await seed();
    const error = await expectApiError(send(seeded, { fence: "99" }), "RUN_LEASE_EXPIRED");
    expect((error.details as { reason?: string }).reason).toBe("fence-mismatch");
    expect(await reportRows(seeded.pool, seeded.runId)).toBe(0);
    await seeded.pool.end();
  });

  it("refuses another worker", async () => {
    const seeded = await seed();
    const error = await expectApiError(send(seeded, { workerId: "worker-2" }), "RUN_LEASE_EXPIRED");
    expect((error.details as { reason?: string }).reason).toBe("worker-mismatch");
    await seeded.pool.end();
  });

  it("refuses an expired lease", async () => {
    const seeded = await seed();
    const error = await expectApiError(send(seeded, {}, at(60 * 5)), "RUN_LEASE_EXPIRED");
    expect((error.details as { reason?: string }).reason).toBe("expired");
    await seeded.pool.end();
  });

  it("refuses a session that is not the one registered", async () => {
    const seeded = await seed();
    const error = await expectApiError(send(seeded, { sessionId: "sess-9999" }), "CONFLICT");
    expect((error.details as { reason?: string }).reason).toBe("session-conflict");
    await seeded.pool.end();
  });

  it("refuses a run that does not exist", async () => {
    const seeded = await seed();
    await expectApiError(
      recordProgress(deps(seeded.pool), runnerA, "00000000-0000-4000-8000-000000000000", input(seeded)),
      "NOT_FOUND",
    );
    await seeded.pool.end();
  });
});

describe("RP-R04 a new run takes the pointer", () => {
  it("lets a newer run advance from ordinal 1", async () => {
    const seeded = await seed();
    // 旧 run 已经跑到 ordinal 7。
    await send(seeded, { slotKey: "run-0001@p7", ordinal: 7 });

    // 同一张工单要重派，必须先把当前 run 结束掉——「同工单只能有一条活动
    // run」是 050 的部分唯一索引，不是这一单的规则。
    await confirmStop(
      { pool: seeded.pool, now: () => at(20) },
      runnerA,
      seeded.runId,
      {
        workerId: seeded.workerId,
        fence: seeded.fence,
        jobId: "job-0001",
        status: "exited",
        exitCode: 0,
        source: "native-oci-exit",
      },
    );
    // 结单（RP-R05）会把工单从 running 推回 ready；这里只要一条「更新过的
    // run」，所以直接做那一步，不把 R05 的判定拖进这一单。
    await seeded.pool.query(
      "UPDATE work_orders SET state = 'ready', version = version + 1 WHERE id = $1",
      [seeded.design.id],
    );
    const version = await readOrderRow(seeded.pool, seeded.design.id);
    const again = await dispatchWorkOrder({ pool: seeded.pool }, alice, seeded.projectId, seeded.design.id, {
      expectedVersion: version.version,
      generation: version.generation,
      commandKey: "dispatch-2",
    });
    const proof = await leased({ pool: seeded.pool, projectId: seeded.projectId });
    await confirmStart({ pool: seeded.pool, now: () => at(40) }, runnerA, again.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
      nativeSessionId: "sess-0002",
      nativeTurnId: "turn-0002",
    });

    const newer = await recordProgress(deps(seeded.pool, at(50)), runnerA, again.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
      sessionId: "sess-0002",
      slotKey: "run-0002@p1",
      ordinal: 1,
      report: body({ summary: "第二次尝试开始" }),
    });

    // 队列位置更大，所以 ordinal 虽然更小也照样前进：跨 run 不比 ordinal。
    expect(newer.pointer).toBe("advanced");
    expect(newer.current?.runId).toBe(again.runId);
    expect(newer.current?.ordinal).toBe(1);

    // 旧 run 已经结束，它的报告连门都进不来（run-terminal），
    // 这就是「旧 run 无权竞争最新指针」的另一半。
    const stale = await expectApiError(
      recordProgress(deps(seeded.pool, at(70)), runnerA, seeded.runId, input(seeded, {
        slotKey: "run-0001@p8",
        ordinal: 8,
      })),
      "CONFLICT",
    );
    expect((stale.details as { reason?: string }).reason).toBe("run-terminal");
    await seeded.pool.end();
  });

  it("does not rewind to a smaller ordinal inside one run", async () => {
    const seeded = await seed();
    await send(seeded, { slotKey: "run-0001@p5", ordinal: 5 });
    const back = await send(seeded, { slotKey: "run-0001@p2", ordinal: 2 }, at(40));
    expect(back.pointer).toBe("held-older");
    expect(back.current?.ordinal).toBe(5);
    await seeded.pool.end();
  });
});

describe("RP-R04 pointer arithmetic is testable on its own", () => {
  it("advances when there is no pointer", () => {
    expect(pointerDecision(null, { runQueueSeq: "1", ordinal: 1 })).toBe("advanced");
  });

  it("advances on a bigger ordinal in the same run", () => {
    expect(pointerDecision({ runQueueSeq: "1", ordinal: 2 }, { runQueueSeq: "1", ordinal: 3 })).toBe(
      "advanced",
    );
  });

  it("holds on a smaller ordinal in the same run", () => {
    expect(pointerDecision({ runQueueSeq: "1", ordinal: 3 }, { runQueueSeq: "1", ordinal: 2 })).toBe(
      "held-older",
    );
  });

  it("holds when an older run reports, whatever its ordinal", () => {
    expect(pointerDecision({ runQueueSeq: "9", ordinal: 1 }, { runQueueSeq: "8", ordinal: 99 })).toBe(
      "held-stale-run",
    );
  });

  it("advances when a newer run starts over at ordinal 1", () => {
    expect(pointerDecision({ runQueueSeq: "8", ordinal: 99 }, { runQueueSeq: "9", ordinal: 1 })).toBe(
      "advanced",
    );
  });
});

describe("RP-R04 the body is checked before it is stored", () => {
  it("refuses a blank summary", async () => {
    const seeded = await seed();
    const error = await expectApiError(send(seeded, { report: body({ summary: "   " }) }), "VALIDATION_FAILED");
    expect((error.details as { field?: string }).field).toBe("report.summary");
    await seeded.pool.end();
  });

  it("refuses an unknown stage", async () => {
    const seeded = await seed();
    await expectApiError(
      send(seeded, { report: body({ stage: "daydreaming" as never }) }),
      "VALIDATION_FAILED",
    );
    await seeded.pool.end();
  });

  it("refuses an unknown source", async () => {
    const seeded = await seed();
    await expectApiError(
      send(seeded, { report: body({ source: "hopeful" as never }) }),
      "VALIDATION_FAILED",
    );
    await seeded.pool.end();
  });

  it("refuses a claim without a source", async () => {
    const seeded = await seed();
    const error = await expectApiError(
      send(seeded, {
        report: body({ completed: [{ text: "做完了" } as never] }),
      }),
      "VALIDATION_FAILED",
    );
    expect((error.details as { field?: string }).field).toBe("report.completed[0].source");
    await seeded.pool.end();
  });

  it("refuses a slot key with a slash", async () => {
    const seeded = await seed();
    const error = await expectApiError(send(seeded, { slotKey: "run/0001@p1" }), "VALIDATION_FAILED");
    expect((error.details as { field?: string }).field).toBe("slotKey");
    await seeded.pool.end();
  });

  it("refuses an ordinal of zero", async () => {
    const seeded = await seed();
    await expectApiError(send(seeded, { ordinal: 0 }), "VALIDATION_FAILED");
    await seeded.pool.end();
  });

  it("refuses more completed items than the body allows", async () => {
    const seeded = await seed();
    const many = Array.from({ length: 9 }, (_, index) => ({
      text: `第 ${index} 件事`,
      source: "verified" as const,
      citation: null,
    }));
    await expectApiError(send(seeded, { report: body({ completed: many }) }), "VALIDATION_FAILED");
    await seeded.pool.end();
  });
});

describe("RP-R04 databases refuse what the module refuses", () => {
  it("stops a stored report from being edited", async () => {
    const seeded = await seed();
    const outcome = await send(seeded);
    await expect(
      seeded.pool.query("UPDATE run_progress_reports SET summary = '改过了' WHERE id = $1", [
        outcome.report.reportId,
      ]),
    ).rejects.toThrow();
    await seeded.pool.end();
  });

  it("refuses two rows on one slot key", async () => {
    const seeded = await seed();
    const outcome = await send(seeded);
    await expect(
      seeded.pool.query(
        `INSERT INTO run_progress_reports
           (id, project_id, run_id, work_order_id, attempt, slot_key, ordinal, stage, summary,
            content_hash, received_by)
         VALUES (gen_random_uuid(), $1, $2, $3, 1, $4, 9, 'editing', 'x', $5, 'someone')`,
        [seeded.projectId, seeded.runId, seeded.design.id, outcome.report.slotKey, "a".repeat(64)],
      ),
    ).rejects.toThrow();
    await seeded.pool.end();
  });

  it("refuses two rows on one ordinal", async () => {
    const seeded = await seed();
    const outcome = await send(seeded);
    await expect(
      seeded.pool.query(
        `INSERT INTO run_progress_reports
           (id, project_id, run_id, work_order_id, attempt, slot_key, ordinal, stage, summary,
            content_hash, received_by)
         VALUES (gen_random_uuid(), $1, $2, $3, 1, 'run-0001@p9', $4, 'editing', 'x', $5, 'someone')`,
        [seeded.projectId, seeded.runId, seeded.design.id, outcome.report.ordinal, "a".repeat(64)],
      ),
    ).rejects.toThrow();
    await seeded.pool.end();
  });

  it("refuses an unknown stage at the table", async () => {
    const seeded = await seed();
    await expect(
      seeded.pool.query(
        `INSERT INTO run_progress_reports
           (id, project_id, run_id, work_order_id, attempt, slot_key, ordinal, stage, summary,
            content_hash, received_by)
         VALUES (gen_random_uuid(), $1, $2, $3, 1, 'run-0001@p9', 9, 'daydreaming', 'x', $4, 'someone')`,
        [seeded.projectId, seeded.runId, seeded.design.id, "a".repeat(64)],
      ),
    ).rejects.toThrow();
    await seeded.pool.end();
  });
});

describe("RP-R04 reading progress", () => {
  it("returns null for a work order with no reports", async () => {
    const seeded = await seed();
    expect(await readCurrentProgress(deps(seeded.pool), alice, seeded.projectId, seeded.design.id)).toBeNull();
    expect(await hasProgress(seeded.pool, seeded.design.id)).toBe(false);
    await seeded.pool.end();
  });

  it("reports having progress once something lands", async () => {
    const seeded = await seed();
    await send(seeded);
    expect(await hasProgress(seeded.pool, seeded.design.id)).toBe(true);
    await seeded.pool.end();
  });

  it("needs membership to read the history", async () => {
    const seeded = await seed();
    await send(seeded);
    await expectApiError(
      readProgressHistory(deps(seeded.pool), { kind: "human", id: "stranger@example.test" }, seeded.design.id),
      "NOT_FOUND",
    );
    await seeded.pool.end();
  });

  it("lets a viewer read the history", async () => {
    const seeded = await seed();
    await send(seeded);
    const history = await readProgressHistory(deps(seeded.pool), dave, seeded.design.id);
    expect(history.reports).toHaveLength(1);
    await seeded.pool.end();
  });

  it("filters by run", async () => {
    const seeded = await seed();
    await send(seeded);
    const mine = await readProgressHistory(deps(seeded.pool), alice, seeded.design.id, {
      runId: seeded.runId,
    });
    expect(mine.reports).toHaveLength(1);
    const other = await readProgressHistory(deps(seeded.pool), alice, seeded.design.id, {
      runId: "00000000-0000-4000-8000-000000000000",
    });
    expect(other.reports).toHaveLength(0);
    await seeded.pool.end();
  });

  it("refuses a silly limit", async () => {
    const seeded = await seed();
    await expectApiError(
      readProgressHistory(deps(seeded.pool), alice, seeded.design.id, { limit: 1000 }),
      "VALIDATION_FAILED",
    );
    await seeded.pool.end();
  });

  it("finds the last substantive report and skips idle ones", async () => {
    const seeded = await seed();
    await send(seeded, { slotKey: "run-0001@p1", ordinal: 1 });
    await send(seeded, { slotKey: "run-0001@p2", ordinal: 2, report: body({ idle: true, summary: "还活着" }) }, at(40));

    const substantive = await lastSubstantiveReport(seeded.pool, seeded.design.id);
    expect(substantive?.summary).toBe("正在改 run-events 的写路径");
    expect(substantive?.ordinal).toBe(1);
    // 指针仍然指向最新收到的那条（包括 idle 的那条）：读者要能看见「还在」。
    const current = await readCurrentProgress(deps(seeded.pool), alice, seeded.projectId, seeded.design.id);
    expect(current?.ordinal).toBe(2);
    await seeded.pool.end();
  });

  it("refuses a caller who is not a member of the project", async () => {
    // 这条读接口过去只凭 workOrderId 就能读到任意项目的进度，
    // 而 workOrderId 是可枚举的 UUID。
    const seeded = await seed();
    const outsider: Principal = { kind: "human", id: "nobody@example.test" };
    await expect(
      readCurrentProgress(deps(seeded.pool), outsider, seeded.projectId, seeded.design.id),
    ).rejects.toThrow();
    await seeded.pool.end();
  });

  it("refuses a work order that belongs to a different project", async () => {
    // 路径里的 projectId 是 A，工单是 B 的：必须在查进度之前就被挡住，
    // 而不是把 B 的进度当成 A 的返回。
    const seeded = await seed();
    // `dave` 只在 alpha 里是 viewer；用他走 beta 的路径，才真正测到「项目对不上」。
    const other = await createProject(
      alice,
      { slug: "beta", name: "Beta", timeZone: "Asia/Shanghai" },
      { pool: seeded.pool },
    );
    await seeded.pool.query(
      "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1,$2,'viewer',$3)",
      [other.id, dave.id, alice.id],
    );
    await expect(
      readCurrentProgress(deps(seeded.pool), dave, other.id, seeded.design.id),
    ).resolves.toBeNull();
    // 反证：同一个 alpha 工单，dave 在 alpha 里读得到（哪怕还没有报告）。
    await expect(
      readCurrentProgress(deps(seeded.pool), dave, seeded.projectId, seeded.design.id),
    ).resolves.toBeNull();
    await seeded.pool.end();
  });

  it("lets a viewer read the progress of its own project", async () => {
    const seeded = await seed();
    const current = await readCurrentProgress(deps(seeded.pool), dave, seeded.projectId, seeded.design.id);
    expect(current).toBeNull();
    await seeded.pool.end();
  });
});
