import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { readFile as readMigration } from "node:fs/promises";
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
import { claimRun, CLAIM_EXECUTE_PERMISSION } from "@rotaryphone/api/dispatch/claim";
import {
  ARTIFACT_FAILURES,
  ARTIFACT_KINDS,
  ARTIFACT_READY_EVENT,
  ARTIFACT_SOURCES,
  ARTIFACT_STATES,
  MAX_ARTIFACT_BYTES,
  STAGING_GRACE_MS,
  artifactIsUsable,
  artifactStorageKey,
  assertArtifactsReady,
  createLocalArtifactStore,
  ingestHumanArtifact,
  ingestRunArtifact,
  isArtifactKind,
  isArtifactState,
  listArtifacts,
  readArtifact,
  reapAbandonedStaging,
  type ArtifactRecord,
  type ArtifactStore,
} from "@rotaryphone/api/artifacts/ingest";
import { startHumanWorkOrder } from "@rotaryphone/api/work-orders/human-start";
import { capabilities } from "@rotaryphone/contracts";

/**
 * 制品接收的验收落在「文件系统与数据库必须同时对得上」这一点上，所以这一组
 * 跑真 PostgreSQL **并且**跑真临时目录：
 *
 *  1. 坏 hash、不完整流、重复上传、越权上传各自有确定结果——拒收的字节不能
 *     留在受控目录里，也绝不能变成一条 ready 记录；
 *  2. 失败制品不可参与质量门：`assertArtifactsReady` 只认 ready；
 *  3. 受控路径由服务端拼，客户端给的文件名进不了路径。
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
  ["070-artifacts", "070-artifacts.sql"],
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-G09 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 6): Promise<{ pool: Pool }> {
  const schema = `rp_g09_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max });
  const files: MigrationFile[] = [];
  for (const [id, name] of MIGRATIONS) {
    files.push({
      id,
      sql: await readMigration(
        fileURLToPath(new URL(`../../infra/migrations/${name}`, import.meta.url)),
        "utf8",
      ),
    });
  }
  await migrate(pool, files);
  return { pool };
}

const alice: Principal = { kind: "human", id: "alice@example.test" };
const bob: Principal = { kind: "human", id: "bob@example.test" };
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
  runId: string;
  fence: string;
  store: ArtifactStore;
  root: string;
  cleanup: () => Promise<void>;
}

/** 一个已经领到租约、并且已经跑到 running 的运行。 */
async function seed(): Promise<Seeded> {
  const { pool } = await freshSchema();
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
  await registerBaseline(
    {
      pool,
      // `registerBaseline` 要求该服务在本项目里有授权：基线头正是派工要用的提交。
      services: [
        { serviceId: coordinator.id, projectId: project.id, permissions: ["project.read"], enabled: true },
      ],
    },
    coordinator,
    project.id,
    repository.id,
    {
    ref: "main",
    sha: SHA_HEAD,
      observedAt: new Date("2026-11-30T09:00:00.000Z"),
    },
  );

  const before = await readOrderRow(pool, design.id);
  await selectHarness({ pool, admins: ADMINS }, alice, project.id, design.id, {
    instanceId: instance.id,
    expectedVersion: before.version,
    commandKey: "pick-1",
  });

  const order = await readOrderRow(pool, design.id);
  const dispatched = await dispatchWorkOrder({ pool }, alice, project.id, design.id, {
    expectedVersion: order.version,
    generation: order.generation,
    commandKey: "dispatch-1",
  });

  const grants: ServiceGrant[] = [
    {
      serviceId: runnerA.id,
      projectId: project.id,
      permissions: [CLAIM_EXECUTE_PERMISSION, "workOrder.read"],
      enabled: true,
    },
  ];
  const claimed = await claimRun(
    { pool, now: () => T0, services: grants },
    runnerA,
    { instances: ["codex-primary"], workerId: "worker-1" },
  );
  if (claimed.claim === null) throw new Error("seed could not claim the queued run");

  // 直接推进到 running：这一步属于 RP-Q04，本工单只关心「artifact 用途的
  // 写入要求运行已经在跑」。
  await pool.query("UPDATE runs SET state = 'running' WHERE id = $1", [dispatched.runId]);

  const root = await mkdtemp(path.join(tmpdir(), "rp-g09-"));
  return {
    pool,
    projectId: project.id,
    featureId: feature.id,
    design,
    instance,
    runId: dispatched.runId,
    fence: claimed.claim.fence,
    store: createLocalArtifactStore({ root }),
    root,
    cleanup: () => rm(root, { recursive: true, force: true }),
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

async function* bytes(content: string | Buffer): AsyncIterable<Uint8Array> {
  const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  // 分两段给，确保实现不假设「一次一块」。
  const halfway = Math.max(1, Math.floor(buffer.byteLength / 2));
  yield buffer.subarray(0, halfway);
  if (halfway < buffer.byteLength) yield buffer.subarray(halfway);
}

function sha256Of(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * 租约是用 `T0` 签的，测试的进程时钟却是真实时间；不把时钟钉回去，
 * 每一次上传都会在重验那一步被正确地判成「过期」——那是对实现正确、
 * 对测试没意义的失败。
 */
function runDeps(seeded: Seeded, options: { now?: () => Date } = {}): Parameters<typeof ingestRunArtifact>[0] {
  return {
    pool: seeded.pool,
    store: seeded.store,
    now: options.now ?? (() => at(10)),
  };
}

async function expectApiError(promise: Promise<unknown>, code: string): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    const apiException = error as ApiError;
    expect(apiException.code).toBe(code);
    return apiException;
  }
  throw new Error(`expected ${code} but the call resolved`);
}

async function artifactRows(pool: Pool): Promise<
  ReadonlyArray<{ id: string; state: string; sha256: string; failure_reason: string | null; storage_key: string }>
> {
  const result = await pool.query<{
    id: string;
    state: string;
    sha256: string;
    failure_reason: string | null;
    storage_key: string;
  }>("SELECT id, state, sha256, failure_reason, storage_key FROM artifacts ORDER BY created_at");
  return result.rows;
}

/** 受控目录里除了 staging 之外的文件。 */
async function storedFiles(root: string): Promise<readonly string[]> {
  const found: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        if (relative === "staging") continue;
        await walk(path.join(dir, entry.name), relative);
      } else {
        found.push(relative);
      }
    }
  };
  await walk(root, "");
  return found.sort();
}

