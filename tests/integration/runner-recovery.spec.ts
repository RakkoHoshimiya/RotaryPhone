/**
 * 调度故障与迟报演练 —— 真数据库、真 API、真容器。
 *
 * 这一份不是「把每个函数各测一遍」，而是把四条必须在同一时间轴上才能看见的
 * 关系钉住：
 *
 *   1. 全过程只保留一个可运行执行。领取两次不会起第二个容器，也不会多出一条
 *      活动租约（`OciSupervisor.createOrInspect` 按 label 三元组认领既有容器 +
 *      `run_leases_one_active`）。
 *   2. 未知投递不重复。回写拿不到回执时只留 intent，重放同一份证据不新增结论。
 *   3. 旧作业退出证明前不能开新尝试。held 期间座位不还，第二张工单领不到。
 *   4. 取消与完成竞态。提交取消后迟到的那份「已启动」只能记诊断，退出证明到达
 *      后槽位只释放一次。
 *
 * 用 `node --test` 跑（`vitest.config.ts` 的 include 只收 `*.test.ts`，收不到
 * 这个文件名——这是有意的：本文件要真起 docker 与真连数据库，不该混进默认批）：
 *
 *   node --test tests/integration/runner-recovery.spec.ts
 *
 * 前置条件缺失时整组跳过而不是失败，跳过理由写在测试名里，这样 `node --test`
 * 的输出本身就是一份「这台机器能测什么」的报告。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createPool } from "../../apps/api/src/db/pool.ts";
import { migrate, readMigrations } from "../../apps/api/src/db/migrate.ts";
import { ApiError } from "../../apps/api/src/http/errors.ts";
import { createProject } from "../../apps/api/src/projects/create.ts";
import { createFeature } from "../../apps/api/src/features/mutations.ts";
import { createWorkOrder, type WorkOrder } from "../../apps/api/src/work-orders/draft.ts";
import { createDocument } from "../../apps/api/src/documents/revision.ts";
import { reviewRevision } from "../../apps/api/src/documents/review.ts";
import { createPackage, getPackage } from "../../apps/api/src/packages/draft.ts";
import { publishPackage, setVerificationProfile } from "../../apps/api/src/packages/publish.ts";
import { registerRepository } from "../../apps/api/src/repos/registry.ts";
import { registerBaseline } from "../../apps/api/src/repos/baseline.ts";
import {
  recordHealth,
  registerInstance,
  type HarnessInstanceConfig,
} from "../../apps/api/src/harness/instances.ts";
import type { ServiceGrant } from "../../apps/api/src/auth/project-guard.ts";
import { selectHarness } from "../../apps/api/src/work-orders/select-harness.ts";
import { dispatchWorkOrder } from "../../apps/api/src/dispatch/enqueue.ts";
import { CLAIM_EXECUTE_PERMISSION, claimRun } from "../../apps/api/src/dispatch/claim.ts";
import { confirmStart } from "../../apps/api/src/dispatch/start-confirmation.ts";
import { confirmStop } from "../../apps/api/src/dispatch/stop-confirmation.ts";
import { cancelWorkOrder } from "../../apps/api/src/dispatch/cancel.ts";
import {
  jobIdForAttempt,
  markExpired,
  occupiedSlots,
  reportReconciled,
  runIsHeld,
} from "../../apps/api/src/dispatch/reconcile.ts";
import { createOciSupervisor, type JobProfile } from "../../apps/runner/src/supervisor/oci.ts";
import {
  defaultWatchFs,
  register as registerWatch,
  stopAndVerify,
  type ContainerFacts,
  type WatchDeps,
} from "../../apps/runner/src/supervisor/watchdog.ts";
import { Journal } from "../../apps/runner/src/runtime/journal.ts";
import { capabilities } from "../../packages/contracts/src/index.ts";

/* ------------------------------------------------------------------ */
/* 环境探测                                                            */
/* ------------------------------------------------------------------ */

const MIGRATIONS_DIR = new URL("../../infra/migrations/", import.meta.url).pathname.replace(/\/$/, "");

