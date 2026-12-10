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
  APPROVAL_CAPABILITY,
  INBOX_REQUEST_STATES,
  PERMISSION_DISPOSITIONS,
  PERMISSION_OPTION_KINDS,
  PERMISSION_REJECTION_CODES,
  PERMISSION_REPORTER_KIND,
  RUN_PERMISSION_REQUESTED_EVENT,
  WIDENING_OPTION_KINDS,
  hasOpenPermission,
  listPermissionRequests,
  permissionExpired,
  readPermissionRequest,
  registerPermissionRequest,
  type PermissionOption,
  type RegisterPermissionDeps,
} from "@rotaryphone/api/dispatch/register-permission";
import {
  ANSWERER_KIND,
  ANSWERABLE_REQUEST_STATES,
  ANSWER_PERMISSION,
  ANSWER_REJECTION_CODES,
  INBOX_DELIVERY_STATES,
  MAX_ANSWER_NOTE_LENGTH,
  MAX_OPTION_ID_LENGTH,
  PERMISSION_ANSWERED_EVENT,
  answerPermissionRequest,
  answerableAt,
  awaitsDelivery,
  listPermissionAnswers,
  readPermissionAnswer,
  undeliveredAnswers,
  type AnswerPermissionDeps,
  type PermissionAnswer,
} from "@rotaryphone/api/dispatch/answer-permission";
import { capabilities } from "@rotaryphone/contracts";

/**
 * 权限请求登记。
 *
 * 三条验收都要在数据库里看得见差别，所以这一组跑真 PostgreSQL：
 *
 *  1. 重复原生请求只有一条——同 (run, session, requestId) 第二次上报读回原行；
 *  2. 错误 session 拒绝——不是这条运行登记的那个会话，连带别的会话的一律拒；
 *  3. 无批准入口时以诊断结束——实例冻结配置缺 `approval.request`，请求照样登记，
 *     但工单状态一个字没动。
 *
 * 另外两件事在这里一并钉住，因为它们是「有人看过」这个主张的落点：
 * 永久批准类选项不登记；敏感字段的请求在写库之前就被拒。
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
  ["054-run-inbox", "054-run-inbox.sql"],
  ["060-harness-instances", "060-harness-instances.sql"],
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-Q10 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 6): Promise<{ pool: Pool }> {
  const schema = `rp_q10_${process.pid}_${schemaCounter++}`;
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

/** 没有审批入口的实例：其余能力都在，只有 `approval.request` 是 false。 */
const NO_APPROVAL_CAPABILITIES = capabilities({
  "session.resume": true,
  "activity.stream": true,
  "approval.request": false,
  "run.cancel": true,
  "end.stopReason": true,
  "session.multiTurn": true,
});

const ALLOW: PermissionOption = { id: "allow-once", label: "允许一次", kind: "allow" };
const DENY: PermissionOption = { id: "deny-once", label: "拒绝", kind: "deny" };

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
 * 一条已派工、已领取、已确认原生的工单——权限请求只可能发生在这个状态之后。
 */
