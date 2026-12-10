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
  LEASE_REFUSAL_REASONS,
  LEASE_SCOPES,
  LEASE_TTL_SECONDS,
  MAX_LEASE_SECONDS,
  MIN_LEASE_SECONDS,
  RUN_STATES,
  SCOPE_RUN_STATES,
  STOPPING_LEASE_CAP_SECONDS,
  heartbeat,
  isLeaseScope,
  isRunState,
  readLease,
  requireLease,
  scopeAllows,
  type LeaseDeps,
  type LeaseScope,
} from "@rotaryphone/api/dispatch/lease";
import { capabilities } from "@rotaryphone/contracts";

/**
 * 租约是「谁现在还能写这条运行」的唯一答案，而它必须能被 SQL 验。
 *
 * 四条验收都落在数据库能看见的事实上，所以这一组跑真 PostgreSQL：
 *
 *  1. 过期、错 worker、错 scope、旧 fence 的写全被拒——拒绝发生在写之前，
 *     而不是写完之后再回滚；
 *  2. 「取消中有界续租可排空」：stopping 能续，但封顶在签发时刻 + 固定窗口，
 *     不是每次心跳往后爬；
 *  3. 续租是原子的：条件与推进在同一条 UPDATE 里；
 *  4. 拿到租约不等于能开工——claimed 与 running 是可写的两个不同位置。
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
  ["060-harness-instances", "060-harness-instances.sql"],
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-Q03 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 6): Promise<{ pool: Pool }> {
  const schema = `rp_q03_${process.pid}_${schemaCounter++}`;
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
/** t=0 for every lease assertion. */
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