/* ================================================================== */

describe("vocabulary", () => {
  it("names the sources, kinds and states the table accepts", () => {
    expect(ARTIFACT_SOURCES).toEqual(["run", "human"]);
    expect(ARTIFACT_STATES).toEqual(["pending", "ready", "failed"]);
    expect(ARTIFACT_KINDS).toContain("test-output");
    expect(ARTIFACT_KINDS.length).toBe(7);
  });

  it("names a fixed set of refusal reasons", () => {
    expect(ARTIFACT_FAILURES).toContain("bad-hash");
    expect(ARTIFACT_FAILURES).toContain("bad-size");
    expect(ARTIFACT_FAILURES).toContain("empty-stream");
    expect(ARTIFACT_FAILURES).toContain("too-large");
    expect(new Set(ARTIFACT_FAILURES).size).toBe(ARTIFACT_FAILURES.length);
  });

  it("guards the kind and state narrowings", () => {
    expect(isArtifactKind("patch")).toBe(true);
    expect(isArtifactKind("exe")).toBe(false);
    expect(isArtifactState("ready")).toBe(true);
    expect(isArtifactState("done")).toBe(false);
  });

  it("puts the storage path together from server-side fields only", () => {
    const runKey = artifactStorageKey({
      projectId: "p1",
      runId: "r1",
      workOrderId: "w1",
      sha256: "a".repeat(64),
    });
    expect(runKey).toBe(`p1/r1/${"a".repeat(64)}`);

    const humanKey = artifactStorageKey({
      projectId: "p1",
      runId: null,
      workOrderId: "w1",
      sha256: "b".repeat(64),
    });
    expect(humanKey).toBe(`p1/human-w1/${"b".repeat(64)}`);
  });

  it("has a byte ceiling that is a round number", () => {
    expect(MAX_ARTIFACT_BYTES).toBe(256 * 1024 * 1024);
  });
});