async function seed(options: { approval?: boolean; session?: string } = {}): Promise<Seeded> {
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
    capabilities: options.approval === false ? NO_APPROVAL_CAPABILITIES : READY_CAPABILITIES,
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

async function requestRows(pool: Pool, runId: string): Promise<number> {
  const rows = await pool.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM run_permission_requests WHERE run_id = $1",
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

function deps(pool: Pool, when: Date = T0): RegisterPermissionDeps {
  return { pool, now: () => when };
}

function input(
  seeded: Seeded,
  overrides: Partial<Parameters<typeof registerPermissionRequest>[3]> = {},
): Parameters<typeof registerPermissionRequest>[3] {
  return {
    workerId: seeded.workerId,
    fence: seeded.fence,
    sessionId: "sess-0001",
    requestId: "req-0001",
    options: [ALLOW, DENY],
    expiresAt: at(120),
    summary: "允许执行 pnpm test 吗？",
    scope: "execute",
    ...overrides,
  };
}

async function register(
  seeded: Seeded,
  overrides: Partial<Parameters<typeof registerPermissionRequest>[3]> = {},
  when: Date = at(30),
  who: Principal = runnerA,
) {
  return registerPermissionRequest(deps(seeded.pool, when), who, seeded.runId, input(seeded, overrides));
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
/* ================================================================== */

async function messageRows(pool: Pool, runId: string): Promise<number> {
  const rows = await pool.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM run_inbox_messages WHERE run_id = $1",
    [runId],
  );
  return Number(rows.rows[0]?.count ?? "0");
}

function answerDeps(pool: Pool, when: Date = at(40)): AnswerPermissionDeps {
  return { pool, now: () => when };
}

async function answer(
  seeded: Seeded,
  requestId: string,
  overrides: Partial<Parameters<typeof answerPermissionRequest>[3]> = {},
  when: Date = at(40),
  who: Principal = alice,
): Promise<PermissionAnswer> {
  const order = await readOrderRow(seeded.pool, seeded.design.id);
  return answerPermissionRequest(answerDeps(seeded.pool, when), who, seeded.runId, {
    requestId,
    decision: ALLOW.id,
    expectedVersion: order.version,
    ...overrides,
  });
}

/** 登记一条请求并把登记后的工单状态一并带回来。 */
async function parked(
  seeded: Seeded,
  overrides: Partial<Parameters<typeof registerPermissionRequest>[3]> = {},
  when: Date = at(30),
): Promise<{ requestId: string; order: OrderRowState }> {
  const registration = await register(seeded, overrides, when);
  const order = await readOrderRow(seeded.pool, seeded.design.id);
  return { requestId: registration.requestId, order };
}

describe("RP-Q10 vocabulary", () => {
  it("answers are made by people, not by machines", () => {
    expect(ANSWERER_KIND).toBe("human");
  });

  it("only a pending request can be answered", () => {
    expect([...ANSWERABLE_REQUEST_STATES]).toEqual(["pending"]);
  });

  it("needs the same right that dispatch needs", () => {
    // 放行一条命令与把工单派到机器上是同一类权力；workOrder.write 会让
    // 能改一段文字的人也能放行命令。
    expect(ANSWER_PERMISSION).toBe("workOrder.dispatch");
  });

  it("names every way an answer is refused", () => {
    expect([...ANSWER_REJECTION_CODES]).toEqual([
      "request-not-pending",
      "request-expired",
      "request-inert",
      "run-terminal",
      "run-stopping",
      "unknown-option",
      "widening-option",
      "answer-conflict",
      "work-order-moved",
    ]);
  });

  it("uses the delivery states the migration allows", () => {
    expect([...INBOX_DELIVERY_STATES]).toEqual(["queued", "delivered", "unknown", "expired"]);
  });

  it("appends a dotted project event distinct from the request", () => {
    expect(PERMISSION_ANSWERED_EVENT).toMatch(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
    expect(PERMISSION_ANSWERED_EVENT).toBe("run.permission_answered");
    expect(PERMISSION_ANSWERED_EVENT).not.toBe(RUN_PERMISSION_REQUESTED_EVENT);
  });

  it("caps the note a person may leave", () => {
    expect(MAX_ANSWER_NOTE_LENGTH).toBe(500);
    expect(MAX_OPTION_ID_LENGTH).toBe(200);
  });
});

describe("RP-Q10 only people may answer", () => {
  it("refuses the runner that asked", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded);
    await expectApiError(answer(seeded, requestId, {}, at(40), runnerA), "FORBIDDEN");
    // 被拒之后没有任何一行答复。
    expect(await messageRows(seeded.pool, seeded.runId)).toBe(0);
  });

  it("refuses the coordinator", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded);
    await expectApiError(answer(seeded, requestId, {}, at(40), coordinator), "FORBIDDEN");
  });

  it("hides the run from somebody outside the project", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded);
    const outsider: Principal = { kind: "human", id: "eve@example.test" };
    await expectApiError(answer(seeded, requestId, {}, at(40), outsider), "NOT_FOUND");
  });

  it("refuses an author: writing documents is not dispatching machines", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded);
    // bob 在这个项目里是 author，能写文档但不能派工。
    await expectApiError(answer(seeded, requestId, {}, at(40), bob), "FORBIDDEN");
    expect(await messageRows(seeded.pool, seeded.runId)).toBe(0);
  });

  it("refuses a viewer", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded);
    await expectApiError(answer(seeded, requestId, {}, at(40), dave), "FORBIDDEN");
  });
});

