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
      `RP-Q09 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 6): Promise<{ pool: Pool }> {
  const schema = `rp_q09_${process.pid}_${schemaCounter++}`;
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

describe("RP-Q09 vocabulary", () => {
  it("only lets a runner register a permission request", () => {
    expect(PERMISSION_REPORTER_KIND).toBe("runner");
  });

  it("copies the six request states from the migration", () => {
    expect([...INBOX_REQUEST_STATES]).toEqual([
      "pending",
      "answered",
      "delivered",
      "unknown",
      "expired",
      "diagnostic",
    ]);
  });

  it("separates the disposition that drives the order from the three that do not", () => {
    expect([...PERMISSION_DISPOSITIONS]).toEqual(["waiting", "expired", "diagnostic", "suppressed"]);
  });

  it("only accepts the three one-shot decisions", () => {
    expect([...PERMISSION_OPTION_KINDS]).toEqual(["allow", "deny", "deny_and_interrupt"]);
  });

  it("names the permanent approvals it refuses", () => {
    expect([...WIDENING_OPTION_KINDS]).toEqual([
      "acceptForSession",
      "acceptWithExecpolicyAmendment",
      "applyNetworkPolicyAmendment",
    ]);
  });

  it("names the one capability that proves a native can ask mid-turn", () => {
    expect(APPROVAL_CAPABILITY).toBe("approval.request");
  });

  it("has a dotted project-event type", () => {
    expect(RUN_PERMISSION_REQUESTED_EVENT).toMatch(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
  });

  it("lists the rejection codes it can attach to a conflict", () => {
    expect([...PERMISSION_REJECTION_CODES]).toEqual([
      "run-terminal",
      "session-conflict",
      "request-conflict",
      "work-order-not-running",
    ]);
  });
});

describe("RP-Q09 only runners may register", () => {
  it("rejects a human even with full project rights", async () => {
    const seeded = await seed();
    await expectApiError(
      registerPermissionRequest(deps(seeded.pool), alice, seeded.runId, input(seeded)),
      "FORBIDDEN",
    );
    expect(await requestRows(seeded.pool, seeded.runId)).toBe(0);
  });

  it("rejects the coordinator principal", async () => {
    const seeded = await seed();
    await expectApiError(
      registerPermissionRequest(deps(seeded.pool), coordinator, seeded.runId, input(seeded)),
      "FORBIDDEN",
    );
  });
});

describe("RP-Q09 registering a request", () => {
  it("writes one row and parks the work order in waiting_input", async () => {
    const seeded = await seed();
    const before = await readOrderRow(seeded.pool, seeded.design.id);
    expect(before.state).toBe("running");

    const registration = await register(seeded);

    expect(registration.replayed).toBe(false);
    expect(registration.state).toBe("pending");
    expect(registration.disposition).toBe("waiting");
    expect(registration.attempt).toBe(1);
    expect(registration.instanceId).toBe(seeded.instanceId);
    expect(registration.nativeSessionId).toBe("sess-0001");
    expect(registration.nativeRequestId).toBe("req-0001");
    expect(registration.scope).toBe("execute");
    expect(registration.workOrderStateBefore).toBe("running");
    expect(registration.workOrderStateAfter).toBe("waiting_input");

    const after = await readOrderRow(seeded.pool, seeded.design.id);
    expect(after.state).toBe("waiting_input");
    // 状态推进也是版本推进：别人带着旧版本回来写就该被挡。
    expect(after.version).toBe(before.version + 1);
    expect(after.generation).toBe(before.generation);
    expect(await requestRows(seeded.pool, seeded.runId)).toBe(1);
  });

  it("keeps the options exactly as the native published them", async () => {
    const seeded = await seed();
    const registration = await register(seeded, {
      options: [
        { id: "y", label: "Yes, once", kind: "allow" },
        { id: "n", label: "No", kind: "deny" },
        { id: "s", label: "Stop everything", kind: "deny_and_interrupt" },
      ],
    });

    expect(registration.options).toEqual([
      { id: "y", label: "Yes, once", kind: "allow" },
      { id: "n", label: "No", kind: "deny" },
      { id: "s", label: "Stop everything", kind: "deny_and_interrupt" },
    ]);
  });

  it("records the deadline the native declared, not one of its own", async () => {
    const seeded = await seed();
    const registration = await register(seeded, { expiresAt: at(600) });
    expect(registration.expiresAt).toBe(at(600).toISOString());
  });

  it("appends a project event so the timeline shows the pause", async () => {
    const seeded = await seed();
    await register(seeded);

    const rows = await seeded.pool.query<{ summary: Record<string, unknown> }>(
      "SELECT summary FROM project_events WHERE project_id = $1 AND type = $2",
      [seeded.projectId, RUN_PERMISSION_REQUESTED_EVENT],
    );
    expect(rows.rowCount).toBe(1);
    const summary = rows.rows[0]!.summary;
    expect(summary.disposition).toBe("waiting");
    expect(summary.state).toBe("pending");
    expect(summary.workOrderState).toBe("waiting_input");
    expect(summary.optionCount).toBe(2);
  });

  it("does not touch the run state", async () => {
    const seeded = await seed();
    await register(seeded);
    // 工单停下来等人，但进程还在跑——run 不动。
    expect(await runState(seeded.pool, seeded.runId)).toBe("running");
  });
});

describe("RP-Q09 a repeat native request is one row", () => {
  it("returns the original row and does not insert twice", async () => {
    const seeded = await seed();
    const first = await register(seeded);
    const second = await register(seeded, {}, at(45));

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.requestId).toBe(first.requestId);
    expect(second.state).toBe("pending");
    expect(await requestRows(seeded.pool, seeded.runId)).toBe(1);
  });

  it("does not push the work order version a second time", async () => {
    const seeded = await seed();
    await register(seeded);
    const parked = await readOrderRow(seeded.pool, seeded.design.id);

    await register(seeded, {}, at(45));

    const after = await readOrderRow(seeded.pool, seeded.design.id);
    expect(after.version).toBe(parked.version);
    expect(after.state).toBe("waiting_input");
  });

  it("keeps a second, different request as its own row", async () => {
    const seeded = await seed();
    await register(seeded, { requestId: "req-0001" });
    await register(seeded, { requestId: "req-0002" }, at(40));

    expect(await requestRows(seeded.pool, seeded.runId)).toBe(2);
    // 两张单子挂在同一张工单上，工单仍然只切一次。
    const order = await readOrderRow(seeded.pool, seeded.design.id);
    expect(order.state).toBe("waiting_input");
  });

  it("survives a same-request replay that changes the options", async () => {
    const seeded = await seed();
    const first = await register(seeded);
    const replay = await register(
      seeded,
      {
        // 原生重发时选项集理论上应该一模一样；即使不一样，第一行仍是我们
        // 认的那一次——同一个 requestId 只有一次授权边界。
        options: [{ id: "z", label: "Z", kind: "allow" }],
      },
      at(50),
    );

    expect(replay.replayed).toBe(true);
    expect(replay.requestId).toBe(first.requestId);
    expect(replay.options).toEqual([ALLOW, DENY]);
  });
});

describe("RP-Q09 a session that is not the run's is refused", () => {
  it("rejects a request claiming another session", async () => {
    const seeded = await seed({ session: "sess-0001" });
    const error = await expectApiError(
      register(seeded, { sessionId: "sess-impostor" }),
      "CONFLICT",
    );
    expect((error.details as { reason?: string }).reason).toBe("session-conflict");
    expect(await requestRows(seeded.pool, seeded.runId)).toBe(0);
    // 被拒之后工单不该被动过。
    const order = await readOrderRow(seeded.pool, seeded.design.id);
    expect(order.state).toBe("running");
  });

  it("rejects when no native session was ever registered", async () => {
    const seeded = await seed();
    // 把已登记的会话抹掉，模拟「请求比原生态确认先到」。
    await seeded.pool.query("DELETE FROM run_sessions WHERE run_id = $1", [seeded.runId]);

    const error = await expectApiError(register(seeded), "CONFLICT");
    expect((error.details as { reason?: string }).reason).toBe("session-conflict");
  });

  it("accepts the session the run actually registered", async () => {
    const seeded = await seed({ session: "sess-abc" });
    const registration = await register(seeded, { sessionId: "sess-abc" });
    expect(registration.nativeSessionId).toBe("sess-abc");
    expect(registration.replayed).toBe(false);
  });
});

describe("RP-Q09 no approval entry ends as a diagnostic", () => {
  it("records the request without moving the work order", async () => {
    const seeded = await seed({ approval: false });
    const before = await readOrderRow(seeded.pool, seeded.design.id);

    const registration = await register(seeded);

    expect(registration.disposition).toBe("diagnostic");
    expect(registration.state).toBe("diagnostic");
    expect(registration.dispositionReason).toContain(APPROVAL_CAPABILITY);
    expect(registration.workOrderStateBefore).toBe("running");
    expect(registration.workOrderStateAfter).toBe("running");

    const after = await readOrderRow(seeded.pool, seeded.design.id);
    expect(after.state).toBe("running");
    expect(after.version).toBe(before.version);
    // 诊断仍然要留一行：运维要看得见「有人试过，但这条路没通」。
    expect(await requestRows(seeded.pool, seeded.runId)).toBe(1);
  });

  it("is not treated as an open permission by the reconciler", async () => {
    const seeded = await seed({ approval: false });
    await register(seeded);
    // 诊断不是「在等人」，对账不能因为这一行就放过这条 run。
    expect(await hasOpenPermission(seeded.pool, seeded.runId)).toBe(false);
  });

  it("still records a waiting request when the capability is there", async () => {
    const seeded = await seed({ approval: true });
    const registration = await register(seeded);
    expect(registration.disposition).toBe("waiting");
    expect(await hasOpenPermission(seeded.pool, seeded.runId)).toBe(true);
  });
});

describe("RP-Q09 permanent approvals are refused", () => {
  it("rejects acceptForSession outright", async () => {
    const seeded = await seed();
    const error = await expectApiError(
      register(seeded, {
        options: [
          { id: "a", label: "允许", kind: "allow" },
          { id: "p", label: "本会话内都允许", kind: "acceptForSession" as never },
        ],
      }),
      "VALIDATION_FAILED",
    );
    expect((error.details as { rejected?: string }).rejected).toBe("acceptForSession");
    expect(await requestRows(seeded.pool, seeded.runId)).toBe(0);
  });

  it("rejects an execpolicy amendment", async () => {
    const seeded = await seed();
    await expectApiError(
      register(seeded, {
        options: [{ id: "e", label: "永久允许", kind: "acceptWithExecpolicyAmendment" as never }],
      }),
      "VALIDATION_FAILED",
    );
  });

  it("rejects an unknown kind rather than guessing", async () => {
    const seeded = await seed();
    await expectApiError(
      register(seeded, {
        options: [{ id: "x", label: "也许", kind: "maybe" as never }],
      }),
      "VALIDATION_FAILED",
    );
  });
});

describe("RP-Q09 input validation", () => {
  it("needs at least one option", async () => {
    const seeded = await seed();
    await expectApiError(register(seeded, { options: [] }), "VALIDATION_FAILED");
  });

  it("refuses two options with the same id", async () => {
    const seeded = await seed();
    await expectApiError(
      register(seeded, {
        options: [
          { id: "same", label: "A", kind: "allow" },
          { id: "same", label: "B", kind: "deny" },
        ],
      }),
      "VALIDATION_FAILED",
    );
  });

  it("needs a non-blank summary", async () => {
    const seeded = await seed();
    await expectApiError(register(seeded, { summary: "   " }), "VALIDATION_FAILED");
  });

  it("refuses an unknown scope", async () => {
    const seeded = await seed();
    await expectApiError(register(seeded, { scope: "admin" as never }), "VALIDATION_FAILED");
  });

  it("refuses an unparsable deadline", async () => {
    const seeded = await seed();
    await expectApiError(register(seeded, { expiresAt: "not-a-date" }), "VALIDATION_FAILED");
  });

  it("refuses a request with a stale fence", async () => {
    const seeded = await seed();
    await expectApiError(register(seeded, { fence: "999999" }), "RUN_LEASE_EXPIRED");
  });

  it("refuses a request from another worker", async () => {
    const seeded = await seed();
    await expectApiError(register(seeded, { workerId: "worker-2" }), "RUN_LEASE_EXPIRED");
  });

  it("refuses a run in a terminal state", async () => {
    const seeded = await seed();
    await seeded.pool.query("UPDATE runs SET state = 'finished' WHERE id = $1", [seeded.runId]);
    const error = await expectApiError(register(seeded), "CONFLICT");
    expect((error.details as { reason?: string }).reason).toBe("run-terminal");
  });
});

describe("RP-Q09 redaction", () => {
  it("refuses a body carrying a forbidden wire field", async () => {
    const seeded = await seed();
    const error = await expectApiError(
      register(seeded, {
        summary: "允许执行吗？",
        ...({ reasoning: "我先想想……" } as Record<string, unknown>),
      } as Partial<Parameters<typeof registerPermissionRequest>[3]>),
      "VALIDATION_FAILED",
    );
    const forbidden = (error.details as { forbidden?: string[] }).forbidden ?? [];
    expect(forbidden.some((path) => path.includes("reasoning"))).toBe(true);
    expect(await requestRows(seeded.pool, seeded.runId)).toBe(0);
  });

  it("refuses an authorization blob", async () => {
    const seeded = await seed();
    await expectApiError(
      register(seeded, {
        ...({ authorization: "Bearer sk-live-xxx" } as Record<string, unknown>),
      } as Partial<Parameters<typeof registerPermissionRequest>[3]>),
      "VALIDATION_FAILED",
    );
  });
});

describe("RP-Q09 stop intent wins over a permission request", () => {
  it("records the request as suppressed and leaves the order alone", async () => {
    const seeded = await seed();
    await seeded.pool.query("UPDATE runs SET state = 'stopping' WHERE id = $1", [seeded.runId]);
    const before = await readOrderRow(seeded.pool, seeded.design.id);

    const registration = await register(seeded);

    expect(registration.disposition).toBe("suppressed");
    expect(registration.state).toBe("diagnostic");
    expect(registration.dispositionReason).toContain("停止");
    const after = await readOrderRow(seeded.pool, seeded.design.id);
    expect(after.state).toBe(before.state);
    expect(after.version).toBe(before.version);
  });
});

describe("RP-Q09 an already expired request", () => {
  it("lands as expired instead of pending", async () => {
    const seeded = await seed();
    const before = await readOrderRow(seeded.pool, seeded.design.id);
    // 原生送达时截止时刻已经过去：没有可裁决的内容。
    const registration = await register(seeded, { expiresAt: at(20) }, at(35));

    expect(registration.disposition).toBe("expired");
    expect(registration.state).toBe("expired");
    const after = await readOrderRow(seeded.pool, seeded.design.id);
    expect(after.state).toBe(before.state);
    expect(after.version).toBe(before.version);
    // 过期也不是「在等人」。
    expect(await hasOpenPermission(seeded.pool, seeded.runId)).toBe(false);
  });

  it("reports a pending request as not yet expired", async () => {
    const seeded = await seed();
    const registration = await register(seeded, { expiresAt: at(600) }, at(30));
    expect(permissionExpired(registration, at(100))).toBe(false);
    expect(permissionExpired(registration, at(700))).toBe(true);
  });

  it("never calls a settled request expired", async () => {
    const seeded = await seed({ approval: false });
    const registration = await register(seeded);
    expect(registration.state).toBe("diagnostic");
    expect(permissionExpired(registration, at(10_000))).toBe(false);
  });
});

describe("RP-Q09 read paths", () => {
  it("reads a request back by id", async () => {
    const seeded = await seed();
    const created = await register(seeded);
    const read = await readPermissionRequest(deps(seeded.pool), alice, seeded.runId, created.requestId);
    expect(read.requestId).toBe(created.requestId);
    expect(read.state).toBe("pending");
    expect(read.options).toHaveLength(2);
  });

  it("hides a run from a non-member", async () => {
    const seeded = await seed();
    const created = await register(seeded);
    const outsider: Principal = { kind: "human", id: "eve@example.test" };
    await expectApiError(
      readPermissionRequest(deps(seeded.pool), outsider, seeded.runId, created.requestId),
      "NOT_FOUND",
    );
  });

  it("lists the project's requests newest first", async () => {
    const seeded = await seed();
    await register(seeded, { requestId: "req-0001" });
    await register(seeded, { requestId: "req-0002" }, at(40));

    const listed = await listPermissionRequests(deps(seeded.pool), alice, seeded.projectId);
    expect(listed).toHaveLength(2);
    expect(listed.map((entry) => entry.nativeRequestId)).toEqual(["req-0002", "req-0001"]);
  });

  it("filters by state", async () => {
    const seeded = await seed();
    await register(seeded, { requestId: "req-0001" });
    await register(seeded, { requestId: "req-0002", expiresAt: at(20) }, at(35));

    const pending = await listPermissionRequests(deps(seeded.pool), alice, seeded.projectId, {
      state: "pending",
    });
    expect(pending).toHaveLength(1);
    expect(pending[0]!.nativeRequestId).toBe("req-0001");

    const expired = await listPermissionRequests(deps(seeded.pool), alice, seeded.projectId, {
      state: "expired",
    });
    expect(expired).toHaveLength(1);
    expect(expired[0]!.nativeRequestId).toBe("req-0002");
  });

  it("refuses an unknown state filter", async () => {
    const seeded = await seed();
    await expectApiError(
      listPermissionRequests(deps(seeded.pool), alice, seeded.projectId, {
        state: "nonsense" as never,
      }),
      "VALIDATION_FAILED",
    );
  });

  it("refuses an out-of-range limit", async () => {
    const seeded = await seed();
    await expectApiError(
      listPermissionRequests(deps(seeded.pool), alice, seeded.projectId, { limit: 0 }),
      "VALIDATION_FAILED",
    );
  });
});

describe("RP-Q09 database guards", () => {
  it("refuses a second row for the same native request", async () => {
    const seeded = await seed();
    await register(seeded);
    const row = await seeded.pool.query<{ id: string }>(
      "SELECT id FROM run_permission_requests WHERE run_id = $1",
      [seeded.runId],
    );
    const existing = row.rows[0]!;

    await expect(
      seeded.pool.query(
        `INSERT INTO run_permission_requests
           (id, project_id, run_id, work_order_id, attempt, instance_id, worker_id, fence,
            native_session_id, native_request_id, scope, summary, options, state, expires_at, recorded_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16)`,
        [
          "11111111-1111-4111-8111-111111111111",
          seeded.projectId,
          seeded.runId,
          seeded.design.id,
          1,
          seeded.instanceId,
          seeded.workerId,
          Number(seeded.fence),
          "sess-0001",
          "req-0001",
          "execute",
          "重复",
          JSON.stringify([ALLOW]),
          "pending",
          at(120),
          seeded.workerId,
        ],
      ),
    ).rejects.toThrow();
  });

  it("refuses an unknown state", async () => {
    const seeded = await seed();
    const row = await seeded.pool.query<{ id: string }>(
      "SELECT id FROM harness_instances LIMIT 1",
    );
    expect(row.rowCount).toBe(1);
    await expect(
      seeded.pool.query(
        `INSERT INTO run_permission_requests
           (id, project_id, run_id, work_order_id, attempt, instance_id, worker_id, fence,
            native_session_id, native_request_id, scope, summary, options, state, expires_at, recorded_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16)`,
        [
          "22222222-2222-4222-8222-222222222222",
          seeded.projectId,
          seeded.runId,
          seeded.design.id,
          1,
          seeded.instanceId,
          seeded.workerId,
          Number(seeded.fence),
          "sess-0001",
          "req-other",
          "execute",
          "状态非法",
          JSON.stringify([ALLOW]),
          "bogus",
          at(120),
          seeded.workerId,
        ],
      ),
    ).rejects.toThrow(/run_permission_requests_state_known/);
  });

  it("refuses an option list that is not an array", async () => {
    const seeded = await seed();
    await expect(
      seeded.pool.query(
        `INSERT INTO run_permission_requests
           (id, project_id, run_id, work_order_id, attempt, instance_id, worker_id, fence,
            native_session_id, native_request_id, scope, summary, options, state, expires_at, recorded_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16)`,
        [
          "33333333-3333-4333-8333-333333333333",
          seeded.projectId,
          seeded.runId,
          seeded.design.id,
          1,
          seeded.instanceId,
          seeded.workerId,
          Number(seeded.fence),
          "sess-0001",
          "req-options",
          "execute",
          "选项格式",
          JSON.stringify({ id: "x" }),
          "pending",
          at(120),
          seeded.workerId,
        ],
      ),
    ).rejects.toThrow(/run_permission_requests_options_is_array/);
  });

  it("refuses a scope outside the contract's five", async () => {
    const seeded = await seed();
    await expect(
      seeded.pool.query(
        `INSERT INTO run_permission_requests
           (id, project_id, run_id, work_order_id, attempt, instance_id, worker_id, fence,
            native_session_id, native_request_id, scope, summary, options, state, expires_at, recorded_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16)`,
        [
          "44444444-4444-4444-8444-444444444444",
          seeded.projectId,
          seeded.runId,
          seeded.design.id,
          1,
          seeded.instanceId,
          seeded.workerId,
          Number(seeded.fence),
          "sess-0001",
          "req-scope",
          "admin",
          "作用域非法",
          JSON.stringify([ALLOW]),
          "pending",
          at(120),
          seeded.workerId,
        ],
      ),
    ).rejects.toThrow(/run_permission_requests_scope_known/);
  });

  it("carries the answer table's own one-per-request guard", async () => {
    const seeded = await seed();
    const registration = await register(seeded);
    const answered = await seeded.pool.query<{ id: string }>(
      `INSERT INTO run_inbox_messages
         (id, project_id, run_id, request_id, attempt, option_id, decision, delivery_state, answered_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [
        "55555555-5555-4555-8555-555555555555",
        seeded.projectId,
        seeded.runId,
        registration.requestId,
        1,
        ALLOW.id,
        "allow",
        "queued",
        alice.id,
      ],
    );
    expect(answered.rowCount).toBe(1);

    await expect(
      seeded.pool.query(
        `INSERT INTO run_inbox_messages
           (id, project_id, run_id, request_id, attempt, option_id, decision, delivery_state, answered_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          "66666666-6666-4666-8666-666666666666",
          seeded.projectId,
          seeded.runId,
          registration.requestId,
          1,
          DENY.id,
          "deny",
          "queued",
          bob.id,
        ],
      ),
    ).rejects.toThrow(/run_inbox_messages_one_per_request/);
  });

  it("refuses a delivered answer without a delivery timestamp", async () => {
    const seeded = await seed();
    const registration = await register(seeded);
    await expect(
      seeded.pool.query(
        `INSERT INTO run_inbox_messages
           (id, project_id, run_id, request_id, attempt, option_id, decision, delivery_state, answered_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          "77777777-7777-4777-8777-777777777777",
          seeded.projectId,
          seeded.runId,
          registration.requestId,
          1,
          ALLOW.id,
          "allow",
          "delivered",
          alice.id,
        ],
      ),
    ).rejects.toThrow(/run_inbox_messages_delivered_consistency/);
  });

  it("keeps the event type dotted in the log", async () => {
    const seeded = await seed();
    await register(seeded);
    const rows = await seeded.pool.query<{ type: string }>(
      "SELECT type FROM project_events WHERE project_id = $1",
      [seeded.projectId],
    );
    for (const row of rows.rows) expect(row.type).toMatch(/\./);
  });
});