describe("staging a stream", () => {
  it("digests and counts what it received", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "rp-g09-stage-"));
    const store = createLocalArtifactStore({ root });
    try {
      const content = "hello 制品\n";
      const staged = await store.stage(bytes(content), MAX_ARTIFACT_BYTES);
      expect(staged.byteSize).toBe(Buffer.byteLength(content, "utf8"));
      expect(staged.sha256).toBe(sha256Of(content));
      expect(staged.stagingKey.startsWith("staging/")).toBe(true);
      expect(staged.stagingKey.endsWith(".part")).toBe(true);
      expect(await store.exists(staged.stagingKey)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stops early and keeps nothing when the ceiling is crossed", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "rp-g09-stage-"));
    const store = createLocalArtifactStore({ root });
    try {
      const failure = await expectApiError(
        store.stage(bytes("x".repeat(400)), 100),
        "VALIDATION_FAILED",
      );
      expect(failure.details).toMatchObject({ reason: "too-large" });
      const staging = await readdir(path.join(root, "staging"));
      expect(staging).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reaps only what has been abandoned long enough", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "rp-g09-reap-"));
    const store = createLocalArtifactStore({ root });
    try {
      const staged = await store.stage(bytes("pending"), MAX_ARTIFACT_BYTES);
      expect(await store.reapStaging(STAGING_GRACE_MS, new Date())).toBe(0);
      expect(await store.exists(staged.stagingKey)).toBe(true);
      const later = new Date(Date.now() + STAGING_GRACE_MS + 60_000);
      expect(await store.reapStaging(STAGING_GRACE_MS, later)).toBe(1);
      expect(await store.exists(staged.stagingKey)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses to resolve a key that escapes the root", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "rp-g09-escape-"));
    const store = createLocalArtifactStore({ root });
    try {
      await expect(store.promote("staging/missing.part", "../../etc/passwd")).rejects.toBeInstanceOf(
        ApiError,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("a run artifact", () => {
  it("lands on disk under a server-chosen path and becomes ready", async () => {
    const seeded = await seed();
    try {
      const content = "# 运行产物\n\n做完了。\n";
      const outcome = await ingestRunArtifact(runDeps(seeded), runnerA, bytes(content), {
        runId: seeded.runId,
        workerId: "worker-1",
        fence: seeded.fence,
        sha256: sha256Of(content),
        byteSize: Buffer.byteLength(content, "utf8"),
        kind: "report",
        filename: "报告.md",
        contentType: "text/markdown",
      });

      expect(outcome.reused).toBe(false);
      expect(outcome.artifact.state).toBe("ready");
      expect(outcome.artifact.kind).toBe("report");
      expect(outcome.artifact.sha256).toBe(sha256Of(content));
      expect(outcome.artifact.runId).toBe(seeded.runId);
      expect(outcome.artifact.actorId).toBeNull();
      expect(outcome.artifact.readyAt).not.toBeNull();

      const expectedKey = artifactStorageKey({
        projectId: seeded.projectId,
        runId: seeded.runId,
        workOrderId: seeded.design.id,
        sha256: sha256Of(content),
      });
      expect(outcome.artifact.storageKey).toBe(expectedKey);

      const stored = await readFile(path.join(seeded.root, expectedKey), "utf8");
      expect(stored).toBe(content);

      // 暂存区是空的：内容挪走了，没有留副本。
      expect(await readdir(path.join(seeded.root, "staging"))).toEqual([]);
    } finally {
      await seeded.cleanup();
    }
  });

  it("appends an event other pages can follow", async () => {
    const seeded = await seed();
    try {
      const content = "log line\n";
      const outcome = await ingestRunArtifact(runDeps(seeded), runnerA, bytes(content), {
        runId: seeded.runId,
        workerId: "worker-1",
        fence: seeded.fence,
        sha256: sha256Of(content),
        byteSize: Buffer.byteLength(content, "utf8"),
        kind: "log",
        filename: "run.log",
      });

      const events = await seeded.pool.query<{ type: string; resource_id: string; summary: unknown }>(
        "SELECT type, resource_id, summary FROM project_events WHERE type = $1",
        [ARTIFACT_READY_EVENT],
      );
      expect(events.rows).toHaveLength(1);
      expect(events.rows[0]?.resource_id).toBe(outcome.artifact.id);
      expect(events.rows[0]?.summary).toMatchObject({
        kind: "log",
        source: "run",
        sha256: sha256Of(content),
      });
    } finally {
      await seeded.cleanup();
    }
  });

  it("defaults the content type instead of refusing", async () => {
    const seeded = await seed();
    try {
      const content = "abc";
      const outcome = await ingestRunArtifact(runDeps(seeded), runnerA, bytes(content), {
        runId: seeded.runId,
        workerId: "worker-1",
        fence: seeded.fence,
        sha256: sha256Of(content),
        byteSize: 3,
        kind: "patch",
        filename: "change.patch",
      });
      expect(outcome.artifact.contentType).toBe("application/octet-stream");
    } finally {
      await seeded.cleanup();
    }
  });
});

describe("refusals have definite outcomes", () => {
  it("rejects a hash that does not match and keeps no bytes", async () => {
    const seeded = await seed();
    try {
      const content = "真正的内bytes";
      const declared = "f".repeat(64);
      const failure = await expectApiError(
        ingestRunArtifact(runDeps(seeded), runnerA, bytes(content), {
          runId: seeded.runId,
          workerId: "worker-1",
          fence: seeded.fence,
          sha256: declared,
          byteSize: Buffer.byteLength(content, "utf8"),
          kind: "report",
          filename: "报告.md",
        }),
        "VALIDATION_FAILED",
      );
      expect(failure.details).toMatchObject({
        reason: "bad-hash",
        actualSha256: sha256Of(content),
      });

      const rows = await artifactRows(seeded.pool);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.state).toBe("failed");
      expect(rows[0]?.failure_reason).toBe("bad-hash");
      // 失败行记的是**声明值**：它记录的是「有人声称这是 X」。
      expect(rows[0]?.sha256).toBe(declared);
      // 内容不落地，暂存区也清干净了。
      expect(await storedFiles(seeded.root)).toEqual([]);
      expect(await readdir(path.join(seeded.root, "staging"))).toEqual([]);
    } finally {
      await seeded.cleanup();
    }
  });

  it("rejects a length that does not match", async () => {
    const seeded = await seed();
    try {
      const content = "12345";
      const failure = await expectApiError(
        ingestRunArtifact(runDeps(seeded), runnerA, bytes(content), {
          runId: seeded.runId,
          workerId: "worker-1",
          fence: seeded.fence,
          sha256: sha256Of(content),
          byteSize: 999,
          kind: "report",
          filename: "报告.md",
        }),
        "VALIDATION_FAILED",
      );
      expect(failure.details).toMatchObject({ reason: "bad-size", actualByteSize: 5 });
      expect(await storedFiles(seeded.root)).toEqual([]);
    } finally {
      await seeded.cleanup();
    }
  });

  it("rejects an empty stream", async () => {
    const seeded = await seed();
    try {
      const failure = await expectApiError(
        ingestRunArtifact(runDeps(seeded), runnerA, bytes(""), {
          runId: seeded.runId,
          workerId: "worker-1",
          fence: seeded.fence,
          sha256: sha256Of(""),
          byteSize: 1,
          kind: "report",
          filename: "报告.md",
        }),
        "VALIDATION_FAILED",
      );
      expect(failure.details).toMatchObject({ reason: "empty-stream" });
      expect(await storedFiles(seeded.root)).toEqual([]);
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses a run that does not exist", async () => {
    const seeded = await seed();
    try {
      await expectApiError(
        ingestRunArtifact(runDeps(seeded), runnerA, bytes("x"), {
          runId: "00000000-0000-4000-8000-000000000000",
          workerId: "worker-1",
          fence: seeded.fence,
          sha256: sha256Of("x"),
          byteSize: 1,
          kind: "log",
          filename: "x.log",
        }),
        "NOT_FOUND",
      );
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses a stale fence before anything is stored", async () => {
    const seeded = await seed();
    try {
      await expectApiError(
        ingestRunArtifact(runDeps(seeded), runnerA, bytes("x"), {
          runId: seeded.runId,
          workerId: "worker-1",
          fence: "999999",
          sha256: sha256Of("x"),
          byteSize: 1,
          kind: "log",
          filename: "x.log",
        }),
        "RUN_LEASE_EXPIRED",
      );
      expect(await artifactRows(seeded.pool)).toEqual([]);
      expect(await storedFiles(seeded.root)).toEqual([]);
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses an expired lease", async () => {
    const seeded = await seed();
    try {
      await expectApiError(
        ingestRunArtifact(runDeps(seeded, { now: () => at(600) }), runnerA, bytes("x"), {
          runId: seeded.runId,
          workerId: "worker-1",
          fence: seeded.fence,
          sha256: sha256Of("x"),
          byteSize: 1,
          kind: "log",
          filename: "x.log",
        }),
        "RUN_LEASE_EXPIRED",
      );
      expect(await storedFiles(seeded.root)).toEqual([]);
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses a human principal even when it owns the project", async () => {
    const seeded = await seed();
    try {
      await expectApiError(
        ingestRunArtifact(runDeps(seeded), alice, bytes("x"), {
          runId: seeded.runId,
          workerId: "worker-1",
          fence: seeded.fence,
          sha256: sha256Of("x"),
          byteSize: 1,
          kind: "log",
          filename: "x.log",
        }),
        "FORBIDDEN",
      );
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses a path separator in the filename", async () => {
    const seeded = await seed();
    try {
      const content = "x";
      await expectApiError(
        ingestRunArtifact(runDeps(seeded), runnerA, bytes(content), {
          runId: seeded.runId,
          workerId: "worker-1",
          fence: seeded.fence,
          sha256: sha256Of(content),
          byteSize: 1,
          kind: "log",
          filename: "../../etc/passwd",
        }),
        "VALIDATION_FAILED",
      );
      expect(await storedFiles(seeded.root)).toEqual([]);
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses an unknown kind", async () => {
    const seeded = await seed();
    try {
      const content = "x";
      await expectApiError(
        ingestRunArtifact(runDeps(seeded), runnerA, bytes(content), {
          runId: seeded.runId,
          workerId: "worker-1",
          fence: seeded.fence,
          sha256: sha256Of(content),
          byteSize: 1,
          kind: "executable" as never,
          filename: "x.bin",
        }),
        "VALIDATION_FAILED",
      );
    } finally {
      await seeded.cleanup();
    }
  });
});

describe("duplicates", () => {
  it("returns the first record and drops the second copy of the bytes", async () => {
    const seeded = await seed();
    try {
      const content = "same bytes";
      const declaration = {
        runId: seeded.runId,
        workerId: "worker-1",
        fence: seeded.fence,
        sha256: sha256Of(content),
        byteSize: Buffer.byteLength(content, "utf8"),
        kind: "test-output" as const,
        filename: "tests.txt",
      };

      const first = await ingestRunArtifact(runDeps(seeded), runnerA, bytes(content), declaration);
      const second = await ingestRunArtifact(runDeps(seeded), runnerA, bytes(content), declaration);

      expect(second.reused).toBe(true);
      expect(second.artifact.id).toBe(first.artifact.id);
      expect(second.discardedBytes).toBe(Buffer.byteLength(content, "utf8"));

      const rows = await artifactRows(seeded.pool);
      expect(rows).toHaveLength(1);
      expect(await storedFiles(seeded.root)).toHaveLength(1);
      expect(await readdir(path.join(seeded.root, "staging"))).toEqual([]);
    } finally {
      await seeded.cleanup();
    }
  });

  it("treats a different kind of the same bytes as a separate artifact", async () => {
    const seeded = await seed();
    try {
      const content = "same bytes, two uses";
      const base = {
        runId: seeded.runId,
        workerId: "worker-1",
        fence: seeded.fence,
        sha256: sha256Of(content),
        byteSize: Buffer.byteLength(content, "utf8"),
      };
      const asLog = await ingestRunArtifact(runDeps(seeded), runnerA, bytes(content), {
        ...base,
        kind: "log",
        filename: "a.log",
      });
      const asReport = await ingestRunArtifact(runDeps(seeded), runnerA, bytes(content), {
        ...base,
        kind: "report",
        filename: "a.md",
      });
      expect(asReport.artifact.id).not.toBe(asLog.artifact.id);
      expect(await artifactRows(seeded.pool)).toHaveLength(2);
    } finally {
      await seeded.cleanup();
    }
  });

  it("replays a receipt instead of storing twice", async () => {
    const seeded = await seed();
    try {
      const content = "receipted";
      const base = {
        runId: seeded.runId,
        workerId: "worker-1",
        fence: seeded.fence,
        sha256: sha256Of(content),
        byteSize: Buffer.byteLength(content, "utf8"),
        kind: "report" as const,
        filename: "r.md",
        commandKey: "artifact-1",
      };
      const first = await ingestRunArtifact(runDeps(seeded), runnerA, bytes(content), base);
      const replay = await ingestRunArtifact(runDeps(seeded), runnerA, bytes(content), base);
      expect(replay.artifact.id).toBe(first.artifact.id);
      expect(await artifactRows(seeded.pool)).toHaveLength(1);
    } finally {
      await seeded.cleanup();
    }
  });
});

describe("human attachments", () => {
  async function humanDeps(seeded: Seeded) {
    return { pool: seeded.pool, store: seeded.store };
  }

  /**
   * 把种子里的工单退回「等着人来开工」，再让指定的人真的开工。
   *
   * 人工附件的授权不是「你是项目成员」，而是「你是这张工单的那个人」——
   * 而那个人只有时间线知道（`work_order.human_started` 事件）。所以夹具
   * 必须走一遍真开工，否则测的是假前提。
   */
  async function startedBy(seeded: Seeded, who: Principal): Promise<void> {
    await seeded.pool.query(
      `UPDATE work_orders
          SET mode = 'manual', state = 'ready', version = version + 1, updated_at = now()
        WHERE id = $1`,
      [seeded.design.id],
    );
    const row = await seeded.pool.query<{ version: number }>(
      "SELECT version FROM work_orders WHERE id = $1",
      [seeded.design.id],
    );
    const version = row.rows[0]?.version;
    if (version === undefined) throw new Error("order vanished");
    await startHumanWorkOrder({ pool: seeded.pool }, who, seeded.projectId, seeded.design.id, {
      expectedVersion: version,
    });
  }

  it("records the actor and leaves the run column empty", async () => {
    const seeded = await seed();
    try {
      await startedBy(seeded, alice);
      const content = "人工证据\n";
      const outcome = await ingestHumanArtifact(
        await humanDeps(seeded),
        alice,
        seeded.projectId,
        bytes(content),
        {
          workOrderId: seeded.design.id,
          sha256: sha256Of(content),
          byteSize: Buffer.byteLength(content, "utf8"),
          kind: "attachment",
          filename: "证据.txt",
          contentType: "text/plain",
        },
      );

      expect(outcome.artifact.source).toBe("human");
      expect(outcome.artifact.actorId).toBe(alice.id);
      expect(outcome.artifact.runId).toBeNull();
      expect(outcome.artifact.state).toBe("ready");
      expect(outcome.artifact.storageKey).toBe(
        artifactStorageKey({
          projectId: seeded.projectId,
          runId: null,
          workOrderId: seeded.design.id,
          sha256: sha256Of(content),
        }),
      );
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses a service principal", async () => {
    const seeded = await seed();
    try {
      await expectApiError(
        ingestHumanArtifact(await humanDeps(seeded), runnerA, seeded.projectId, bytes("x"), {
          workOrderId: seeded.design.id,
          sha256: sha256Of("x"),
          byteSize: 1,
          kind: "attachment",
          filename: "x.txt",
        }),
        "FORBIDDEN",
      );
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses a member who is not the assignee", async () => {
    const seeded = await seed();
    try {
      await startedBy(seeded, alice);
      await expectApiError(
        ingestHumanArtifact(await humanDeps(seeded), bob, seeded.projectId, bytes("x"), {
          workOrderId: seeded.design.id,
          sha256: sha256Of("x"),
          byteSize: 1,
          kind: "attachment",
          filename: "x.txt",
        }),
        "FORBIDDEN",
      );
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses a human attachment to an order nobody has started", async () => {
    const seeded = await seed();
    try {
      await seeded.pool.query(
        "UPDATE work_orders SET mode = 'manual', state = 'ready' WHERE id = $1",
        [seeded.design.id],
      );
      const failure = await expectApiError(
        ingestHumanArtifact(await humanDeps(seeded), alice, seeded.projectId, bytes("x"), {
          workOrderId: seeded.design.id,
          sha256: sha256Of("x"),
          byteSize: 1,
          kind: "attachment",
          filename: "x.txt",
        }),
        "DEPENDENCY_NOT_READY",
      );
      expect(failure.message).toContain("没有");
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses an outsider", async () => {
    const seeded = await seed();
    try {
      await startedBy(seeded, alice);
      const stranger: Principal = { kind: "human", id: "eve@example.test" };
      await expectApiError(
        ingestHumanArtifact(await humanDeps(seeded), stranger, seeded.projectId, bytes("x"), {
          workOrderId: seeded.design.id,
          sha256: sha256Of("x"),
          byteSize: 1,
          kind: "attachment",
          filename: "x.txt",
        }),
        "NOT_FOUND",
      );
    } finally {
      await seeded.cleanup();
    }
  });
});

describe("the quality gate only counts ready artifacts", () => {
  it("is satisfied when every required kind is ready", async () => {
    const seeded = await seed();
    try {
      const report = "报告内容";
      const tests = "tests passed";
      await ingestRunArtifact(runDeps(seeded), runnerA, bytes(report), {
        runId: seeded.runId,
        workerId: "worker-1",
        fence: seeded.fence,
        sha256: sha256Of(report),
        byteSize: Buffer.byteLength(report, "utf8"),
        kind: "report",
        filename: "r.md",
      });
      await ingestRunArtifact(runDeps(seeded), runnerA, bytes(tests), {
        runId: seeded.runId,
        workerId: "worker-1",
        fence: seeded.fence,
        sha256: sha256Of(tests),
        byteSize: Buffer.byteLength(tests, "utf8"),
        kind: "test-output",
        filename: "t.txt",
      });

      const ready = await assertArtifactsReady(seeded.pool, seeded.projectId, seeded.design.id, [
        "report",
        "test-output",
      ]);
      expect(ready).toHaveLength(2);
      expect(ready.every(artifactIsUsable)).toBe(true);
    } finally {
      await seeded.cleanup();
    }
  });

  it("is not satisfied by a failed upload of the same kind", async () => {
    const seeded = await seed();
    try {
      const content = "内容";
      await expectApiError(
        ingestRunArtifact(runDeps(seeded), runnerA, bytes(content), {
          runId: seeded.runId,
          workerId: "worker-1",
          fence: seeded.fence,
          sha256: "e".repeat(64),
          byteSize: Buffer.byteLength(content, "utf8"),
          kind: "report",
          filename: "r.md",
        }),
        "VALIDATION_FAILED",
      );

      const failure = await expectApiError(
        assertArtifactsReady(seeded.pool, seeded.projectId, seeded.design.id, ["report"]),
        "DEPENDENCY_NOT_READY",
      );
      expect(failure.details).toMatchObject({ missing: ["report"] });
    } finally {
      await seeded.cleanup();
    }
  });

  it("is vacuously satisfied when nothing is required", async () => {
    const seeded = await seed();
    try {
      expect(await assertArtifactsReady(seeded.pool, seeded.projectId, seeded.design.id, [])).toEqual(
        [],
      );
    } finally {
      await seeded.cleanup();
    }
  });
});

describe("reading back", () => {
  it("returns a stored artifact and a listing", async () => {
    const seeded = await seed();
    try {
      const content = "可读";
      const outcome = await ingestRunArtifact(runDeps(seeded), runnerA, bytes(content), {
        runId: seeded.runId,
        workerId: "worker-1",
        fence: seeded.fence,
        sha256: sha256Of(content),
        byteSize: Buffer.byteLength(content, "utf8"),
        kind: "bundle",
        filename: "b.tar.gz",
      });

      const read = await readArtifact({ pool: seeded.pool }, alice, seeded.projectId, outcome.artifact.id);
      expect(read.sha256).toBe(outcome.artifact.sha256);
      expect(read.byteSize).toBe(Buffer.byteLength(content, "utf8"));

      const byRun = await listArtifacts({ pool: seeded.pool }, alice, seeded.projectId, {
        runId: seeded.runId,
      });
      expect(byRun).toHaveLength(1);

      const byOrderReady = await listArtifacts({ pool: seeded.pool }, alice, seeded.projectId, {
        workOrderId: seeded.design.id,
        state: "ready",
      });
      expect(byOrderReady).toHaveLength(1);
    } finally {
      await seeded.cleanup();
    }
  });

  it("hides an artifact from another project", async () => {
    const seeded = await seed();
    try {
      const content = "x";
      const outcome = await ingestRunArtifact(runDeps(seeded), runnerA, bytes(content), {
        runId: seeded.runId,
        workerId: "worker-1",
        fence: seeded.fence,
        sha256: sha256Of(content),
        byteSize: 1,
        kind: "log",
        filename: "x.log",
      });

      const otherProject = await createProject(
        alice,
        { slug: "beta", name: "Beta", timeZone: "Europe/Berlin" },
        { pool: seeded.pool },
      );
      await expectApiError(
        readArtifact({ pool: seeded.pool }, alice, otherProject.id, outcome.artifact.id),
        "NOT_FOUND",
      );
    } finally {
      await seeded.cleanup();
    }
  });

  it("rejects a limit outside the allowed range", async () => {
    const seeded = await seed();
    try {
      await expectApiError(
        listArtifacts({ pool: seeded.pool }, alice, seeded.projectId, { limit: 1000 }),
        "VALIDATION_FAILED",
      );
    } finally {
      await seeded.cleanup();
    }
  });
});

describe("the table refuses what the code refuses", () => {
  it("refuses a run artifact without a run", async () => {
    const seeded = await seed();
    try {
      await expect(
        seeded.pool.query(
          `INSERT INTO artifacts (id, project_id, run_id, work_order_id, actor_id, uploaded_by,
             source, kind, filename, byte_size, sha256, storage_key, state)
           VALUES ($1,$2,NULL,$3,NULL,$4,'run','log','x.log',1,$5,'k','pending')`,
          ["00000000-0000-4000-8000-000000000001", seeded.projectId, seeded.design.id, alice.id, "a".repeat(64)],
        ),
      ).rejects.toThrow(/artifacts_run_source_complete/);
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses a human artifact that claims a run", async () => {
    const seeded = await seed();
    try {
      await expect(
        seeded.pool.query(
          `INSERT INTO artifacts (id, project_id, run_id, work_order_id, actor_id, uploaded_by,
             source, kind, filename, byte_size, sha256, storage_key, state)
           VALUES ($1,$2,$3,$4,$5,$5,'human','attachment','x.txt',1,$6,'k','pending')`,
          [
            "00000000-0000-4000-8000-000000000002",
            seeded.projectId,
            seeded.runId,
            seeded.design.id,
            alice.id,
            "a".repeat(64),
          ],
        ),
      ).rejects.toThrow(/artifacts_human_source_complete/);
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses ready without a timestamp and failed without a reason", async () => {
    const seeded = await seed();
    try {
      await expect(
        seeded.pool.query(
          `INSERT INTO artifacts (id, project_id, run_id, work_order_id, uploaded_by,
             source, kind, filename, byte_size, sha256, storage_key, state, ready_at)
           VALUES ($1,$2,$3,$4,$5,'run','log','x.log',1,$6,'k','ready',NULL)`,
          [
            "00000000-0000-4000-8000-000000000003",
            seeded.projectId,
            seeded.runId,
            seeded.design.id,
            alice.id,
            "a".repeat(64),
          ],
        ),
      ).rejects.toThrow(/artifacts_ready_consistent/);

      await expect(
        seeded.pool.query(
          `INSERT INTO artifacts (id, project_id, run_id, work_order_id, uploaded_by,
             source, kind, filename, byte_size, sha256, storage_key, state, failure_reason)
           VALUES ($1,$2,$3,$4,$5,'run','log','x.log',1,$6,'k','failed',NULL)`,
          [
            "00000000-0000-4000-8000-000000000004",
            seeded.projectId,
            seeded.runId,
            seeded.design.id,
            alice.id,
            "a".repeat(64),
          ],
        ),
      ).rejects.toThrow(/artifacts_failure_reason_required/);
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses a storage key that is absolute or climbs out", async () => {
    const seeded = await seed();
    try {
      for (const key of ["/etc/passwd", "a/../../b"]) {
        await expect(
          seeded.pool.query(
            `INSERT INTO artifacts (id, project_id, run_id, work_order_id, uploaded_by,
               source, kind, filename, byte_size, sha256, storage_key, state)
             VALUES ($1,$2,$3,$4,$5,'run','log','x.log',1,$6,$7,'pending')`,
            [
              "00000000-0000-4000-8000-000000000005",
              seeded.projectId,
              seeded.runId,
              seeded.design.id,
              alice.id,
              "a".repeat(64),
              key,
            ],
          ),
        ).rejects.toThrow(/artifacts_storage_key_relative/);
      }
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses a zero-byte artifact and a malformed hash", async () => {
    const seeded = await seed();
    try {
      await expect(
        seeded.pool.query(
          `INSERT INTO artifacts (id, project_id, run_id, work_order_id, uploaded_by,
             source, kind, filename, byte_size, sha256, storage_key, state)
           VALUES ($1,$2,$3,$4,$5,'run','log','x.log',0,$6,'k','pending')`,
          [
            "00000000-0000-4000-8000-000000000006",
            seeded.projectId,
            seeded.runId,
            seeded.design.id,
            alice.id,
            "a".repeat(64),
          ],
        ),
      ).rejects.toThrow(/artifacts_size_positive/);

      await expect(
        seeded.pool.query(
          `INSERT INTO artifacts (id, project_id, run_id, work_order_id, uploaded_by,
             source, kind, filename, byte_size, sha256, storage_key, state)
           VALUES ($1,$2,$3,$4,$5,'run','log','x.log',1,'NOTAHASH','k','pending')`,
          [
            "00000000-0000-4000-8000-000000000007",
            seeded.projectId,
            seeded.runId,
            seeded.design.id,
            alice.id,
          ],
        ),
      ).rejects.toThrow(/artifacts_sha_shape/);
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses two live rows for the same content in one run", async () => {
    const seeded = await seed();
    try {
      const content = "dedupe";
      const outcome = await ingestRunArtifact(runDeps(seeded), runnerA, bytes(content), {
        runId: seeded.runId,
        workerId: "worker-1",
        fence: seeded.fence,
        sha256: sha256Of(content),
        byteSize: Buffer.byteLength(content, "utf8"),
        kind: "log",
        filename: "x.log",
      });
      expect(outcome.artifact.state).toBe("ready");

      await expect(
        seeded.pool.query(
          `INSERT INTO artifacts (id, project_id, run_id, work_order_id, uploaded_by,
             source, kind, filename, byte_size, sha256, storage_key, state)
           VALUES ($1,$2,$3,$4,$5,'run','log','dup.log',1,$6,'other','pending')`,
          [
            "00000000-0000-4000-8000-000000000008",
            seeded.projectId,
            seeded.runId,
            seeded.design.id,
            alice.id,
            sha256Of(content),
          ],
        ),
      ).rejects.toThrow(/artifacts_run_identity/);
    } finally {
      await seeded.cleanup();
    }
  });
});

describe("reaping", () => {
  it("is exposed as a function the scheduler can call", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "rp-g09-sweep-"));
    const store = createLocalArtifactStore({ root });
    try {
      await writeFile(path.join(root, "staging-tmp"), "x");
      const dropped = await reapAbandonedStaging(
        store,
        new Date(Date.now() + STAGING_GRACE_MS + 60_000),
      );
      expect(dropped).toBe(0);
      expect((await stat(path.join(root, "staging-tmp"))).isFile()).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("artifact records carry what the download route needs", () => {
  it("keeps the filename as metadata only", async () => {
    const seeded = await seed();
    try {
      const content = "x";
      const outcome = await ingestRunArtifact(runDeps(seeded), runnerA, bytes(content), {
        runId: seeded.runId,
        workerId: "worker-1",
        fence: seeded.fence,
        sha256: sha256Of(content),
        byteSize: 1,
        kind: "screenshot",
        filename: "屏幕 截图.png",
        contentType: "image/png",
      });
      const artifact: ArtifactRecord = outcome.artifact;
      expect(artifact.filename).toBe("屏幕 截图.png");
      // 文件名不出现在受控路径里。
      expect(artifact.storageKey).not.toContain("截图");
      expect(artifact.contentType).toBe("image/png");
    } finally {
      await seeded.cleanup();
    }
  });
});