describe("RP-Q10 saving an answer", () => {
  it("writes one queued answer and marks the request answered", async () => {
    const seeded = await seed();
    const { requestId, order } = await parked(seeded);

    const saved = await answer(seeded, requestId);

    expect(saved.replayed).toBe(false);
    expect(saved.requestId).toBe(requestId);
    expect(saved.optionId).toBe(ALLOW.id);
    expect(saved.decision).toBe("allow");
    expect(saved.deliveryState).toBe("queued");
    expect(saved.answeredBy).toBe(alice.id);
    expect(saved.deliveredAt).toBeNull();
    expect(saved.requestState).toBe("answered");
    expect(await messageRows(seeded.pool, seeded.runId)).toBe(1);

    const requests = await seeded.pool.query<{ state: string }>(
      "SELECT state FROM run_permission_requests WHERE id = $1",
      [requestId],
    );
    expect(requests.rows[0]!.state).toBe("answered");
    // 工单被读回来时仍是等人——答复不改它。
    expect(saved.workOrderState).toBe("waiting_input");
    expect(saved.workOrderVersion).toBe(order.version);
  });

  it("leaves the work order waiting for a delivery receipt", async () => {
    const seeded = await seed();
    const { requestId, order } = await parked(seeded);

    await answer(seeded, requestId);

    const after = await readOrderRow(seeded.pool, seeded.design.id);
    // 这是整张单子最要紧的一条：人答了，但 runner 可能正好断线。
    // 现在就把工单推回 running，界面会显示「在跑」而 Agent 还在等。
    expect(after.state).toBe("waiting_input");
    expect(after.version).toBe(order.version);
  });

  it("leaves the run alone too", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded);
    await answer(seeded, requestId);
    expect(await runState(seeded.pool, seeded.runId)).toBe("running");
  });

  it("resolves the decision by option id", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded, {
      options: [
        { id: "deny-first", label: "先拒绝", kind: "deny" },
        { id: "allow-second", label: "后允许", kind: "allow" },
      ],
    });

    const saved = await answer(seeded, requestId, { decision: "deny-first" });
    expect(saved.optionId).toBe("deny-first");
    expect(saved.decision).toBe("deny");
  });

  it("resolves a decision given as a kind when that kind is unique", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded);
    const saved = await answer(seeded, requestId, { decision: "deny" });
    expect(saved.optionId).toBe(DENY.id);
    expect(saved.decision).toBe("deny");
  });

  it("refuses a kind that names two buttons", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded, {
      options: [
        { id: "allow-a", label: "允许 A", kind: "allow" },
        { id: "allow-b", label: "允许 B", kind: "allow" },
      ],
    });

    // 两个「允许」并存时，「允许」是有歧义的；歧义不能变成一次授权。
    const error = await expectApiError(answer(seeded, requestId, { decision: "allow" }), "VALIDATION_FAILED");
    expect((error.details as { candidates?: string[] }).candidates).toEqual(["allow-a", "allow-b"]);
    expect(await messageRows(seeded.pool, seeded.runId)).toBe(0);
  });

  it("refuses an option the native never published", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded);

    const error = await expectApiError(
      answer(seeded, requestId, { decision: "allow-forever" }),
      "CONFLICT",
    );
    expect((error.details as { reason?: string }).reason).toBe("unknown-option");
    expect(await messageRows(seeded.pool, seeded.runId)).toBe(0);
  });

  it("refuses a permanent approval even if it somehow got stored", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded);
    // 把这个选项直接塞进库里：RP-Q09 会挡在前面，但「不该发生」不等于
    // 「不会发生」——答复侧再挡一次。
    await seeded.pool.query(
      "UPDATE run_permission_requests SET options = $2::jsonb WHERE id = $1",
      [requestId, JSON.stringify([{ id: "p", label: "本会话内都允许", kind: "acceptForSession" }])],
    );

    const error = await expectApiError(answer(seeded, requestId, { decision: "acceptForSession" }), "CONFLICT");
    expect((error.details as { reason?: string }).reason).toBe("widening-option");
  });

  it("appends a project event carrying the decision", async () => {
    const seeded = await seed();
    const { requestId, order } = await parked(seeded);
    await answer(seeded, requestId, { note: "只放这一次" });

    const rows = await seeded.pool.query<{ summary: Record<string, unknown> }>(
      "SELECT summary FROM project_events WHERE project_id = $1 AND type = $2",
      [seeded.projectId, PERMISSION_ANSWERED_EVENT],
    );
    expect(rows.rowCount).toBe(1);
    const summary = rows.rows[0]!.summary;
    expect(summary.decision).toBe("allow");
    expect(summary.optionId).toBe(ALLOW.id);
    expect(summary.deliveryState).toBe("queued");
    expect(summary.answeredBy).toBe(alice.id);
    expect(summary.note).toBe("只放这一次");
    // 事件里记的工单版本就是答复后那个版本：答复没有推它。
    expect(summary.workOrderVersion).toBe(order.version);
  });
});

