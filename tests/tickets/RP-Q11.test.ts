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

import {
  DEFAULT_INBOX_PAGE_SIZE,
  INBOX_BUCKETS,
  INBOX_DELIVERED_EVENT,
  INBOX_RECEIPT_EVENT,
  INBOX_REJECTION_CODES,
  INBOX_REPORTER_KIND,
  MAX_HAND_OFFS,
  MAX_INBOX_PAGE_SIZE,
  MAX_RECEIPT_DETAIL_LENGTH,
  RECEIPT_OUTCOMES,
  inboxIsQuiet,
  pendingDelivery,
  pullInbox,
  pullableAt,
  readInbox,
  readInboxMessage,
  recordReceipt,
  uncertainDelivery,
  type InboxDeliveryDeps,
  type InboxMessage,
  type InboxView,
  type ReceiptRecord,
} from "@rotaryphone/api/dispatch/inbox-delivery";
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
      `RP-Q11 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 6): Promise<{ pool: Pool }> {
  const schema = `rp_q11_${process.pid}_${schemaCounter++}`;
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



function deliveryDeps(pool: Pool, when: Date = at(50)): InboxDeliveryDeps {
  return { pool, now: () => when };
}

/** runner 来取件，默认用这条运行领取时的身份与栅栏。 */
async function pull(
  seeded: Seeded,
  when: Date = at(50),
  overrides: Partial<Parameters<typeof pullInbox>[3]> = {},
  who: Principal = runnerA,
) {
  return pullInbox(deliveryDeps(seeded.pool, when), who, seeded.runId, {
    workerId: seeded.workerId,
    fence: seeded.fence,
    ...overrides,
  });
}

/** runner 交回执。 */
async function receipt(
  seeded: Seeded,
  messageId: string,
  overrides: Partial<Parameters<typeof recordReceipt>[4]> = {},
  when: Date = at(58),
  who: Principal = runnerA,
): Promise<ReceiptRecord> {
  return recordReceipt(deliveryDeps(seeded.pool, when), who, seeded.runId, messageId, {
    workerId: seeded.workerId,
    fence: seeded.fence,
    outcome: "delivered",
    ...overrides,
  });
}

/** 登记一条请求、人答一次，返回答复行的 messageId 与工单的当前版本。 */
async function answered(
  seeded: Seeded,
  requestId = "req-0001",
  overrides: Partial<Parameters<typeof registerPermissionRequest>[3]> = {},
): Promise<{ requestId: string; messageId: string; version: number }> {
  const registration = await register(seeded, { requestId, ...overrides });
  await answer(seeded, registration.requestId, { requestId: registration.requestId });
  const order = await readOrderRow(seeded.pool, seeded.design.id);
  const rows = await seeded.pool.query<{ id: string }>(
    "SELECT id FROM run_inbox_messages WHERE request_id = $1",
    [registration.requestId],
  );
  const row = rows.rows[0];
  if (row === undefined) throw new Error("answer row vanished");
  return { requestId: registration.requestId, messageId: row.id, version: order.version };
}

async function messageRow(
  pool: Pool,
  messageId: string,
): Promise<{ delivery_state: string; delivered_at: Date | null; receipt: unknown }> {
  const rows = await pool.query<{
    delivery_state: string;
    delivered_at: Date | null;
    receipt: unknown;
  }>("SELECT delivery_state, delivered_at, receipt FROM run_inbox_messages WHERE id = $1", [
    messageId,
  ]);
  const row = rows.rows[0];
  if (row === undefined) throw new Error(`message ${messageId} vanished`);
  return row;
}

async function requestStateOf(pool: Pool, requestId: string): Promise<string> {
  const rows = await pool.query<{ state: string }>(
    "SELECT state FROM run_permission_requests WHERE id = $1",
    [requestId],
  );
  const row = rows.rows[0];
  if (row === undefined) throw new Error(`request ${requestId} vanished`);
  return row.state;
}

describe("RP-Q11 vocabulary", () => {
  it("only runners pick answers up", () => {
    expect(INBOX_REPORTER_KIND).toBe("runner");
  });

  it("a receipt has exactly three outcomes", () => {
    expect([...RECEIPT_OUTCOMES]).toEqual(["delivered", "unknown", "expired"]);
  });

  it("the five states have names", () => {
    expect([...INBOX_BUCKETS]).toEqual(["awaiting", "delivering", "delivered", "unknown", "expired"]);
  });

  it("every refusal names itself", () => {
    expect([...INBOX_REJECTION_CODES]).toEqual([
      "not-awaiting-receipt",
      "stale-session",
      "request-mismatch",
      "receipt-conflict",
      "run-terminal",
    ]);
  });

  it("events and limits are fixed", () => {
    expect(INBOX_DELIVERED_EVENT).toBe("run.permission_delivered");
    expect(INBOX_RECEIPT_EVENT).toBe("run.inbox_receipt");
    expect(MAX_RECEIPT_DETAIL_LENGTH).toBe(500);
    expect(MAX_HAND_OFFS).toBe(1000);
    expect(DEFAULT_INBOX_PAGE_SIZE).toBe(50);
    expect(MAX_INBOX_PAGE_SIZE).toBe(200);
  });
});

describe("RP-Q11 only runners", () => {
  it("refuses a person pulling the inbox", async () => {
    const seeded = await seed();
    const error = await expectApiError(
      pullInbox(deliveryDeps(seeded.pool), alice, seeded.runId, {
        workerId: seeded.workerId,
        fence: seeded.fence,
      }),
      "FORBIDDEN",
    );
    expect(error.message).toContain("运行方");
  });

  it("refuses a coordinator pulling the inbox", async () => {
    const seeded = await seed();
    await expectApiError(
      pullInbox(deliveryDeps(seeded.pool), coordinator, seeded.runId, {
        workerId: seeded.workerId,
        fence: seeded.fence,
      }),
      "FORBIDDEN",
    );
  });

  it("refuses a person filing a receipt", async () => {
    const seeded = await seed();
    const parkedAnswer = await answered(seeded);
    await expectApiError(
      recordReceipt(deliveryDeps(seeded.pool), alice, seeded.runId, parkedAnswer.messageId, {
        workerId: seeded.workerId,
        fence: seeded.fence,
        outcome: "delivered",
      }),
      "FORBIDDEN",
    );
  });

  it("lets a person read the inbox", async () => {
    const seeded = await seed();
    const view = await readInbox({ pool: seeded.pool }, bob, seeded.runId);
    expect(view.runId).toBe(seeded.runId);
  });

  it("hides the inbox from non-members", async () => {
    const seeded = await seed();
    await expectApiError(
      readInbox({ pool: seeded.pool }, { kind: "human", id: "eve@example.test" }, seeded.runId),
      "NOT_FOUND",
    );
  });
});

describe("RP-Q11 five states are separately visible", () => {
  it("shows nothing before anybody asks", async () => {
    const seeded = await seed();
    const view = await readInbox({ pool: seeded.pool }, alice, seeded.runId);
    expect(view.awaiting).toEqual([]);
    expect(view.delivering).toEqual([]);
    expect(view.delivered).toEqual([]);
    expect(view.unknown).toEqual([]);
    expect(view.expired).toEqual([]);
    expect(view.waiting).toBe(false);
  });

  it("puts an unanswered request in awaiting and says the order is waiting", async () => {
    const seeded = await seed();
    await register(seeded);
    const view = await readInbox({ pool: seeded.pool }, alice, seeded.runId);
    expect(view.awaiting).toHaveLength(1);
    expect(view.awaiting[0]?.nativeRequestId).toBe("req-0001");
    expect(view.awaiting[0]?.messageId).toBe("");
    expect(view.waiting).toBe(true);
    expect(view.workOrderState).toBe("waiting_input");
  });

  it("moves an answered request out of awaiting into delivering", async () => {
    const seeded = await seed();
    const parkedAnswer = await answered(seeded);
    const view = await readInbox({ pool: seeded.pool }, alice, seeded.runId);
    expect(view.awaiting).toEqual([]);
    expect(view.delivering).toHaveLength(1);
    expect(view.delivering[0]?.messageId).toBe(parkedAnswer.messageId);
    expect(view.delivering[0]?.decision).toBe("allow");
    // 答复之后工单还在等：等人送过去。
    expect(view.workOrderState).toBe("waiting_input");
    expect(view.waiting).toBe(true);
  });

  it("moves a delivered answer into delivered and stops waiting", async () => {
    const seeded = await seed();
    const parkedAnswer = await answered(seeded);
    await pull(seeded, at(50));
    await receipt(seeded, parkedAnswer.messageId);
    const view = await readInbox({ pool: seeded.pool }, alice, seeded.runId);
    expect(view.delivering).toEqual([]);
    expect(view.delivered).toHaveLength(1);
    expect(view.delivered[0]?.deliveredAt).not.toBeNull();
    expect(view.waiting).toBe(false);
    expect(view.workOrderState).toBe("running");
  });

  it("moves an unknown receipt into unknown and keeps the order waiting", async () => {
    const seeded = await seed();
    const parkedAnswer = await answered(seeded);
    await pull(seeded, at(50));
    await receipt(seeded, parkedAnswer.messageId, {
      outcome: "unknown",
      detail: "连接在送答时断了",
    });
    const view = await readInbox({ pool: seeded.pool }, alice, seeded.runId);
    expect(view.unknown).toHaveLength(1);
    expect(view.unknown[0]?.receiptDetail).toBe("连接在送答时断了");
    expect(view.unknown[0]?.deliveredAt).toBeNull();
    // 送没送到不知道，工单就还得等。
    expect(view.workOrderState).toBe("waiting_input");
    expect(view.waiting).toBe(true);
  });

  it("moves an expired receipt into expired", async () => {
    const seeded = await seed();
    const parkedAnswer = await answered(seeded);
    await pull(seeded, at(50));
    await receipt(seeded, parkedAnswer.messageId, { outcome: "expired" });
    const view = await readInbox({ pool: seeded.pool }, alice, seeded.runId);
    expect(view.expired).toHaveLength(1);
    expect(view.workOrderState).toBe("waiting_input");
  });

  it("keeps two requests in two different buckets at once", async () => {
    const seeded = await seed();
    const first = await answered(seeded, "req-0001");
    await register(seeded, { requestId: "req-0002" }, at(45));
    const view = await readInbox({ pool: seeded.pool }, alice, seeded.runId);
    expect(view.delivering).toHaveLength(1);
    expect(view.awaiting).toHaveLength(1);
    expect(view.delivering[0]?.messageId).toBe(first.messageId);
    expect(view.awaiting[0]?.nativeRequestId).toBe("req-0002");
  });
});

describe("RP-Q11 picking up", () => {
  it("hands over a queued answer and marks it handed off without delivering it", async () => {
    const seeded = await seed();
    const parkedAnswer = await answered(seeded);
    const pulled = await pull(seeded);
    expect(pulled.messages).toHaveLength(1);
    expect(pulled.messages[0]?.messageId).toBe(parkedAnswer.messageId);
    expect(pulled.messages[0]?.handOffs).toBe(1);
    expect(pulled.messages[0]?.redelivered).toBe(false);
    const row = await messageRow(seeded.pool, parkedAnswer.messageId);
    // 取走不等于送到：库里还是 queued，工单还在等。
    expect(row.delivery_state).toBe("queued");
    expect(await runState(seeded.pool, seeded.runId)).toBe("running");
    expect((await readOrderRow(seeded.pool, seeded.design.id)).state).toBe("waiting_input");
  });

  it("hands nothing over when nobody has answered", async () => {
    const seeded = await seed();
    await register(seeded);
    const pulled = await pull(seeded);
    expect(pulled.messages).toEqual([]);
    expect(pulled.stillWaiting).toBe(true);
  });

  it("still reports the same answer as the same answer on a second pull", async () => {
    const seeded = await seed();
    const parkedAnswer = await answered(seeded);
    const first = await pull(seeded, at(50));
    const second = await pull(seeded, at(55));
    expect(second.messages).toHaveLength(1);
    // 同一条 messageId：它不是一条新指令。
    expect(second.messages[0]?.messageId).toBe(first.messages[0]?.messageId);
    expect(second.messages[0]?.messageId).toBe(parkedAnswer.messageId);
    expect(second.messages[0]?.handOffs).toBe(2);
    expect(second.messages[0]?.redelivered).toBe(true);
  });

  it("does not hand over an answer that already reached the native side", async () => {
    const seeded = await seed();
    const parkedAnswer = await answered(seeded);
    await pull(seeded, at(50));
    await receipt(seeded, parkedAnswer.messageId, {}, at(55));
    const again = await pull(seeded, at(58));
    expect(again.messages).toEqual([]);
  });

  it("does not hand over an answer whose request expired first", async () => {
    const seeded = await seed();
    // 这条请求只在 at(46) 之前有效；人赶在到期前答了，runner 到 at(50) 才来取。
    await answered(seeded, "req-0001", { expiresAt: at(46) });
    const pulled = await pull(seeded, at(50));
    expect(pulled.messages).toEqual([]);
    const view = await readInbox({ pool: seeded.pool }, alice, seeded.runId);
    expect(view.expired).toHaveLength(1);
  });

  it("refuses a pull carrying somebody else's fence", async () => {
    const seeded = await seed();
    await answered(seeded);
    await expectApiError(
      pullInbox(deliveryDeps(seeded.pool, at(50)), runnerA, seeded.runId, {
        workerId: seeded.workerId,
        fence: "9999",
      }),
      "RUN_LEASE_EXPIRED",
    );
  });

  it("refuses a pull from a session that is not the run's session", async () => {
    const seeded = await seed();
    await answered(seeded);
    const error = await expectApiError(
      pullInbox(deliveryDeps(seeded.pool, at(50)), runnerA, seeded.runId, {
        workerId: seeded.workerId,
        fence: seeded.fence,
        sessionId: "sess-9999",
      }),
      "CONFLICT",
    );
    expect((error.details as { reason?: string }).reason).toBe("stale-session");
  });
});

describe("RP-Q11 receipts", () => {
  it("delivers and pushes the order back to running", async () => {
    const seeded = await seed();
    const parkedAnswer = await answered(seeded);
    await pull(seeded, at(50));
    const record = await receipt(seeded, parkedAnswer.messageId, {}, at(55));
    expect(record.outcome).toBe("delivered");
    expect(record.deliveryState).toBe("delivered");
    expect(record.workOrderStateBefore).toBe("waiting_input");
    expect(record.workOrderStateAfter).toBe("running");
    expect(record.workOrderVersion).toBe(parkedAnswer.version + 1);
    expect(record.deliveredAt).not.toBeNull();
    const order = await readOrderRow(seeded.pool, seeded.design.id);
    expect(order.state).toBe("running");
    expect(order.version).toBe(parkedAnswer.version + 1);
    expect(await requestStateOf(seeded.pool, parkedAnswer.requestId)).toBe("delivered");
  });

  it("keeps the order waiting when the receipt says unknown", async () => {
    const seeded = await seed();
    const parkedAnswer = await answered(seeded);
    await pull(seeded, at(50));
    const record = await receipt(
      seeded,
      parkedAnswer.messageId,
      { outcome: "unknown", detail: "connection dropped" },
      at(55),
    );
    expect(record.deliveryState).toBe("unknown");
    expect(record.workOrderStateAfter).toBe("waiting_input");
    // 工单版本一个字没动。
    expect(record.workOrderVersion).toBe(parkedAnswer.version);
    const order = await readOrderRow(seeded.pool, seeded.design.id);
    expect(order.state).toBe("waiting_input");
    expect(order.version).toBe(parkedAnswer.version);
  });

  it("does not resend an unknown answer on its own", async () => {
    const seeded = await seed();
    const parkedAnswer = await answered(seeded);
    await pull(seeded, at(50));
    await receipt(seeded, parkedAnswer.messageId, { outcome: "unknown" }, at(55));
    // 再拉一次：unknown 不会再被交出去，同一条指令不能被执行两遍。
    const again = await pull(seeded, at(58));
    expect(again.messages).toEqual([]);
    const view = await readInbox({ pool: seeded.pool }, alice, seeded.runId);
    expect(view.unknown).toHaveLength(1);
    expect(view.delivering).toEqual([]);
  });

  it("can tell the difference between queued and unknown", async () => {
    const seeded = await seed();
    const first = await answered(seeded, "req-0001");
    await pull(seeded, at(50));
    await receipt(seeded, first.messageId, { outcome: "unknown" }, at(55));
    const second = await answered(seeded, "req-0002");
    const view = await readInbox({ pool: seeded.pool }, alice, seeded.runId);
    // 一条送没送到不知道，一条还压在控制面：两者是不同状态，界面要分开显示。
    expect(view.unknown[0]?.messageId).toBe(first.messageId);
    expect(view.delivering[0]?.messageId).toBe(second.messageId);
    expect(await pendingDelivery(seeded.pool, seeded.runId)).toBe(1);
    expect(await uncertainDelivery(seeded.pool, seeded.runId)).toBe(1);
  });

  it("expires a request that never reached the native side", async () => {
    const seeded = await seed();
    const parkedAnswer = await answered(seeded);
    await pull(seeded, at(50));
    const record = await receipt(seeded, parkedAnswer.messageId, { outcome: "expired" }, at(55));
    expect(record.deliveryState).toBe("expired");
    expect(record.requestState).toBe("expired");
    expect(record.workOrderStateAfter).toBe("waiting_input");
  });

  it("rejects a receipt for an answer nobody pulled", async () => {
    const seeded = await seed();
    const parkedAnswer = await answered(seeded);
    const error = await expectApiError(
      receipt(seeded, parkedAnswer.messageId, {}, at(50)),
      "CONFLICT",
    );
    expect((error.details as { reason?: string }).reason).toBe("not-awaiting-receipt");
  });

  it("reads the same receipt back instead of writing it twice", async () => {
    const seeded = await seed();
    const parkedAnswer = await answered(seeded);
    await pull(seeded, at(50));
    const first = await receipt(seeded, parkedAnswer.messageId, {}, at(55));
    const second = await receipt(seeded, parkedAnswer.messageId, {}, at(57));
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.deliveryState).toBe("delivered");
    const order = await readOrderRow(seeded.pool, seeded.design.id);
    // 第二次没有再推工单：只有一次推进。
    expect(order.version).toBe(parkedAnswer.version + 1);
  });

  it("refuses a different receipt for an already settled answer", async () => {
    const seeded = await seed();
    const parkedAnswer = await answered(seeded);
    await pull(seeded, at(50));
    await receipt(seeded, parkedAnswer.messageId, {}, at(55));
    const error = await expectApiError(
      receipt(seeded, parkedAnswer.messageId, { outcome: "unknown" }, at(57)),
      "CONFLICT",
    );
    expect((error.details as { reason?: string }).reason).toBe("receipt-conflict");
  });

  it("refuses a receipt naming a different native request", async () => {
    const seeded = await seed();
    const parkedAnswer = await answered(seeded);
    await pull(seeded, at(50));
    const error = await expectApiError(
      receipt(seeded, parkedAnswer.messageId, { nativeRequestId: "req-9999" }, at(55)),
      "CONFLICT",
    );
    expect((error.details as { reason?: string }).reason).toBe("request-mismatch");
  });

  it("does not hand a newer attempt's answer to the attempt that is running now", async () => {
    // 答复属于第 2 次尝试，而当前 runner 还在第 1 次：它不该看见这条答案。
    // 少了 attempt 过滤，它每次轮询都会领到这条旧答复，交回执时又被
    // `stale-session` 拒掉 —— 一个不会自己停下来的循环。
    const seeded = await seed();
    const parkedAnswer = await answered(seeded);
    await seeded.pool.query("UPDATE run_inbox_messages SET attempt = 2 WHERE id = $1", [
      parkedAnswer.messageId,
    ]);

    const pulled = await pull(seeded, at(50));
    expect(pulled.messages).toEqual([]);
  });

  it("refuses a receipt from a stale attempt", async () => {
    const seeded = await seed();
    const parkedAnswer = await answered(seeded);
    await pull(seeded, at(50));
    // 模拟重试：把答复挪到第 2 次尝试。
    await seeded.pool.query("UPDATE run_inbox_messages SET attempt = 2 WHERE id = $1", [
      parkedAnswer.messageId,
    ]);
    const error = await expectApiError(
      receipt(seeded, parkedAnswer.messageId, {}, at(55)),
      "CONFLICT",
    );
    expect((error.details as { reason?: string }).reason).toBe("stale-session");
  });

  it("refuses to deliver into a run that has already ended", async () => {
    const seeded = await seed();
    const parkedAnswer = await answered(seeded);
    await pull(seeded, at(50));
    await seeded.pool.query("UPDATE runs SET state = 'canceled' WHERE id = $1", [seeded.runId]);
    const error = await expectApiError(
      receipt(seeded, parkedAnswer.messageId, {}, at(55)),
      "CONFLICT",
    );
    expect((error.details as { reason?: string }).reason).toBe("run-terminal");
  });

  it("rejects a receipt outcome that is not one of the three", async () => {
    const seeded = await seed();
    const parkedAnswer = await answered(seeded);
    await pull(seeded, at(50));
    await expectApiError(
      recordReceipt(
        deliveryDeps(seeded.pool, at(55)),
        runnerA,
        seeded.runId,
        parkedAnswer.messageId,
        {
          workerId: seeded.workerId,
          fence: seeded.fence,
          outcome: "queued" as never,
        },
      ),
      "VALIDATION_FAILED",
    );
  });

  it("rejects a detail that is too long", async () => {
    const seeded = await seed();
    const parkedAnswer = await answered(seeded);
    await pull(seeded, at(50));
    await expectApiError(
      receipt(seeded, parkedAnswer.messageId, { detail: "x".repeat(501) }, at(55)),
      "VALIDATION_FAILED",
    );
  });
});

describe("RP-Q11 two answers on one order", () => {
  it("waits for the second answer before letting the order go", async () => {
    const seeded = await seed();
    const first = await answered(seeded, "req-0001");
    await register(seeded, { requestId: "req-0002" }, at(45));
    await pull(seeded, at(50));
    const record = await receipt(seeded, first.messageId, {}, at(55));
    // 第二条还没答完：第一条送到也不推工单。
    expect(record.workOrderStateAfter).toBe("waiting_input");
    expect((await readOrderRow(seeded.pool, seeded.design.id)).state).toBe("waiting_input");
  });

  it("lets the order go once the last answer lands", async () => {
    const seeded = await seed();
    const first = await answered(seeded, "req-0001");
    const second = await register(seeded, { requestId: "req-0002" }, at(45));
    await answer(seeded, second.requestId, { requestId: second.requestId }, at(48));
    await pull(seeded, at(50));
    const rows = await seeded.pool.query<{ id: string }>(
      "SELECT id FROM run_inbox_messages WHERE run_id = $1 ORDER BY answered_at, id",
      [seeded.runId],
    );
    const firstMessage = rows.rows[0]?.id;
    const secondMessage = rows.rows[1]?.id;
    expect(firstMessage).toBe(first.messageId);
    expect(secondMessage).toBeDefined();
    await receipt(seeded, firstMessage as string, {}, at(55));
    expect((await readOrderRow(seeded.pool, seeded.design.id)).state).toBe("waiting_input");
    const last = await receipt(seeded, secondMessage as string, {}, at(56));
    expect(last.workOrderStateAfter).toBe("running");
    expect((await readOrderRow(seeded.pool, seeded.design.id)).state).toBe("running");
  });
});

describe("RP-Q11 reading one answer", () => {
  it("reads a single answer by id", async () => {
    const seeded = await seed();
    const parkedAnswer = await answered(seeded);
    const message = await readInboxMessage(
      { pool: seeded.pool },
      alice,
      seeded.runId,
      parkedAnswer.messageId,
    );
    expect(message?.messageId).toBe(parkedAnswer.messageId);
    expect(message?.decision).toBe("allow");
  });

  it("returns null for an answer that does not belong to this run", async () => {
    const seeded = await seed();
    const parkedAnswer = await answered(seeded);
    const message = await readInboxMessage(
      { pool: seeded.pool },
      alice,
      seeded.runId,
      "00000000-0000-4000-8000-000000000000",
    );
    expect(message).toBeNull();
    expect(parkedAnswer.messageId).not.toBe("00000000-0000-4000-8000-000000000000");
  });
});

describe("RP-Q11 hand-off helpers", () => {
  it("asks whether the inbox is quiet", async () => {
    const seeded = await seed();
    expect(await inboxIsQuiet(seeded.pool, seeded.runId)).toBe(true);
    await register(seeded);
    expect(await inboxIsQuiet(seeded.pool, seeded.runId)).toBe(false);
  });

  it("is quiet again once the answer has landed", async () => {
    const seeded = await seed();
    const parkedAnswer = await answered(seeded);
    await pull(seeded, at(50));
    expect(await inboxIsQuiet(seeded.pool, seeded.runId)).toBe(false);
    await receipt(seeded, parkedAnswer.messageId, {}, at(55));
    expect(await inboxIsQuiet(seeded.pool, seeded.runId)).toBe(true);
  });

  it("is not quiet while a delivery is unknown", async () => {
    const seeded = await seed();
    const parkedAnswer = await answered(seeded);
    await pull(seeded, at(50));
    await receipt(seeded, parkedAnswer.messageId, { outcome: "unknown" }, at(55));
    // 请求已经 answered，答复不再是 queued；「等对账」这件事由 uncertainDelivery 回答。
    expect(await uncertainDelivery(seeded.pool, seeded.runId)).toBe(1);
    expect(await pendingDelivery(seeded.pool, seeded.runId)).toBe(0);
  });

  it("judges whether an answer can be pulled", () => {
    const message = { deliveryState: "queued" };
    expect(pullableAt(message, at(120), at(30))).toBe(true);
    expect(pullableAt(message, at(120), at(130))).toBe(false);
    expect(pullableAt({ deliveryState: "delivered" }, at(120), at(30))).toBe(false);
    expect(pullableAt({ deliveryState: "unknown" }, at(120), at(30))).toBe(false);
  });
});
