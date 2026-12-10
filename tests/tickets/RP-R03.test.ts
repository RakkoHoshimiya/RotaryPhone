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
import {
  ACTIVITY_REJECTIONS,
  DEFAULT_EVENT_PAGE_SIZE,
  MAX_EVENTS_PER_BATCH,
  MAX_EVENT_PAGE_SIZE,
  MAX_EVENT_TEXT_LENGTH,
  RUN_ACTIVITY_EVENT,
  RUN_EVENTS_REPORTER_KIND,
  hasActivity,
  latestSourceSeq,
  readRunEvents,
  reportRunEvents,
  type ActivityEventInput,
  type ReportEventsInput,
  type RunEventsDeps,
} from "@rotaryphone/api/reporting/run-events";
import { capabilities } from "@rotaryphone/contracts";

/**
 * 运行活动事件。
 *
 * 三条验收都要在数据库里看得见差别，所以这一组跑真 PostgreSQL：
 *
 *  1. 重复活动不重复写——同 (run, sourceSeq) 第二次上报读回同样的行数，
 *     并把条数记在 `replayed` 上；
 *  2. 旧 fence 或错会话拒绝——租约层给出 `RUN_LEASE_EXPIRED`，
 *     会话对不上给出 `CONFLICT` + `session-conflict`；
 *  3. 敏感内容不进共享活动——带 `reasoning` 的上报在写库之前就被拒，
 *     项目时间线上只有计数与类别。
 *
 * 另外两件事一并钉住，因为它们是「这条流可信」的地基：
 * 同一序号不能代表两件事，序号必须严格递增。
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
  ["071-run-events", "071-run-events.sql"],
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-R03 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 6): Promise<{ pool: Pool }> {
  const schema = `rp_r03_${process.pid}_${schemaCounter++}`;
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
  runId: string;
  workerId: string;
  fence: string;
  instanceId: string;
}

/**
 * 一条已派工、已领取、已确认原生的工单——活动只可能发生在这个状态之后。
 */