/** A project with one claimed run: published planning package, healthy instance, baseline. */
async function seed(): Promise<Seeded> {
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

  const orderBefore = await readOrderRow(pool, design.id);
  await selectHarness({ pool, admins: ADMINS }, alice, project.id, design.id, {
    instanceId: instance.id,
    expectedVersion: orderBefore.version,
    commandKey: "pick-1",
  });

  const order = await readOrderRow(pool, design.id);
  const dispatched = await dispatchWorkOrder({ pool }, alice, project.id, design.id, {
    expectedVersion: order.version,
    generation: order.generation,
    commandKey: "dispatch-1",
  });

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

/** Claim the seeded run at t=0 and hand back the lease proof. */
async function claim(seeded: Seeded): Promise<ClaimOutcome> {
  return claimRun(
    { pool: seeded.pool, now: () => T0, services: grants(seeded.projectId) },
    runnerA,
    { instances: ["codex-primary"], workerId: "worker-1" },
  );
}

interface Proof {
  workerId: string;
  fence: string;
  leaseUntil: string;
  owner: string;
}

async function leased(seeded: Seeded): Promise<Proof> {
  const outcome = await claim(seeded);
  const claimRow = outcome.claim;
  if (claimRow === null) throw new Error(`claim missed: ${outcome.reason ?? "unknown"}`);
  return {
    workerId: claimRow.workerId,
    fence: claimRow.fence,
    leaseUntil: claimRow.leaseUntil,
    owner: claimRow.owner,
  };
}

function deps(pool: Pool, when: Date): LeaseDeps {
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

async function leaseUntil(pool: Pool, runId: string): Promise<Date | null> {
  const rows = await pool.query<{ lease_until: Date }>(
    "SELECT lease_until FROM run_leases WHERE run_id = $1 AND state = 'active'",
    [runId],
  );
  const row = rows.rows[0];
  return row === undefined ? null : row.lease_until;
}

/* ================================================================== */

describe("RP-Q03 vocabulary", () => {
  it("keeps the lease window the runner renews inside", () => {
    // 60 秒租约、10 秒续租：runner 每隔 10 秒敲门一次，中间有 6 次机会
    // 因为网络抖动失败而仍然持有租约。
    expect(LEASE_TTL_SECONDS).toBe(60);
    expect(MIN_LEASE_SECONDS).toBeLessThan(LEASE_TTL_SECONDS);
    expect(MAX_LEASE_SECONDS).toBeGreaterThan(LEASE_TTL_SECONDS);
    // 停止窗口钉在签发时刻上，所以它必须比续租间隔大得多才有意义。
    expect(STOPPING_LEASE_CAP_SECONDS).toBeGreaterThan(LEASE_TTL_SECONDS);
  });

  it("names five write purposes and refuses anything else", () => {
    expect([...LEASE_SCOPES]).toEqual(["heartbeat", "start", "progress", "stop", "artifact"]);
    expect(isLeaseScope("start")).toBe(true);
    expect(isLeaseScope("finish")).toBe(false);
    expect(isLeaseScope(undefined)).toBe(false);
  });

  it("maps each purpose to the run states that accept it", () => {
    // 开工只能在 claimed：这是「领取之后、原生确认之前」那个唯一的位置。
    expect([...SCOPE_RUN_STATES.start]).toEqual(["claimed"]);
    expect(scopeAllows("start", "claimed")).toBe(true);
    expect(scopeAllows("start", "running")).toBe(false);
    // 进度只能在真的跑起来之后写。
    expect(scopeAllows("progress", "claimed")).toBe(false);
    expect(scopeAllows("progress", "running")).toBe(true);
    // 任务只有跑起来才会产出制品。
    expect(scopeAllows("artifact", "stopping")).toBe(false);
    // 停止与心跳在三个活着的状态里都成立。
    for (const state of ["claimed", "running", "stopping"] as const) {
      expect(scopeAllows("heartbeat", state)).toBe(true);
      expect(scopeAllows("stop", state)).toBe(true);
    }
  });

  it("knows the run states the table allows", () => {
    expect([...RUN_STATES]).toEqual([
      "queued",
      "claimed",
      "running",
      "stopping",
      "finished",
      "lost",
      "canceled",
    ]);
    expect(isRunState("lost")).toBe(true);
    expect(isRunState("done")).toBe(false);
  });

  it("names every refusal so a caller can branch on the reason", () => {
    expect([...LEASE_REFUSAL_REASONS]).toEqual([
      "no-active-lease",
      "expired",
      "fence-mismatch",
      "worker-mismatch",
      "stopping-window-exhausted",
      "run-state",
      "scope-refused",
    ]);
  });

  it("lets only a runner renew, never a person or the coordinator", async () => {
    const seeded = await seed();
    await leased(seeded);
    for (const principal of [alice, coordinator]) {
      await expectApiError(
        heartbeat(deps(seeded.pool, at(10)), principal, seeded.runId, {
          workerId: "worker-1",
          fence: "1",
        }),
        "FORBIDDEN",
      );
    }
  });
});

/* ================================================================== */

describe("RP-Q03 renewing", () => {
  it("pushes the deadline to now plus the window", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    expect(new Date(proof.leaseUntil).getTime()).toBe(at(60).getTime());

    const result = await heartbeat(deps(seeded.pool, at(10)), runnerA, seeded.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
    });

    // 最小复现样例：t=10s 续租，新截止 t=70s。
    expect(result.leaseUntil).toBe(at(70).toISOString());
    expect(result.remainingMs).toBe(60_000);
    expect(result.renewed).toBe(true);
    expect(result.capped).toBe(false);
    expect(result.state).toBe("claimed");
    expect((await leaseUntil(seeded.pool, seeded.runId))?.getTime()).toBe(at(70).getTime());
  });

  it("honours an explicit shorter window", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);

    const result = await heartbeat(deps(seeded.pool, at(5)), runnerA, seeded.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
      leaseSeconds: 30,
    });

    expect(result.leaseUntil).toBe(at(35).toISOString());
    expect(result.remainingMs).toBe(30_000);
  });

  it("refuses a window outside the allowed band", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    for (const seconds of [0, 5, 601, -1]) {
      await expectApiError(
        heartbeat(deps(seeded.pool, at(5)), runnerA, seeded.runId, {
          workerId: proof.workerId,
          fence: proof.fence,
          leaseSeconds: seconds,
        }),
        "VALIDATION_FAILED",
      );
    }
  });

  it("accepts the fence as a number as well as a string", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);

    const result = await heartbeat(deps(seeded.pool, at(10)), runnerA, seeded.runId, {
      workerId: proof.workerId,
      // JSON 里 fence 可能是数字；大整数会丢精度，但 Java/JS 客户端都会先转字符串。
      fence: Number(proof.fence),
    });

    expect(result.leaseUntil).toBe(at(70).toISOString());
  });
});