function which(binary: string): boolean {
  try {
    execFileSync("sh", ["-c", `command -v ${binary}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function dockerImagePresent(tag: string): string | null {
  try {
    const repoDigest = execFileSync("docker", ["image", "inspect", tag, "--format", "{{index .RepoDigests 0}}"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    // `RepoDigests` 给的是 `repo@sha256:<64 hex>`；profile 要的是裸 digest。
    const at = repoDigest.indexOf("@");
    return at === -1 ? null : repoDigest.slice(at + 1);
  } catch {
    return null;
  }
}

const HAS_DOCKER = which("docker");
const ALPINE_DIGEST = HAS_DOCKER ? dockerImagePresent("alpine:3") : null;
const ALPINE_IMAGE = "alpine:3";

const admin = createPool();
let postgresUp = false;
try {
  await admin.query("SELECT 1");
  postgresUp = true;
} catch {
  postgresUp = false;
}
await admin.end().catch(() => undefined);

/** `null` = 可以跑；字符串 = 跳过理由。 */
const DB_SKIP: string | null = postgresUp
  ? null
  : `需要一个可用的 PostgreSQL（${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}）`;
const CONTAINER_SKIP: string | null =
  DB_SKIP !== null
    ? DB_SKIP
    : !HAS_DOCKER
      ? "需要一个可用的 docker 守护进程（宿主机隔离边界无法只靠 mock 证明）"
      : ALPINE_DIGEST === null
        ? "需要 `docker pull alpine:3`：演练要一个真退出码来源，模拟样例不记为已过"
        : null;
const WATCHDOG_SKIP: string | null = DB_SKIP;

/* ------------------------------------------------------------------ */
/* 数据库脚手架                                                        */
/* ------------------------------------------------------------------ */

const alice = { kind: "human", id: "alice@example.test" } as const;
const bob = { kind: "human", id: "bob@example.test" } as const;
const coordinator = { kind: "coordinator", id: "coordinator@example.test" } as const;
const runnerA = { kind: "runner", id: "runner-a@example.test" } as const;

const ADMINS = [alice.id];
const SHA_HEAD = "c1".repeat(20);
const T0 = new Date("2026-11-30T12:00:00.000Z");
const at = (seconds: number): Date => new Date(T0.getTime() + seconds * 1000);
const iso = (seconds: number): string => at(seconds).toISOString();

type Pool = Awaited<ReturnType<typeof createPool>>;

const adminPool = createPool();
let schemaCounter = 0;

async function freshSchema(max = 6): Promise<Pool> {
  const schema = `rp_i12_${process.pid}_${schemaCounter++}`;
  await adminPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await adminPool.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max });
  await migrate(pool, await readMigrations(MIGRATIONS_DIR));
  return pool;
}

test.after(async () => {
  await adminPool.end().catch(() => undefined);
});

function instanceConfig(): HarnessInstanceConfig {
  return {
    executable: "/opt/codex/bin/codex",
    args: ["app-server"],
    imageDigest: `sha256:${"a".repeat(64)}`,
    envRefs: ["CODEX_HOME"],
    credentialRef: "codex-primary",
    concurrency: 1,
    model: "gpt-6.2-sol",
    reasoningEffort: "high",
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
  instanceName: string;
}

/**
 * 造一条可以派工的完整链。
 *
 * 每一段都是前一段的硬前置（没有已批准需求就没有可发布的包，没有健康实例
 * 就不能选 harness，没有基线就不能派工），所以这里不能只插几张表了事。
 */
async function seed(): Promise<Seeded> {
  const pool = await freshSchema();
  const project = await createProject(
    alice,
    { slug: "alpha", name: "Alpha", timeZone: "Asia/Shanghai" },
    { pool },
  );
  await pool.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1,$2,'author',$3)",
    [project.id, bob.id, alice.id],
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
  await registerBaseline({ pool }, coordinator, project.id, repository.id, {
    ref: "main",
    sha: SHA_HEAD,
    observedAt: new Date("2026-11-30T09:00:00.000Z"),
  });

  const beforePick = await orderRow(pool, design.id);
  await selectHarness({ pool, admins: ADMINS }, alice, project.id, design.id, {
    instanceId: instance.id,
    expectedVersion: beforePick.version,
    commandKey: "pick-1",
  });

  return { pool, projectId: project.id, featureId: feature.id, design, instanceName: instance.name };
}

interface OrderRow {
  version: number;
  generation: number;
  state: string;
}

async function orderRow(pool: Pool, workOrderId: string): Promise<OrderRow> {
  const rows = await pool.query<OrderRow>(
    "SELECT version, generation, state FROM work_orders WHERE id = $1",
    [workOrderId],
  );
  const row = rows.rows[0];
  assert.ok(row !== undefined, `work order ${workOrderId} vanished`);
  return { version: row.version, generation: row.generation, state: row.state };
}

async function runState(pool: Pool, runId: string): Promise<string> {
  const rows = await pool.query<{ state: string }>("SELECT state FROM runs WHERE id = $1", [runId]);
  return rows.rows[0]?.state ?? "missing";
}

async function leaseStates(pool: Pool, runId: string): Promise<string[]> {
  const rows = await pool.query<{ state: string }>(
    "SELECT state FROM run_leases WHERE run_id = $1 ORDER BY issued_at",
    [runId],
  );
  return rows.rows.map((row) => row.state);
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

async function dispatch(seeded: Seeded, key: string) {
  const row = await orderRow(seeded.pool, seeded.design.id);
  return dispatchWorkOrder({ pool: seeded.pool }, alice, seeded.projectId, seeded.design.id, {
    expectedVersion: row.version,
    generation: row.generation,
    commandKey: key,
  });
}

async function claim(seeded: Seeded, workerId = "worker-1") {
  return claimRun(
    { pool: seeded.pool, now: () => T0, services: grants(seeded.projectId) },
    runnerA,
    { instances: [seeded.instanceName], workerId },
  );
}

interface Lease {
  runId: string;
  workerId: string;
  fence: string;
}

async function leased(seeded: Seeded, workerId = "worker-1"): Promise<Lease> {
  const outcome = await claim(seeded, workerId);
  const row = outcome.claim;
  assert.ok(row !== null, `claim missed: ${outcome.reason ?? "unknown"}`);
  return { runId: row.runId, workerId: row.workerId, fence: row.fence };
}

/* ================================================================== */
/* 1. 全过程只保留一个可运行执行                                        */
/* ================================================================== */

test("领取两次只产生一个活动租约与一个容器", { skip: CONTAINER_SKIP ?? false }, async () => {
  const seeded = await seed();
  const first = await dispatch(seeded, "dispatch-1");
  const lease = await leased(seeded);

  // 第二次领取：run 已经是 claimed，readCandidates 只扫 state='queued'，
  // 所以它连候选都看不到——这正是「不会有人把同一张工单领两次」的支点。
  const second = await claim(seeded);
  assert.equal(second.claim, null, "同一张工单不该被领第二次");
  assert.equal(second.reason, "empty");

  assert.deepEqual(await leaseStates(seeded.pool, first.runId), ["active"]);
  assert.equal(await occupiedSlots(seeded.pool), 1);

  // 真容器：同一个 jobId 连起两次，第二次必须认领既有容器而不是起第二个。
  const profile: JobProfile = {
    version: 1,
    image: { ref: ALPINE_IMAGE, digest: ALPINE_DIGEST as string },
    user: "65534:65534",
    network: "none",
    readOnlyRoot: true,
    init: true,
    noNewPrivileges: true,
    capDrop: ["ALL"],
    stopGraceSeconds: 2,
    labels: {},
    resources: { memoryMb: 128, cpus: 0.5, pidsLimit: 64 },
    tmpfs: [{ path: "/tmp", sizeMb: 16, noexec: true }],
    allowedMountRoots: ["/tmp"],
    forbiddenHostPaths: [],
  };
  const supervisor = createOciSupervisor({ profile });
  const jobId = jobIdForAttempt(first.runId, 1);
  const spec = { image: `${ALPINE_IMAGE}@${ALPINE_DIGEST}`, argv: ["sleep", "30"], runId: first.runId, fence: 1 };

  const created = await supervisor.createOrInspect(spec, jobId);
  try {
    assert.equal(created.adopted, false);
    assert.equal(created.status, "running");

    const again = await supervisor.createOrInspect(spec, jobId);
    assert.equal(again.adopted, true, "第二次必须是认领既有容器");
    assert.equal(again.containerId, created.containerId, "不能起出第二个容器");

    // 数据库里的「一个可运行执行」与容器里的实现数必须一致。
    const names = execFileSync("docker", ["ps", "-a", "--filter", `label=rotaryphone.job=${jobId}`, "--format", "{{.ID}}"], {
      encoding: "utf8",
    })
      .split("\n")
      .filter((line) => line.trim() !== "");
    assert.equal(names.length, 1, "同一 jobId 只能有一个容器");
  } finally {
    await supervisor.stop(jobId).catch(() => undefined);
    await seeded.pool.end().catch(() => undefined);
  }
});

/* ================================================================== */
/* 2. 未知投递不重复                                                   */
/* ================================================================== */

test("未知投递的重放不新增结论", { skip: DB_SKIP ?? false }, async () => {
  const seeded = await seed();
  const run = await dispatch(seeded, "dispatch-unknown");
  const lease = await leased(seeded);
  await confirmStart({ pool: seeded.pool, now: () => at(1) }, runnerA, run.runId, {
    workerId: lease.workerId,
    fence: lease.fence,
    nativeSessionId: "sess-0001",
  });

  // 控制面断线：runner 写了 intent 却没拿到回执。journal 必须留着它，
  // 否则重启后没人知道这次投递到底发出去没有。
  const root = await mkdtemp(join(tmpdir(), "rp-i12-journal-"));
  try {
    const journal = Journal.open({ root, runId: run.runId, now: () => at(2) });
    journal.appendBeforeDispatch("execute", { prompt: "做设计", secret: "should-be-redacted" });
    const before = journal.snapshot();
    assert.equal(before.intents.length, 1);
    // 意图本身也是一条未确认记录：重启后要靠它重放「我要投递」这件事。
    assert.equal(before.pending.length, 1);
    assert.equal(before.pending[0]?.kind, "intent");

    const written = journal.appendOutbound("status", { state: "running" });
    assert.equal(written.record.seq, 2, "意图占了 1 号，出站记录不能复用");

    // 重新打开（模拟进程重启）看到的是同一份待投递，不是第二份。
    const reopened = Journal.open({ root, runId: run.runId, now: () => at(3) });
    assert.equal(reopened.snapshot().pending.length, 2);
    assert.equal(reopened.snapshot().intents.length, 1, "意图不能被 trim 掉");
  } finally {
    await rm(root, { recursive: true, force: true });
  }

  // 同一份退出证明重放：结论只有一条，座位也只还一次。
  const proof = {
    jobId: jobIdForAttempt(run.runId, 1),
    status: "exited",
    exitCode: 0,
    source: "native-oci-exit",
    fence: lease.fence,
    workerId: lease.workerId,
    containerId: "ctr-1",
    observedAt: iso(10),
  };
  // 租约还活着时对账不接手（`lease-still-live`）：owner 还在说话。
  // 崩溃要等到租约过期、协调进程把它标成 held 之后才轮得到别人判。
  await assert.rejects(
    () => reportReconciled({ pool: seeded.pool, now: () => at(10) }, runnerA, run.runId, proof),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(String((error.details as { reason?: unknown } | undefined)?.reason), "lease-still-live");
      return true;
    },
  );
  await markExpired({ pool: seeded.pool, now: () => at(400) }, coordinator, {});

  const first = await reportReconciled({ pool: seeded.pool, now: () => at(400) }, runnerA, run.runId, proof);
  const second = await reportReconciled({ pool: seeded.pool, now: () => at(401) }, runnerA, run.runId, proof);

  assert.equal(first.reconciliation.decision, "released");
  assert.equal(first.reconciliation.leaseReleased, true);
  assert.equal(first.replayed, false);
  // 重放返回的是当初那一条结论（它确实释放过座位），「没有再释放一次」
  // 由 `replayed` 表达，账本里仍然只有一行。
  assert.equal(second.replayed, true);
  assert.equal(second.reconciliation.id, first.reconciliation.id);
  assert.equal(second.reconciliation.attempts, 2);

  const ledger = await seeded.pool.query<{ decision: string; n: string }>(
    "SELECT decision, count(*)::text AS n FROM run_reconciliations WHERE run_id = $1 GROUP BY decision ORDER BY decision",
    [run.runId],
  );
  // 账本上允许有两行不同性质的结论（先被标 held、后来才确凿退出），
  // 但「释放」这个结论只能有一条：重放只加 attempts，不新增行。
  assert.deepEqual(
    ledger.rows.map((row) => [row.decision, Number(row.n)]),
    [["held", 1], ["released", 1]],
  );
  assert.equal(await occupiedSlots(seeded.pool), 0);
  await seeded.pool.end();
});

/* ================================================================== */
/* 3. 旧作业退出证明前不能开新尝试                                      */
/* ================================================================== */

test("held 期间座位不还，第二张工单领不到", { skip: DB_SKIP ?? false }, async () => {
  const seeded = await seed();
  const run = await dispatch(seeded, "dispatch-held");
  const lease = await leased(seeded);
  await confirmStart({ pool: seeded.pool, now: () => at(1) }, runnerA, run.runId, {
    workerId: lease.workerId,
    fence: lease.fence,
    nativeSessionId: "sess-0001",
  });

  // 非确凿证据（还在跑）只标 held，绝不还座位——少算一个座位就是多派一张工单。
  // 走活的 `confirmStop` 通道：对账通道在租约还没过期时根本不会接手
  // （`lease-still-live`），因为那时 owner 还活着，轮不到别人替它判。
  const held = await confirmStop({ pool: seeded.pool, now: () => at(5) }, runnerA, run.runId, {
    jobId: jobIdForAttempt(run.runId, 1),
    status: "running",
    exitCode: null,
    source: "supervisor-observed",
    observedAt: iso(5),
    containerId: "ctr-1",
    workerId: lease.workerId,
    fence: lease.fence,
  });
  assert.equal(held.disposition, "held");
  assert.equal(held.reason, "status-not-exited");
  assert.equal(held.leaseReleased, false);
  assert.deepEqual(await leaseStates(seeded.pool, run.runId), ["active"]);
  assert.equal(await occupiedSlots(seeded.pool), 1);

  // 租约过期之后座位仍然占着：`markExpired` 从不撤销租约。
  const sweep = await markExpired({ pool: seeded.pool, now: () => at(400) }, coordinator, {});
  assert.equal(sweep.held.length, 1, "过期扫描必须把这条 run 标成 held");
  assert.deepEqual(await leaseStates(seeded.pool, run.runId), ["active"], "过期不等于可以卖第二次");
  assert.equal(await occupiedSlots(seeded.pool), 1, "held 的 run 仍然占座");

  // 确凿退出才还座位，且只还一次。
  const released = await reportReconciled({ pool: seeded.pool, now: () => at(500) }, runnerA, run.runId, {
    jobId: jobIdForAttempt(run.runId, 1),
    status: "exited",
    exitCode: 137,
    source: "supervisor-observed",
    fence: lease.fence,
    workerId: lease.workerId,
    containerId: "ctr-1",
    observedAt: iso(500),
  });
  assert.equal(released.reconciliation.decision, "released");
  assert.equal(released.reconciliation.leaseReleased, true);
  assert.equal(await runState(seeded.pool, run.runId), "lost");
  assert.equal(await occupiedSlots(seeded.pool), 0);

  // 旧 fence 再也写不进任何东西。
  await assert.rejects(
    () =>
      confirmStop({ pool: seeded.pool, now: () => at(600) }, runnerA, run.runId, {
        jobId: jobIdForAttempt(run.runId, 1),
        status: "exited",
        exitCode: 0,
        source: "supervisor-observed",
        observedAt: iso(600),
        containerId: "ctr-1",
        workerId: lease.workerId,
        fence: "1",
      }),
    (error: unknown) => error instanceof ApiError,
    "旧 fence 必须被拒",
  );
  await seeded.pool.end();
});

/* ================================================================== */
/* 4. 取消与完成竞态                                                    */
/* ================================================================== */

test("取消后的迟到启动只记诊断，退出证明只释放一次", { skip: DB_SKIP ?? false }, async () => {
  const seeded = await seed();
  const run = await dispatch(seeded, "dispatch-cancel");
  const lease = await leased(seeded);

  // Q02 提交（已派工）、Q04 启动确认之前就提交取消。
  const before = await orderRow(seeded.pool, seeded.design.id);
  const cancelled = await cancelWorkOrder({ pool: seeded.pool }, alice, seeded.projectId, seeded.design.id, {
    expectedVersion: before.version,
    reason: "不再需要",
    commandKey: "cancel-1",
  });
  assert.equal(cancelled.disposition, "stop-requested");
  assert.equal(cancelled.runState, "stopping");
  assert.equal(cancelled.workOrderState, "canceling");
  assert.equal(cancelled.leaseReleased, false, "停之前不能还座位");

  // 迟到的那份「已启动」：只存诊断，不动 run 与工单。
  const late = await confirmStart({ pool: seeded.pool, now: () => at(30) }, runnerA, run.runId, {
    workerId: lease.workerId,
    fence: lease.fence,
    nativeSessionId: "sess-late",
    nativeTurnId: "turn-late",
  });
  assert.equal(late.disposition, "diagnostic");
  assert.equal(await runState(seeded.pool, run.runId), "stopping", "重启或迟到 started 不恢复 running");
  assert.equal((await orderRow(seeded.pool, seeded.design.id)).state, "canceling");
  assert.deepEqual(await leaseStates(seeded.pool, run.runId), ["active"]);

  // 不确凿的退出证明：held，座位仍占。
  const held = await confirmStop({ pool: seeded.pool, now: () => at(40) }, runnerA, run.runId, {
    jobId: jobIdForAttempt(run.runId, 1),
    status: "unknown",
    exitCode: null,
    source: "supervisor-observed",
    observedAt: iso(40),
    containerId: "ctr-1",
    workerId: lease.workerId,
    fence: lease.fence,
  });
  assert.equal(held.disposition, "held");
  assert.equal(held.leaseReleased, false);
  assert.deepEqual(await leaseStates(seeded.pool, run.runId), ["active"]);

  // 同一次尝试不能有两份不同的证明：控制面判不了哪份为真，只能等对账。
  await assert.rejects(
    () =>
      confirmStop({ pool: seeded.pool, now: () => at(50) }, runnerA, run.runId, {
        jobId: jobIdForAttempt(run.runId, 1),
        status: "exited",
        exitCode: 143,
        source: "supervisor-observed",
        observedAt: iso(50),
        containerId: "ctr-1",
        workerId: lease.workerId,
        fence: lease.fence,
      }),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.code, "CONFLICT");
      assert.equal(String((error.details as { reason?: unknown } | undefined)?.reason), "proof-conflict");
      return true;
    },
    "第二份不同的证明必须被拒，等对账接手",
  );
  assert.deepEqual(await leaseStates(seeded.pool, run.runId), ["active"], "被拒的证明不许动租约");

  // 匹配的退出证据经对账通道到达：租约过期后由协调进程接手。
  await markExpired({ pool: seeded.pool, now: () => at(400) }, coordinator, {});
  const stop = await reportReconciled({ pool: seeded.pool, now: () => at(60) }, runnerA, run.runId, {
    jobId: jobIdForAttempt(run.runId, 1),
    status: "exited",
    exitCode: 143,
    source: "supervisor-observed",
    observedAt: iso(50),
    containerId: "ctr-1",
    workerId: lease.workerId,
    fence: lease.fence,
  });
  assert.equal(stop.reconciliation.decision, "released");
  assert.equal(stop.reconciliation.leaseReleased, true);
  assert.deepEqual(await leaseStates(seeded.pool, run.runId), ["released"]);
  assert.equal(await occupiedSlots(seeded.pool), 0);

  // 同一份证据再来一次：回放，座位不再释放。
  const replay = await reportReconciled({ pool: seeded.pool, now: () => at(61) }, runnerA, run.runId, {
    jobId: jobIdForAttempt(run.runId, 1),
    status: "exited",
    exitCode: 143,
    source: "supervisor-observed",
    observedAt: iso(50),
    containerId: "ctr-1",
    workerId: lease.workerId,
    fence: lease.fence,
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.reconciliation.id, stop.reconciliation.id, "槽位只释放一次：还是同一行结论");
  assert.equal(await occupiedSlots(seeded.pool), 0);
  await seeded.pool.end();
});

/* ================================================================== */
/* 5. 不确凿的来源不能结账                                              */
/* ================================================================== */

test("runner 自述的退出不算证据", { skip: DB_SKIP ?? false }, async () => {
  const seeded = await seed();
  const run = await dispatch(seeded, "dispatch-untrusted");
  const lease = await leased(seeded);
  await confirmStart({ pool: seeded.pool, now: () => at(1) }, runnerA, run.runId, {
    workerId: lease.workerId,
    fence: lease.fence,
    nativeSessionId: "sess-0001",
  });

  // runner 自述不是证据：它只说「我认为它退了」，没有任何外部观察者。
  // 结论是 held，不是抛错——抛错会让调用方以为「重试就能过」。
  const held = await confirmStop({ pool: seeded.pool, now: () => at(5) }, runnerA, run.runId, {
    jobId: jobIdForAttempt(run.runId, 1),
    status: "exited",
    exitCode: 0,
    source: "runner-reported",
    observedAt: iso(5),
    containerId: "ctr-1",
    workerId: lease.workerId,
    fence: lease.fence,
  });
  assert.equal(held.disposition, "held");
  assert.equal(held.reason, "source-not-definitive");
  assert.equal(held.leaseReleased, false);
  assert.deepEqual(await leaseStates(seeded.pool, run.runId), ["active"]);
  assert.equal(await occupiedSlots(seeded.pool), 1);
  await seeded.pool.end();
});

/* ================================================================== */
/* 6. 看门狗：崩溃后由外部进程收尾                                      */
/* ================================================================== */

test("看门狗对已退出容器给出 supervisor-observed 证据", { skip: CONTAINER_SKIP ?? false }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "rp-i12-watch-"));
  const jobId = `job.${"b".repeat(16)}.1`;
  const supervisor = createOciSupervisor({
    profile: {
      version: 1,
      image: { ref: ALPINE_IMAGE, digest: ALPINE_DIGEST as string },
      user: "65534:65534",
      network: "none",
      readOnlyRoot: true,
      init: true,
      noNewPrivileges: true,
      capDrop: ["ALL"],
      stopGraceSeconds: 2,
      labels: {},
      resources: { memoryMb: 128, cpus: 0.5, pidsLimit: 64 },
      tmpfs: [{ path: "/tmp", sizeMb: 16, noexec: true }],
      allowedMountRoots: ["/tmp"],
      forbiddenHostPaths: [],
    },
  });
  // 上一次跑留下的同名容器会让 `createOrInspect` 认领它（`adopted:true`），
  // 于是「容器由自己新建」这个前提就不成立了。先清干净再说。
  execFileSync("docker", ["rm", "-f", `rotaryphone-job-${jobId}`], { stdio: "ignore" });
  try {
    // 短命容器：由容器自己退出，看门狗只负责观察，不许猜。
    const container = await supervisor.createOrInspect(
      {
        image: `${ALPINE_IMAGE}@${ALPINE_DIGEST}`,
        argv: ["sh", "-c", "exit 7"],
        runId: "run-watch-1",
        fence: 1,
      },
      jobId,
    );
    assert.equal(container.adopted, false);

    const fs = await defaultWatchFs();
    // 看门狗要的 `ContainerFacts` 比 OCI 的 `JobContainer` 多一个 `hostPid`：
    // 它靠 pid 的启动时刻判断「这个 pid 还是不是当初那个进程」。
    const toFacts = async (id: string): Promise<ContainerFacts | null> => {
      const found = await supervisor.inspect(id);
      if (found === null) return null;
      return {
        containerId: found.containerId,
        status: found.status,
        exitCode: found.exitCode,
        hostPid: null,
      };
    };
    const deps: WatchDeps = {
      fs,
      host: {
        inspect: toFacts,
        requestStop: async (id: string) => {
          await supervisor.stop(id);
        },
        kill: async (id: string) => {
          await supervisor.stop(id);
        },
        pidOwner: async () => null,
      },
      dir,
      now: () => at(0),
      sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.min(ms, 50))),
    };
    await registerWatch(deps, {
      jobId,
      runId: "run-watch-1",
      fence: 1,
      deadline: at(60),
      containerId: container.containerId ?? undefined,
    });

    // 等到容器真的退出再看。
    let verdict = await stopAndVerify(deps, { jobId, reason: "演练" });
    for (let i = 0; i < 40 && !verdict.ok && verdict.refusal.reason === "still-running"; i += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      verdict = await stopAndVerify(deps, { jobId, reason: "演练" });
    }
    assert.equal(verdict.ok, true, "容器已退出时必须给出证明，不能报 still-running");
    if (verdict.ok) {
      assert.equal(verdict.proof.source, "supervisor-observed");
      assert.equal(verdict.proof.status, "exited");
      assert.equal(verdict.proof.exitCode, 7, "真退出码必须原样带出，不能猜 0");
      assert.equal(verdict.proof.fence, 1);
    }
  } finally {
    await supervisor.stop(jobId).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