async function seed(options: { session?: string } = {}): Promise<Seeded> {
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
  await confirmStart({ pool, now: () => T0 }, runnerA, dispatched.runId, {
    workerId: proof.workerId,
    fence: proof.fence,
    nativeSessionId: options.session ?? "sess-0001",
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
    instanceId: instance.id,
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

async function eventRows(pool: Pool, runId: string): Promise<number> {
  const rows = await pool.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM run_events WHERE run_id = $1",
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

function deps(pool: Pool, when: Date = T0): RunEventsDeps {
  return { pool, now: () => when };
}

function batch(...events: ActivityEventInput[]): ActivityEventInput[] {
  return events;
}

function input(
  seeded: Seeded,
  overrides: Partial<ReportEventsInput> = {},
): ReportEventsInput {
  return {
    workerId: seeded.workerId,
    fence: seeded.fence,
    sessionId: "sess-0001",
    events: batch({ sourceSeq: 1, kind: "message", text: "开始读仓库结构" }),
    ...overrides,
  };
}

async function report(
  seeded: Seeded,
  overrides: Partial<ReportEventsInput> = {},
  when: Date = at(30),
  who: Principal = runnerA,
) {
  return reportRunEvents(deps(seeded.pool, when), who, seeded.runId, input(seeded, overrides));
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

describe("RP-R03 vocabulary", () => {
  it("only lets a runner report activity", () => {
    expect(RUN_EVENTS_REPORTER_KIND).toBe("runner");
  });

  it("caps one batch so it fits in one transaction", () => {
    expect(MAX_EVENTS_PER_BATCH).toBe(200);
    expect(MAX_EVENT_TEXT_LENGTH).toBe(1000);
    expect(DEFAULT_EVENT_PAGE_SIZE).toBe(100);
    expect(MAX_EVENT_PAGE_SIZE).toBe(500);
  });

  it("names the four ways a batch is refused", () => {
    expect([...ACTIVITY_REJECTIONS]).toEqual([
      "run-terminal",
      "session-conflict",
      "source-seq-conflict",
      "sequence-not-increasing",
    ]);
  });

  it("has a dotted project-event type", () => {
    expect(RUN_ACTIVITY_EVENT).toMatch(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
  });
});

describe("RP-R03 only runners may report", () => {
  it("rejects a human even with full project rights", async () => {
    const seeded = await seed();
    await expectApiError(
      reportRunEvents(deps(seeded.pool), alice, seeded.runId, input(seeded)),
      "FORBIDDEN",
    );
    expect(await eventRows(seeded.pool, seeded.runId)).toBe(0);
  });

  it("rejects the coordinator principal", async () => {
    const seeded = await seed();
    await expectApiError(
      reportRunEvents(deps(seeded.pool), coordinator, seeded.runId, input(seeded)),
      "FORBIDDEN",
    );
  });
});

describe("RP-R03 one batch lands as one stream", () => {
  it("writes every event of the batch under one batch id", async () => {
    const seeded = await seed();
    const outcome = await report(
      seeded,
      {
        events: batch(
          { sourceSeq: 1, kind: "message", text: "读目录" },
          { sourceSeq: 2, kind: "tool_call", tool: "shell", text: "ls -la" },
          { sourceSeq: 3, kind: "tool_result", tool: "shell", text: "…" },
        ),
      },
    );

    expect(outcome.inserted).toBe(3);
    expect(outcome.replayed).toBe(0);
    expect(outcome.events.map((event) => event.sourceSeq)).toEqual(["1", "2", "3"]);
    expect(outcome.latestSourceSeq).toBe("3");
    expect(await eventRows(seeded.pool, seeded.runId)).toBe(3);

    const batches = await seeded.pool.query<{ batch_id: string; count: string }>(
      "SELECT batch_id, count(*)::text AS count FROM run_events WHERE run_id = $1 GROUP BY batch_id",
      [seeded.runId],
    );
    expect(batches.rows).toHaveLength(1);
    expect(batches.rows[0]?.batch_id).toBe(outcome.batchId);
    expect(batches.rows[0]?.count).toBe("3");
  });

  it("stamps the attempt the lease belongs to", async () => {
    const seeded = await seed();
    const outcome = await report(seeded);
    expect(outcome.attempt).toBe(1);
    const rows = await seeded.pool.query<{ attempt: number; instance_id: string; worker_id: string }>(
      "SELECT attempt, instance_id, worker_id FROM run_events WHERE run_id = $1",
      [seeded.runId],
    );
    expect(rows.rows[0]?.attempt).toBe(1);
    expect(rows.rows[0]?.instance_id).toBe(seeded.instanceId);
    expect(rows.rows[0]?.worker_id).toBe(seeded.workerId);
  });

  it("never touches the work order", async () => {
    const seeded = await seed();
    const before = await readOrderRow(seeded.pool, seeded.design.id);
    await report(seeded);
    const after = await readOrderRow(seeded.pool, seeded.design.id);
    // 活动是「它在做什么」，不是「它做到了哪一步」。
    expect(after.state).toBe(before.state);
    expect(after.version).toBe(before.version);
  });

  it("leaves the run running", async () => {
    const seeded = await seed();
    await report(seeded);
    expect(await runState(seeded.pool, seeded.runId)).toBe("running");
  });
});

describe("RP-R03 the same activity is written once", () => {
  it("replays an identical batch without writing a second row", async () => {
    const seeded = await seed();
    const first = await report(seeded);
    const second = await report(seeded);

    expect(first.inserted).toBe(1);
    expect(second.inserted).toBe(0);
    expect(second.replayed).toBe(1);
    expect(second.events).toHaveLength(0);
    expect(await eventRows(seeded.pool, seeded.runId)).toBe(1);
  });

  it("keeps the original row when the same sequence comes back", async () => {
    const seeded = await seed();
    const first = await report(seeded);
    await report(seeded);
    const rows = await seeded.pool.query<{ id: string }>(
      "SELECT id FROM run_events WHERE run_id = $1",
      [seeded.runId],
    );
    expect(rows.rows.map((row) => row.id)).toEqual(first.events.map((event) => event.eventId));
  });

  it("refuses the same sequence carrying different content", async () => {
    const seeded = await seed();
    await report(seeded);
    const error = await expectApiError(
      report(seeded, { events: batch({ sourceSeq: 1, kind: "message", text: "别的内容" }) }),
      "CONFLICT",
    );
    expect((error.details as { reason?: string }).reason).toBe("source-seq-conflict");
    expect(await eventRows(seeded.pool, seeded.runId)).toBe(1);
  });

  it("treats a partly overlapping batch as a replay plus new events", async () => {
    const seeded = await seed();
    await report(seeded, {
      events: batch({ sourceSeq: 1, kind: "message", text: "一" }, { sourceSeq: 2, kind: "plan", text: "二" }),
    });
    const second = await report(
      seeded,
      {
        events: batch(
          { sourceSeq: 2, kind: "plan", text: "二" },
          { sourceSeq: 3, kind: "status", text: "三" },
        ),
      },
      at(45),
    );
    expect(second.replayed).toBe(1);
    expect(second.inserted).toBe(1);
    expect(second.latestSourceSeq).toBe("3");
    expect(await eventRows(seeded.pool, seeded.runId)).toBe(3);
  });
});

describe("RP-R03 an old fence or another session is refused", () => {
  it("refuses a report from a worker that does not own the lease", async () => {
    const seeded = await seed();
    const error = await expectApiError(
      report(seeded, { workerId: "worker-2" }),
      "RUN_LEASE_EXPIRED",
    );
    expect((error.details as { reason?: string }).reason).toBe("worker-mismatch");
    expect(await eventRows(seeded.pool, seeded.runId)).toBe(0);
  });

  it("refuses a report carrying a stale fence", async () => {
    const seeded = await seed();
    const error = await expectApiError(report(seeded, { fence: "9999" }), "RUN_LEASE_EXPIRED");
    expect((error.details as { reason?: string }).reason).toBe("fence-mismatch");
  });

  it("refuses a session that is not the one registered for this attempt", async () => {
    const seeded = await seed();
    const error = await expectApiError(report(seeded, { sessionId: "sess-9999" }), "CONFLICT");
    expect((error.details as { reason?: string }).reason).toBe("session-conflict");
    expect(await eventRows(seeded.pool, seeded.runId)).toBe(0);
  });

  it("refuses when the run has no registered session at all", async () => {
    const seeded = await seed();
    await seeded.pool.query("DELETE FROM run_sessions WHERE run_id = $1", [seeded.runId]);
    const error = await expectApiError(report(seeded), "CONFLICT");
    expect((error.details as { reason?: string }).reason).toBe("session-conflict");
  });

  it("refuses activity on a run that already ended", async () => {
    const seeded = await seed();
    await seeded.pool.query(
      "UPDATE runs SET state = 'canceled', canceled_at = now() WHERE id = $1",
      [seeded.runId],
    );
    const error = await expectApiError(report(seeded), "CONFLICT");
    expect((error.details as { reason?: string }).reason).toBe("run-terminal");
  });
});

describe("RP-R03 sensitive content never lands", () => {
  it("refuses an event carrying a reasoning field", async () => {
    const seeded = await seed();
    const error = await expectApiError(
      report(seeded, {
        events: [
          {
            sourceSeq: 1,
            kind: "message",
            text: "…",
            reasoning: "想了很多",
          } as unknown as ActivityEventInput,
        ],
      }),
      "VALIDATION_FAILED",
    );
    expect((error.details as { forbidden?: string[] }).forbidden).toEqual(["$.reasoning"]);
    expect(await eventRows(seeded.pool, seeded.runId)).toBe(0);
  });

  it("refuses an event carrying an apiKey field", async () => {
    const seeded = await seed();
    await expectApiError(
      report(seeded, {
        events: [{ sourceSeq: 1, kind: "status", apiKey: "sk-live" } as unknown as ActivityEventInput],
      }),
      "VALIDATION_FAILED",
    );
  });

  it("refuses any field it does not recognise", async () => {
    const seeded = await seed();
    const error = await expectApiError(
      report(seeded, {
        events: [
          { sourceSeq: 1, kind: "message", text: "…", payload: { big: "blob" } } as unknown as ActivityEventInput,
        ],
      }),
      "VALIDATION_FAILED",
    );
    expect((error.details as { unexpected?: string[] }).unexpected).toEqual(["payload"]);
  });

  it("never puts event text on the project timeline", async () => {
    const seeded = await seed();
    await report(seeded, {
      events: batch({ sourceSeq: 1, kind: "message", text: "这一段话只属于这条运行" }),
    });

    const events = await seeded.pool.query<{ type: string; summary: Record<string, unknown> }>(
      "SELECT type, summary FROM project_events WHERE project_id = $1",
      [seeded.projectId],
    );
    const activity = events.rows.filter((row) => row.type === RUN_ACTIVITY_EVENT);
    expect(activity).toHaveLength(1);
    const summary = activity[0]?.summary ?? {};
    expect(summary).not.toHaveProperty("text");
    expect(summary).toMatchObject({ inserted: 1, firstSeq: "1", lastSeq: "1", kinds: "message" });
    expect(JSON.stringify(events.rows)).not.toContain("这一段话只属于这条运行");
  });

  it("does not put an empty batch on the timeline", async () => {
    const seeded = await seed();
    await report(seeded);
    await report(seeded); // 全部回放，没有新行
    const events = await seeded.pool.query<{ type: string }>(
      "SELECT type FROM project_events WHERE project_id = $1 AND type = $2",
      [seeded.projectId, RUN_ACTIVITY_EVENT],
    );
    // 回放不该在时间线上留下「又发生了一次」的痕迹。
    expect(events.rows).toHaveLength(1);
  });
});

describe("RP-R03 the stream only makes sense in order", () => {
  it("refuses a batch whose sequence goes backwards", async () => {
    const seeded = await seed();
    const error = await expectApiError(
      report(seeded, {
        events: batch(
          { sourceSeq: 5, kind: "message", text: "五" },
          { sourceSeq: 4, kind: "message", text: "四" },
        ),
      }),
      "VALIDATION_FAILED",
    );
    expect((error.details as { reason?: string }).reason).toBe("sequence-not-increasing");
    expect(await eventRows(seeded.pool, seeded.runId)).toBe(0);
  });

  it("refuses a batch that repeats a sequence inside itself", async () => {
    const seeded = await seed();
    await expectApiError(
      report(seeded, {
        events: batch(
          { sourceSeq: 7, kind: "message", text: "甲" },
          { sourceSeq: 7, kind: "message", text: "乙" },
        ),
      }),
      "VALIDATION_FAILED",
    );
  });

  it("accepts a sequence that leaves a gap", async () => {
    const seeded = await seed();
    const outcome = await report(
      seeded,
      { events: batch({ sourceSeq: 10, kind: "message", text: "十" }) },
    );
    // 缺口是上报方的事，控制面照样存：丢了几条要能看见，而不是被填补。
    expect(outcome.inserted).toBe(1);
    expect(outcome.latestSourceSeq).toBe("10");
  });

  it("accepts a sequence sent as a decimal string", async () => {
    const seeded = await seed();
    const outcome = await report(
      seeded,
      { events: batch({ sourceSeq: "9007199254740993", kind: "message", text: "大号" }) },
    );
    expect(outcome.events[0]?.sourceSeq).toBe("9007199254740993");
  });
});

describe("RP-R03 event shapes", () => {
  it("requires a tool name on tool events", async () => {
    const seeded = await seed();
    const error = await expectApiError(
      report(seeded, { events: batch({ sourceSeq: 1, kind: "tool_call" }) }),
      "VALIDATION_FAILED",
    );
    expect((error.details as { field?: string }).field).toBe("events[0].tool");
  });

  it("does not require a tool name on a message", async () => {
    const seeded = await seed();
    const outcome = await report(seeded, {
      events: batch({ sourceSeq: 1, kind: "message", text: "只有话" }),
    });
    expect(outcome.events[0]?.tool).toBeNull();
  });

  it("rejects a kind that is not in the contract", async () => {
    const seeded = await seed();
    const error = await expectApiError(
      report(seeded, {
        events: [{ sourceSeq: 1, kind: "thinking" } as unknown as ActivityEventInput],
      }),
      "VALIDATION_FAILED",
    );
    expect((error.details as { field?: string }).field).toBe("events[0].kind");
  });

  it("treats an empty text as no text at all", async () => {
    const seeded = await seed();
    const outcome = await report(seeded, {
      events: batch({ sourceSeq: 1, kind: "status", text: "" }),
    });
    expect(outcome.events[0]?.text).toBeNull();
  });

  it("clips nothing and refuses an over-long text instead", async () => {
    const seeded = await seed();
    const error = await expectApiError(
      report(seeded, {
        events: batch({ sourceSeq: 1, kind: "message", text: "x".repeat(MAX_EVENT_TEXT_LENGTH + 1) }),
      }),
      "VALIDATION_FAILED",
    );
    // 截断会让「它到底说了什么」永远查不到；拒收让上报方自己决定说什么。
    expect((error.details as { field?: string }).field).toBe("events[0].text");
  });

  it("refuses an empty batch", async () => {
    const seeded = await seed();
    await expectApiError(report(seeded, { events: [] }), "VALIDATION_FAILED");
  });

  it("refuses a batch above the cap", async () => {
    const seeded = await seed();
    const events = Array.from({ length: MAX_EVENTS_PER_BATCH + 1 }, (_unused, index) => ({
      sourceSeq: index + 1,
      kind: "message" as const,
      text: `第 ${index + 1} 条`,
    }));
    await expectApiError(report(seeded, { events }), "VALIDATION_FAILED");
  });

  it("refuses a sequence of zero", async () => {
    const seeded = await seed();
    await expectApiError(
      report(seeded, { events: batch({ sourceSeq: 0, kind: "message", text: "零" }) }),
      "VALIDATION_FAILED",
    );
  });

  it("refuses a fractional sequence", async () => {
    const seeded = await seed();
    await expectApiError(
      report(seeded, { events: batch({ sourceSeq: 1.5, kind: "message", text: "半" }) }),
      "VALIDATION_FAILED",
    );
  });
});

describe("RP-R03 reading the stream back", () => {
  it("pages forward without repeating an event", async () => {
    const seeded = await seed();
    await report(seeded, {
      events: batch(
        { sourceSeq: 1, kind: "message", text: "一" },
        { sourceSeq: 2, kind: "message", text: "二" },
        { sourceSeq: 3, kind: "message", text: "三" },
      ),
    });

    const page1 = await readRunEvents(deps(seeded.pool), bob, seeded.runId, { limit: 2 });
    expect(page1.events.map((event) => event.sourceSeq)).toEqual(["1", "2"]);
    expect(page1.hasMore).toBe(true);

    const page2 = await readRunEvents(deps(seeded.pool), bob, seeded.runId, {
      limit: 2,
      after: page1.nextAfter,
    });
    expect(page2.events.map((event) => event.sourceSeq)).toEqual(["3"]);
    expect(page2.hasMore).toBe(false);
  });

  it("keeps the cursor steady when a page comes back empty", async () => {
    const seeded = await seed();
    const page = await readRunEvents(deps(seeded.pool), bob, seeded.runId, { after: "42" });
    expect(page.events).toHaveLength(0);
    // 空页不能把游标退回去，否则调用方会原地打转。
    expect(page.nextAfter).toBe("42");
    expect(page.hasMore).toBe(false);
  });

  it("refuses a reader who is not on the project", async () => {
    const seeded = await seed();
    await report(seeded);
    const outsider: Principal = { kind: "human", id: "eve@example.test" };
    await expectApiError(
      readRunEvents(deps(seeded.pool), outsider, seeded.runId),
      "NOT_FOUND",
    );
  });

  it("refuses a limit outside the allowed range", async () => {
    const seeded = await seed();
    await expectApiError(
      readRunEvents(deps(seeded.pool), bob, seeded.runId, { limit: MAX_EVENT_PAGE_SIZE + 1 }),
      "VALIDATION_FAILED",
    );
  });

  it("reports whether a run ever produced activity", async () => {
    const seeded = await seed();
    expect(await hasActivity(seeded.pool, seeded.runId)).toBe(false);
    expect(await latestSourceSeq(seeded.pool, seeded.runId)).toBeNull();
    await report(seeded, { events: batch({ sourceSeq: 4, kind: "message", text: "四" }) });
    expect(await hasActivity(seeded.pool, seeded.runId)).toBe(true);
    expect(await latestSourceSeq(seeded.pool, seeded.runId)).toBe("4");
  });
});

describe("RP-R03 database guards", () => {
  it("refuses a duplicate source sequence at the storage layer", async () => {
    const seeded = await seed();
    await report(seeded);
    await expect(
      seeded.pool.query(
        `INSERT INTO run_events
           (id, project_id, run_id, work_order_id, attempt, instance_id, source_seq,
            kind, text, observed_at, worker_id, batch_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now(),$10,$11)`,
        [
          "99999999-9999-4999-8999-999999999999",
          seeded.projectId,
          seeded.runId,
          seeded.design.id,
          1,
          seeded.instanceId,
          1,
          "message",
          "重复",
          seeded.workerId,
          "88888888-8888-4888-8888-888888888888",
        ],
      ),
    ).rejects.toThrow(/run_events_identity/);
  });

  it("refuses a tool event without a tool name at the storage layer", async () => {
    const seeded = await seed();
    await expect(
      seeded.pool.query(
        `INSERT INTO run_events
           (id, project_id, run_id, work_order_id, attempt, instance_id, source_seq,
            kind, observed_at, worker_id, batch_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now(),$9,$10)`,
        [
          "99999999-9999-4999-8999-999999999998",
          seeded.projectId,
          seeded.runId,
          seeded.design.id,
          1,
          seeded.instanceId,
          99,
          "tool_call",
          seeded.workerId,
          "88888888-8888-4888-8888-888888888887",
        ],
      ),
    ).rejects.toThrow(/run_events_tool_needs_name/);
  });

  it("refuses an unknown activity kind at the storage layer", async () => {
    const seeded = await seed();
    await expect(
      seeded.pool.query(
        `INSERT INTO run_events
           (id, project_id, run_id, work_order_id, attempt, instance_id, source_seq,
            kind, observed_at, worker_id, batch_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now(),$9,$10)`,
        [
          "99999999-9999-4999-8999-999999999997",
          seeded.projectId,
          seeded.runId,
          seeded.design.id,
          1,
          seeded.instanceId,
          98,
          "thinking",
          seeded.workerId,
          "88888888-8888-4888-8888-888888888886",
        ],
      ),
    ).rejects.toThrow(/run_events_kind_known/);
  });

  it("refuses an over-long text at the storage layer", async () => {
    const seeded = await seed();
    await expect(
      seeded.pool.query(
        `INSERT INTO run_events
           (id, project_id, run_id, work_order_id, attempt, instance_id, source_seq,
            kind, text, observed_at, worker_id, batch_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now(),$10,$11)`,
        [
          "99999999-9999-4999-8999-999999999996",
          seeded.projectId,
          seeded.runId,
          seeded.design.id,
          1,
          seeded.instanceId,
          97,
          "message",
          "x".repeat(MAX_EVENT_TEXT_LENGTH + 1),
          seeded.workerId,
          "88888888-8888-4888-8888-888888888885",
        ],
      ),
    ).rejects.toThrow(/run_events_text_length/);
  });

  it("refuses an attempt of zero at the storage layer", async () => {
    const seeded = await seed();
    await expect(
      seeded.pool.query(
        `INSERT INTO run_events
           (id, project_id, run_id, work_order_id, attempt, instance_id, source_seq,
            kind, observed_at, worker_id, batch_id)
         VALUES ($1,$2,$3,$4,0,$5,$6,$7,now(),$8,$9)`,
        [
          "99999999-9999-4999-8999-999999999995",
          seeded.projectId,
          seeded.runId,
          seeded.design.id,
          seeded.instanceId,
          96,
          "message",
          seeded.workerId,
          "88888888-8888-4888-8888-888888888884",
        ],
      ),
    ).rejects.toThrow(/run_events_attempt_positive/);
  });

  it("drops the rows when the run is deleted", async () => {
    const seeded = await seed();
    await report(seeded);
    await seeded.pool.query("DELETE FROM runs WHERE id = $1", [seeded.runId]);
    expect(await eventRows(seeded.pool, seeded.runId)).toBe(0);
  });
});