/* ================================================================== */

describe("RP-Q03 refusals happen before the write", () => {
  it("refuses to renew an expired lease", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);

    // 截止时刻是 t=60s；t=70s 的请求已经晚了。
    const error = await expectApiError(
      heartbeat(deps(seeded.pool, at(70)), runnerA, seeded.runId, {
        workerId: proof.workerId,
        fence: proof.fence,
      }),
      "RUN_LEASE_EXPIRED",
    );
    expect((error.details as { reason: string }).reason).toBe("expired");
    // 拒绝不能顺手把租约往后推：那等于让一台已经超时的机器自证还活着。
    expect((await leaseUntil(seeded.pool, seeded.runId))?.getTime()).toBe(at(60).getTime());
  });

  it("refuses an expired lease to a guard as well", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);

    // 正好在截止时刻就应当被拒：remainingMs <= 0 是拒绝，不是「刚好可以」。
    const error = await expectApiError(
      withClient(seeded.pool, (client) =>
        requireLease(client, {
          runId: seeded.runId,
          workerId: proof.workerId,
          fence: proof.fence,
          scope: "start",
          now: at(60),
        }),
      ),
      "RUN_LEASE_EXPIRED",
    );
    expect((error.details as { reason: string }).reason).toBe("expired");
  });

  it("refuses another worker's fence", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);

    const error = await expectApiError(
      heartbeat(deps(seeded.pool, at(10)), runnerA, seeded.runId, {
        workerId: "worker-2",
        fence: proof.fence,
      }),
      "RUN_LEASE_EXPIRED",
    );
    expect((error.details as { reason: string }).reason).toBe("worker-mismatch");
  });

  it("refuses a stale fence even from the right worker", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    const stale = String(Number(proof.fence) + 1);

    const error = await expectApiError(
      heartbeat(deps(seeded.pool, at(10)), runnerA, seeded.runId, {
        workerId: proof.workerId,
        fence: stale,
      }),
      "RUN_LEASE_EXPIRED",
    );
    expect((error.details as { reason: string }).reason).toBe("fence-mismatch");
  });

  it("leaves the guarded write unable to match a stale fence", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    const stale = String(Number(proof.fence) + 1);

    // 这就是每个写入点在 SQL 里该有的形状：条件里带 fence，对不上就零行。
    const updated = await seeded.pool.query(
      `UPDATE runs SET state = 'running'
        WHERE id = $1
          AND EXISTS (
            SELECT 1 FROM run_leases
             WHERE run_id = $1 AND state = 'active' AND fence = $2
          )`,
      [seeded.runId, stale],
    );
    expect(updated.rowCount).toBe(0);

    const withCurrent = await seeded.pool.query(
      `UPDATE runs SET state = 'running'
        WHERE id = $1
          AND EXISTS (
            SELECT 1 FROM run_leases
             WHERE run_id = $1 AND state = 'active' AND fence = $2
          )`,
      [seeded.runId, proof.fence],
    );
    expect(withCurrent.rowCount).toBe(1);
  });

  it("refuses a lease that was already revoked", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    await seeded.pool.query("UPDATE run_leases SET state = 'revoked', closed_at = now() WHERE run_id = $1", [
      seeded.runId,
    ]);

    const error = await expectApiError(
      heartbeat(deps(seeded.pool, at(10)), runnerA, seeded.runId, {
        workerId: proof.workerId,
        fence: proof.fence,
      }),
      "RUN_LEASE_EXPIRED",
    );
    expect((error.details as { reason: string }).reason).toBe("no-active-lease");
  });

  it("refuses an unknown run without leaking whether it exists", async () => {
    const seeded = await seed();
    await expectApiError(
      heartbeat(deps(seeded.pool, at(10)), runnerA, "00000000-0000-4000-8000-000000000000", {
        workerId: "worker-1",
        fence: "1",
      }),
      "NOT_FOUND",
    );
  });
});

/* ================================================================== */