describe("RP-Q10 the answer waits for a delivery receipt", () => {
  it("reports the run as having something to deliver", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded);
    await answer(seeded, requestId);

    expect(await awaitsDelivery(seeded.pool, seeded.runId)).toBe(true);
    expect(await undeliveredAnswers(seeded.pool, seeded.runId)).toBe(1);
  });

  it("reports nothing to deliver before anybody answers", async () => {
    const seeded = await seed();
    await parked(seeded);
    expect(await awaitsDelivery(seeded.pool, seeded.runId)).toBe(false);
    expect(await undeliveredAnswers(seeded.pool, seeded.runId)).toBe(0);
  });

  it("stops waiting once the answer was delivered", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded);
    await answer(seeded, requestId);
    await seeded.pool.query(
      "UPDATE run_inbox_messages SET delivery_state = 'delivered', delivered_at = $2 WHERE request_id = $1",
      [requestId, at(50)],
    );
    expect(await awaitsDelivery(seeded.pool, seeded.runId)).toBe(false);
    expect(await undeliveredAnswers(seeded.pool, seeded.runId)).toBe(0);
  });

  it("keeps an unknown delivery on the books", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded);
    await answer(seeded, requestId);
    await seeded.pool.query(
      "UPDATE run_inbox_messages SET delivery_state = 'unknown' WHERE request_id = $1",
      [requestId],
    );
    // 送达未知要留下来对账，不能当成已经送到。
    expect(await awaitsDelivery(seeded.pool, seeded.runId)).toBe(false);
    expect(await undeliveredAnswers(seeded.pool, seeded.runId)).toBe(1);
  });
});

describe("RP-Q10 expired requests take no answer", () => {
  it("refuses an answer after the native deadline", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded, { expiresAt: at(60) }, at(30));

    const error = await expectApiError(answer(seeded, requestId, {}, at(90)), "CONFLICT");
    expect((error.details as { reason?: string }).reason).toBe("request-expired");
    expect(await messageRows(seeded.pool, seeded.runId)).toBe(0);
  });

  it("refuses an answer exactly at the deadline", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded, { expiresAt: at(60) }, at(30));
    await expectApiError(answer(seeded, requestId, {}, at(60)), "CONFLICT");
  });

  it("accepts an answer one second before the deadline", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded, { expiresAt: at(60) }, at(30));
    const saved = await answer(seeded, requestId, {}, at(59));
    expect(saved.deliveryState).toBe("queued");
  });

  it("answers the pure question the same way", () => {
    const request = { state: "pending", expiresAt: at(100).toISOString() };
    expect(answerableAt(request, "running", at(50))).toBe(true);
    expect(answerableAt(request, "running", at(100))).toBe(false);
    expect(answerableAt(request, "finished", at(50))).toBe(false);
    expect(answerableAt(request, "stopping", at(50))).toBe(false);
    expect(answerableAt({ ...request, state: "expired" }, "running", at(50))).toBe(false);
  });
});

describe("RP-Q10 the request must still be open", () => {
  it("refuses a diagnostic request, which was never waiting", async () => {
    const seeded = await seed({ approval: false });
    const { requestId } = await parked(seeded);

    const error = await expectApiError(answer(seeded, requestId), "CONFLICT");
    expect((error.details as { reason?: string }).reason).toBe("request-inert");
  });

  it("refuses a request that already expired on arrival", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded, { expiresAt: at(20) }, at(35));

    const error = await expectApiError(answer(seeded, requestId), "CONFLICT");
    expect((error.details as { reason?: string }).reason).toBe("request-inert");
  });
});