describe("RP-Q03 scopes", () => {
  it("refuses progress while the run is only claimed", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);

    const error = await expectApiError(
      heartbeat(deps(seeded.pool, at(10)), runnerA, seeded.runId, {
        workerId: proof.workerId,
        fence: proof.fence,
        scope: "progress",
      }),
      "CONFLICT",
    );
    expect((error.details as { reason: string }).reason).toBe("scope-refused");
    expect((error.details as { state: string }).state).toBe("claimed");
  });

  it("refuses a second start once the run is running", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    await seeded.pool.query("UPDATE runs SET state = 'running' WHERE id = $1", [seeded.runId]);

    const error = await expectApiError(
      heartbeat(deps(seeded.pool, at(10)), runnerA, seeded.runId, {
        workerId: proof.workerId,
        fence: proof.fence,
        scope: "start",
      }),
      "CONFLICT",
    );
    expect((error.details as { reason: string }).reason).toBe("scope-refused");
  });

  it("accepts artifact writes only while running", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    const artifact = (scope: LeaseScope, when: Date) =>
      heartbeat(deps(seeded.pool, when), runnerA, seeded.runId, {
        workerId: proof.workerId,
        fence: proof.fence,
        scope,
      });

    await expectApiError(artifact("artifact", at(5)), "CONFLICT");
    await seeded.pool.query("UPDATE runs SET state = 'running' WHERE id = $1", [seeded.runId]);
    expect((await artifact("artifact", at(10))).state).toBe("running");
  });

  it("rejects a scope name that is not on the list", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    await expectApiError(
      heartbeat(deps(seeded.pool, at(10)), runnerA, seeded.runId, {
        workerId: proof.workerId,
        fence: proof.fence,
        scope: "finish" as LeaseScope,
      }),
      "VALIDATION_FAILED",
    );
  });
});

/* ================================================================== */

describe("RP-Q03 stopping is bounded", () => {
  it("renews inside the stopping window but never past the cap", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    await seeded.pool.query("UPDATE runs SET state = 'stopping' WHERE id = $1", [seeded.runId]);

    // 早一点的心跳还没撞到天花板：正常续。
    const early = await heartbeat(deps(seeded.pool, at(10)), runnerA, seeded.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
    });
    expect(early.leaseUntil).toBe(at(70).toISOString());
    expect(early.capped).toBe(false);

    // 停止期里 Runner 一直在敲门；模拟到 t=245 时租约仍在有效期内。
    await seeded.pool.query("UPDATE run_leases SET lease_until = $2 WHERE run_id = $1 AND state = 'active'", [
      seeded.runId,
      at(250),
    ]);

    // 想续到 t=305s，但天花板是签发时刻 + 300s = t=300s。
    const late = await heartbeat(deps(seeded.pool, at(245)), runnerA, seeded.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
    });
    expect(late.leaseUntil).toBe(at(300).toISOString());
    expect(late.capped).toBe(true);
    expect(late.renewed).toBe(true);
  });

  it("refuses to renew once the stopping window is used up", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    // 运行中被续了很久（运行期没有总上限），随后被取消切成 stopping：
    // 这一刻起天花板回到签发时刻 + 300s，而现在的租约已经越过了它。
    await seeded.pool.query("UPDATE run_leases SET lease_until = $2 WHERE run_id = $1 AND state = 'active'", [
      seeded.runId,
      at(700),
    ]);
    await seeded.pool.query("UPDATE runs SET state = 'stopping' WHERE id = $1", [seeded.runId]);

    const error = await expectApiError(
      heartbeat(deps(seeded.pool, at(400)), runnerA, seeded.runId, {
        workerId: proof.workerId,
        fence: proof.fence,
      }),
      "RUN_LEASE_EXPIRED",
    );
    expect((error.details as { reason: string }).reason).toBe("stopping-window-exhausted");
  });

  it("does not cap when the run is merely running", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    await seeded.pool.query("UPDATE runs SET state = 'running' WHERE id = $1", [seeded.runId]);
    // 运行了一路续到 t=250，然后照常再续一次。
    await seeded.pool.query("UPDATE run_leases SET lease_until = $2 WHERE run_id = $1 AND state = 'active'", [
      seeded.runId,
      at(250),
    ]);

    const result = await heartbeat(deps(seeded.pool, at(245)), runnerA, seeded.runId, {
      workerId: proof.workerId,
      fence: proof.fence,
    });
    // 正常运行的租约没有总上限：它靠的是每次心跳都真的到达，
    // 而不是某个固定的终止时刻。
    expect(result.leaseUntil).toBe(at(305).toISOString());
    expect(result.capped).toBe(false);
  });
});