describe("RP-Q10 the work order must still be waiting", () => {
  it("refuses a stale expectedVersion", async () => {
    const seeded = await seed();
    const { requestId, order } = await parked(seeded);

    const error = await expectApiError(
      answer(seeded, requestId, { expectedVersion: order.version - 1 }),
      "STALE_VERSION",
    );
    expect((error.details as { reason?: string }).reason).toBe("work-order-moved");
    expect(await messageRows(seeded.pool, seeded.runId)).toBe(0);
  });

  it("refuses when somebody already moved the order on", async () => {
    const seeded = await seed();
    const { requestId, order } = await parked(seeded);
    // 模拟另一路（比如停止）把工单推走。
    await seeded.pool.query(
      "UPDATE work_orders SET state = 'canceling', version = version + 1 WHERE id = $1",
      [seeded.design.id],
    );

    const error = await expectApiError(
      answer(seeded, requestId, { expectedVersion: order.version + 1 }),
      "CONFLICT",
    );
    expect((error.details as { reason?: string }).reason).toBe("work-order-moved");
  });
});

describe("RP-Q10 the run must still be alive", () => {
  it("refuses once the run is finished", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded);
    await seeded.pool.query("UPDATE runs SET state = 'finished' WHERE id = $1", [seeded.runId]);

    const error = await expectApiError(answer(seeded, requestId), "CONFLICT");
    expect((error.details as { reason?: string }).reason).toBe("run-terminal");
    expect(await messageRows(seeded.pool, seeded.runId)).toBe(0);
  });

  it("refuses while the run is stopping: stopping wins", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded);
    await seeded.pool.query("UPDATE runs SET state = 'stopping' WHERE id = $1", [seeded.runId]);

    const error = await expectApiError(answer(seeded, requestId), "CONFLICT");
    expect((error.details as { reason?: string }).reason).toBe("run-stopping");
  });
});

describe("RP-Q10 a repeat answer is not a second grant", () => {
  it("reads the same answer back for the same person and option", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded);
    const first = await answer(seeded, requestId);

    const again = await answer(seeded, requestId, {}, at(45));

    expect(again.replayed).toBe(true);
    expect(again.messageId).toBe(first.messageId);
    expect(again.answeredAt).toBe(first.answeredAt);
    expect(await messageRows(seeded.pool, seeded.runId)).toBe(1);
  });

  it("refuses a different option from the same person", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded);
    await answer(seeded, requestId);

    // 改主意得重新提问——一次请求只有一个授权边界。
    const error = await expectApiError(answer(seeded, requestId, { decision: DENY.id }, at(45)), "CONFLICT");
    expect((error.details as { reason?: string }).reason).toBe("answer-conflict");
    expect(await messageRows(seeded.pool, seeded.runId)).toBe(1);
  });

  it("refuses a second person answering the same request", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded);
    await answer(seeded, requestId);

    // dave 是 viewer，先给他一条可以答复的权力，证明拦住他的是「先到先得」
    // 而不是角色。
    await seeded.pool.query(
      "UPDATE project_members SET role = 'admin' WHERE project_id = $1 AND member_id = $2",
      [seeded.projectId, dave.id],
    );
    const error = await expectApiError(answer(seeded, requestId, {}, at(45), dave), "CONFLICT");
    expect((error.details as { reason?: string }).reason).toBe("answer-conflict");
  });

  it("adds a second answer for a second request", async () => {
    const seeded = await seed();
    const first = await parked(seeded, { requestId: "req-0001" });
    await answer(seeded, first.requestId);

    const second = await register(seeded, { requestId: "req-0002" }, at(50));
    const saved = await answer(seeded, second.requestId, {}, at(60));

    expect(saved.replayed).toBe(false);
    expect(await messageRows(seeded.pool, seeded.runId)).toBe(2);
  });
});

describe("RP-Q10 input validation", () => {
  it("needs a decision", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded);
    await expectApiError(answer(seeded, requestId, { decision: "  " }), "VALIDATION_FAILED");
  });

  it("needs a uuid request id", async () => {
    const seeded = await seed();
    await parked(seeded);
    await expectApiError(answer(seeded, "req-0001"), "VALIDATION_FAILED");
  });

  it("needs a positive expected version", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded);
    await expectApiError(answer(seeded, requestId, { expectedVersion: 0 }), "VALIDATION_FAILED");
  });

  it("caps the note", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded);
    await expectApiError(
      answer(seeded, requestId, { note: "字".repeat(MAX_ANSWER_NOTE_LENGTH + 1) }),
      "VALIDATION_FAILED",
    );
  });

  it("refuses an unknown request id", async () => {
    const seeded = await seed();
    await parked(seeded);
    await expectApiError(
      answer(seeded, "99999999-9999-4999-8999-999999999999"),
      "NOT_FOUND",
    );
  });
});

describe("RP-Q10 read paths", () => {
  it("returns null before anybody answers", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded);
    const read = await readPermissionAnswer(
      { pool: seeded.pool },
      alice,
      seeded.runId,
      requestId,
    );
    expect(read).toBeNull();
  });

  it("reads the saved answer back", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded);
    const saved = await answer(seeded, requestId, { note: "可以" });

    const read = await readPermissionAnswer({ pool: seeded.pool }, alice, seeded.runId, requestId);
    expect(read).not.toBeNull();
    expect(read!.messageId).toBe(saved.messageId);
    expect(read!.decision).toBe("allow");
    expect(read!.deliveryState).toBe("queued");
    expect(read!.answeredBy).toBe(alice.id);
    expect(read!.workOrderId).toBe(seeded.design.id);
    expect(read!.nativeRequestId).toBe("req-0001");
  });

  it("lists answers newest first", async () => {
    const seeded = await seed();
    const first = await parked(seeded, { requestId: "req-0001" });
    await answer(seeded, first.requestId, {}, at(40));
    const second = await register(seeded, { requestId: "req-0002" }, at(45));
    await answer(seeded, second.requestId, {}, at(50));

    const listed = await listPermissionAnswers({ pool: seeded.pool }, alice, seeded.runId);
    expect(listed).toHaveLength(2);
    expect(listed.map((entry) => entry.nativeRequestId)).toEqual(["req-0002", "req-0001"]);
  });

  it("filters by delivery state", async () => {
    const seeded = await seed();
    const first = await parked(seeded, { requestId: "req-0001" });
    await answer(seeded, first.requestId, {}, at(40));
    const second = await register(seeded, { requestId: "req-0002" }, at(45));
    await answer(seeded, second.requestId, {}, at(50));
    await seeded.pool.query(
      "UPDATE run_inbox_messages SET delivery_state = 'delivered', delivered_at = $2 WHERE request_id = $1",
      [first.requestId, at(55)],
    );

    const queued = await listPermissionAnswers({ pool: seeded.pool }, alice, seeded.runId, {
      deliveryState: "queued",
    });
    expect(queued).toHaveLength(1);
    expect(queued[0]!.nativeRequestId).toBe("req-0002");
  });

  it("refuses an unknown delivery filter and a bad limit", async () => {
    const seeded = await seed();
    await expectApiError(
      listPermissionAnswers({ pool: seeded.pool }, alice, seeded.runId, {
        deliveryState: "lost" as never,
      }),
      "VALIDATION_FAILED",
    );
    await expectApiError(
      listPermissionAnswers({ pool: seeded.pool }, alice, seeded.runId, { limit: 0 }),
      "VALIDATION_FAILED",
    );
  });

  it("hides the run from somebody outside the project", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded);
    const outsider: Principal = { kind: "human", id: "eve@example.test" };
    await expectApiError(
      readPermissionAnswer({ pool: seeded.pool }, outsider, seeded.runId, requestId),
      "NOT_FOUND",
    );
  });
});

describe("RP-Q10 database guards", () => {
  it("refuses an unknown decision", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded);
    await expect(
      seeded.pool.query(
        `INSERT INTO run_inbox_messages
           (id, project_id, run_id, request_id, attempt, option_id, decision, delivery_state, answered_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          seeded.projectId,
          seeded.runId,
          requestId,
          1,
          ALLOW.id,
          "maybe",
          "queued",
          alice.id,
        ],
      ),
    ).rejects.toThrow(/run_inbox_messages_decision_known/);
  });

  it("refuses a queued answer that claims to be delivered", async () => {
    const seeded = await seed();
    const { requestId } = await parked(seeded);
    await expect(
      seeded.pool.query(
        `INSERT INTO run_inbox_messages
           (id, project_id, run_id, request_id, attempt, option_id, decision,
            delivery_state, answered_by, delivered_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())`,
        [
          "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          seeded.projectId,
          seeded.runId,
          requestId,
          1,
          ALLOW.id,
          "allow",
          "queued",
          alice.id,
        ],
      ),
    ).rejects.toThrow(/run_inbox_messages_delivered_consistency/);
  });
});