/* ================================================================== */

describe("RP-Q03 the guard hands back what the caller needs", () => {
  it("returns the run, order, instance and remaining time", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);

    const guard = await withClient(seeded.pool, (client) =>
      requireLease(client, {
        runId: seeded.runId,
        workerId: proof.workerId,
        fence: proof.fence,
        scope: "start",
        now: at(10),
      }),
    );

    expect(guard.runId).toBe(seeded.runId);
    expect(guard.projectId).toBe(seeded.projectId);
    expect(guard.workOrderId).toBe(seeded.design.id);
    expect(guard.instanceId).toBe(seeded.instance.id);
    expect(guard.attempt).toBe(1);
    expect(guard.scope).toBe("start");
    expect(guard.runState).toBe("claimed");
    expect(guard.remainingMs).toBe(50_000);
  });

  it("reads the current lease without judging it", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);

    const view = await readLease(seeded.pool, seeded.runId);
    expect(view?.workerId).toBe("worker-1");
    expect(view?.fence).toBe(proof.fence);
    expect(view?.attempt).toBe(1);
  });

  it("reports no lease once none is active", async () => {
    const seeded = await seed();
    await leased(seeded);
    await seeded.pool.query("UPDATE run_leases SET state = 'expired', closed_at = now() WHERE run_id = $1", [
      seeded.runId,
    ]);
    expect(await readLease(seeded.pool, seeded.runId)).toBeNull();
  });
});

/* ================================================================== */

describe("RP-Q03 the table refuses what the code refuses", () => {
  it("keeps one active lease per run", async () => {
    const seeded = await seed();
    const proof = await leased(seeded);
    await expect(
      seeded.pool.query(
        `INSERT INTO run_leases
                (id, project_id, run_id, instance_id, attempt, worker_id, owner_hash,
                 fence, state, issued_at, lease_until)
         VALUES (gen_random_uuid(), $1, $2, $3, 2, 'worker-2', $4, $5, 'active', now(), now() + interval '60 seconds')`,
        [seeded.projectId, seeded.runId, seeded.instance.id, "e".repeat(64), String(Number(proof.fence) + 1)],
      ),
    ).rejects.toThrow(/run_leases_one_active/);
  });

  it("keeps the lease window ordered", async () => {
    const seeded = await seed();
    await leased(seeded);
    await expect(
      seeded.pool.query(
        `INSERT INTO run_leases
                (id, project_id, run_id, instance_id, attempt, worker_id, owner_hash,
                 fence, state, issued_at, lease_until, closed_at)
         VALUES (gen_random_uuid(), $1, $2, $3, 5, 'worker-9', $4, '999', 'released', now(), now() - interval '1 second', now())`,
        [seeded.projectId, seeded.runId, seeded.instance.id, "e".repeat(64)],
      ),
    ).rejects.toThrow(/run_leases_window/);
  });

  it("keeps a closed lease and a closed timestamp together", async () => {
    const seeded = await seed();
    await leased(seeded);
    await expect(
      seeded.pool.query(
        `INSERT INTO run_leases
                (id, project_id, run_id, instance_id, attempt, worker_id, owner_hash,
                 fence, state, issued_at, lease_until, closed_at)
         VALUES (gen_random_uuid(), $1, $2, $3, 6, 'worker-9', $4, '998', 'released', now(), now() + interval '60 seconds', NULL)`,
        [seeded.projectId, seeded.runId, seeded.instance.id, "e".repeat(64)],
      ),
    ).rejects.toThrow(/run_leases_closed_consistency/);
  });
});

/**
 * 在真正的事务里跑一段，好让 `FOR UPDATE` 有意义。
 *
 * `requireLease` 要的是 `PoolClient`，不是 `Pool`——它必须在调用方那个
 * 事务里执行，否则「校验通过」与「随后那条写」之间会开出一个窗口。
 */
async function withClient<T>(pool: Pool, fn: (client: import("pg").PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const value = await fn(client);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
