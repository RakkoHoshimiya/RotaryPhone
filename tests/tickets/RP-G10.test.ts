import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, readFile as readMigration, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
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
  artifactStorageKey,
  createLocalArtifactStore,
  ingestRunArtifact,
  type ArtifactStore,
} from "@rotaryphone/api/artifacts/ingest";
import {
  ARTIFACT_DOWNLOAD_PERMISSION,
  DOWNLOADABLE_STATES,
  DOWNLOAD_FAILURES,
  FALLBACK_FILENAME,
  INLINE_SAFE_TYPES,
  asciiFallback,
  assertStorageKey,
  canDownload,
  contentDisposition,
  downloadArtifact,
  downloadHeaders,
  isInlineSafe,
  judgeDownload,
  sha256Of,
  type DownloadDeps,
  type DownloadDescriptor,
} from "@rotaryphone/api/artifacts/download";
import { capabilities } from "@rotaryphone/contracts";

/**
 * 制品下载的验收落在「握在手里的字节」上，所以这一组跑真 PostgreSQL **并且**
 * 跑真临时目录：拒收要拒在字节上，不能只拒在一个返回值里。
 *
 *  1. 只有 ready 且对象还在的制品可以下载——pending / failed 与「行还在、文件
 *     没了」各自有确定答案；
 *  2. 下载前重算摘要，不符就不发，而且**不修正台账**；
 *  3. 跨项目与目录越界一律答 404 或内部错误，绝不告诉对方「这个 id 是真的」；
 *  4. 响应头里没有内部路径，只有文件名、字节数、摘要。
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
      `RP-G10 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 6): Promise<{ pool: Pool }> {
  const schema = `rp_g10_${process.pid}_${schemaCounter++}`;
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
  design: WorkOrder;
  instance: HarnessInstanceView;
  runId: string;
  fence: string;
  store: ArtifactStore;
  root: string;
  cleanup: () => Promise<void>;
}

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
    probedAt: new Date("2023-11-30T10:00:00.000Z"),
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
      observedAt: new Date("2023-11-30T09:00:00.000Z"),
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

  // 直接推进到 running：这一跳属于 RP-Q04，本工单只关心「制品已经就绪」。
  await pool.query("UPDATE runs SET state = 'running' WHERE id = $1", [dispatched.runId]);

  const root = await mkdtemp(path.join(tmpdir(), "rp-g10-"));
  return {
    pool,
    projectId: project.id,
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

function toBuffer(content: string | Buffer): Buffer {
  return Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
}

async function* bytes(content: string | Buffer): AsyncIterable<Uint8Array> {
  const buffer = toBuffer(content);
  const halfway = Math.max(1, Math.floor(buffer.byteLength / 2));
  yield buffer.subarray(0, halfway);
  if (halfway < buffer.byteLength) yield buffer.subarray(halfway);
}

function runDeps(
  seeded: Seeded,
  options: { store?: ArtifactStore; now?: () => Date } = {},
): Parameters<typeof ingestRunArtifact>[0] {
  return {
    pool: seeded.pool,
    store: options.store ?? seeded.store,
    now: options.now ?? (() => at(10)),
  };
}

/** 上传一份制品并返回它的 id 与受控键。 */
async function upload(
  seeded: Seeded,
  content: string | Buffer,
  overrides: { kind?: "report" | "log" | "patch"; filename?: string; contentType?: string } = {},
): Promise<{ artifactId: string; storageKey: string; sha256: string; byteSize: number }> {
  const outcome = await ingestRunArtifact(runDeps(seeded), runnerA, bytes(content), {
    runId: seeded.runId,
    workerId: "worker-1",
    fence: seeded.fence,
    sha256: sha256Of(toBuffer(content)),
    byteSize: toBuffer(content).byteLength,
    kind: overrides.kind ?? "report",
    filename: overrides.filename ?? "报告.md",
    contentType: overrides.contentType ?? "text/markdown",
  });
  const rows = await seeded.pool.query<{ storage_key: string; sha256: string; byte_size: string }>(
    "SELECT storage_key, sha256, byte_size::text AS byte_size FROM artifacts WHERE id = $1",
    [outcome.artifact.id],
  );
  const row = rows.rows[0];
  if (row === undefined) throw new Error("uploaded artifact vanished");
  return {
    artifactId: outcome.artifact.id,
    storageKey: row.storage_key,
    sha256: row.sha256,
    byteSize: Number(row.byte_size),
  };
}

function downloadDeps(seeded: Seeded, store: ArtifactStore = seeded.store): DownloadDeps {
  return { pool: seeded.pool, store };
}

async function collect(stream: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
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

function countingStore(store: ArtifactStore): { store: ArtifactStore; opens: () => number } {
  let opens = 0;
  const wrapped: ArtifactStore = {
    stage: (stream, maxBytes) => store.stage(stream, maxBytes),
    promote: (stagingKey, finalKey) => store.promote(stagingKey, finalKey),
    discard: (stagingKey) => store.discard(stagingKey),
    exists: (finalKey) => store.exists(finalKey),
    open: (finalKey) => {
      opens += 1;
      return store.open(finalKey);
    },
    reapStaging: (olderThanMs, now) => store.reapStaging(olderThanMs, now),
  };
  return { store: wrapped, opens: () => opens };
}

async function artifactRow(
  pool: Pool,
  artifactId: string,
): Promise<{ state: string; sha256: string; storage_key: string; ready_at: Date | null }> {
  const rows = await pool.query<{
    state: string;
    sha256: string;
    storage_key: string;
    ready_at: Date | null;
  }>("SELECT state, sha256, storage_key, ready_at FROM artifacts WHERE id = $1", [artifactId]);
  const row = rows.rows[0];
  if (row === undefined) throw new Error(`artifact ${artifactId} vanished`);
  return row;
}

function header(headers: Record<string, string>, name: string): string {
  const value = headers[name];
  if (value === undefined) throw new Error(`missing header ${name}`);
  return value;
}

function descriptor(overrides: Partial<DownloadDescriptor> = {}): DownloadDescriptor {
  return {
    artifactId: "11111111-1111-4111-8111-111111111111",
    projectId: "22222222-2222-4222-8222-222222222222",
    runId: null,
    workOrderId: "33333333-3333-4333-8333-333333333333",
    kind: "report",
    filename: "报告.md",
    byteSize: 128,
    sha256: "e".repeat(64),
    contentType: "text/markdown",
    readyAt: "2026-11-30T12:00:10.000Z",
    ...overrides,
  };
}

/* ================================================================== */

describe("vocabulary", () => {
  it("asks for the same permission that reading artifacts asks for", () => {
    expect(ARTIFACT_DOWNLOAD_PERMISSION).toBe("workOrder.read");
  });

  it("names every way a download can be refused", () => {
    expect(DOWNLOAD_FAILURES).toEqual([
      "not-ready",
      "missing-object",
      "hash-mismatch",
      "size-mismatch",
      "bad-storage-key",
    ]);
  });

  it("downloads nothing but ready artifacts", () => {
    expect(DOWNLOADABLE_STATES).toEqual(["ready"]);
  });

  it("keeps a short list of types it is willing to render inline", () => {
    expect(INLINE_SAFE_TYPES).toEqual(["image/png", "image/jpeg", "image/webp", "text/plain"]);
  });

  it("refuses to render anything outside that list", () => {
    expect(isInlineSafe("text/plain")).toBe(true);
    expect(isInlineSafe("image/png")).toBe(true);
    expect(isInlineSafe("text/html")).toBe(false);
    expect(isInlineSafe("text/markdown")).toBe(false);
    expect(isInlineSafe("application/octet-stream")).toBe(false);
    expect(isInlineSafe("IMAGE/PNG")).toBe(true);
  });

  it("has a fallback name for artifacts that arrived without one", () => {
    expect(FALLBACK_FILENAME).toBe("artifact.bin");
  });
});

describe("judging a download", () => {
  const base = {
    state: "ready",
    objectExists: true,
    declaredSha256: "a".repeat(64),
    actualSha256: "a".repeat(64),
    declaredByteSize: 12,
    actualByteSize: 12,
  };

  it("lets a ready artifact with a matching object through", () => {
    expect(judgeDownload(base)).toEqual({ kind: "ok" });
  });

  it("treats a half-written artifact as not ready", () => {
    for (const state of ["pending", "failed"]) {
      const verdict = judgeDownload({ ...base, state });
      expect(verdict.kind).toBe("refused");
      if (verdict.kind === "refused") expect(verdict.reason).toBe("not-ready");
    }
  });

  it("reports a ledger row whose object is gone as missing, not as unauthorised", () => {
    const verdict = judgeDownload({ ...base, objectExists: false });
    expect(verdict.kind).toBe("refused");
    if (verdict.kind === "refused") expect(verdict.reason).toBe("missing-object");
  });

  it("checks the state before it looks at the object", () => {
    // 一份 pending 的制品不该顺便泄漏「磁盘上有没有它的文件」。
    const verdict = judgeDownload({ ...base, state: "pending", objectExists: false });
    expect(verdict.kind).toBe("refused");
    if (verdict.kind === "refused") expect(verdict.reason).toBe("not-ready");
  });

  it("refuses bytes whose digest does not match the ledger", () => {
    const verdict = judgeDownload({ ...base, actualSha256: "b".repeat(64) });
    expect(verdict.kind).toBe("refused");
    if (verdict.kind === "refused") {
      expect(verdict.reason).toBe("hash-mismatch");
      expect(verdict.detail).toContain("a".repeat(64));
      expect(verdict.detail).toContain("b".repeat(64));
    }
  });

  it("refuses bytes whose length does not match the ledger", () => {
    const verdict = judgeDownload({ ...base, actualByteSize: 11 });
    expect(verdict.kind).toBe("refused");
    if (verdict.kind === "refused") expect(verdict.reason).toBe("size-mismatch");
  });

  it("skips the digest comparison when it was not measured", () => {
    expect(judgeDownload({ ...base, actualSha256: null, actualByteSize: null })).toEqual({
      kind: "ok",
    });
  });
});

describe("a storage key we are willing to trust", () => {
  it("accepts the keys the ingest module builds", () => {
    const key = artifactStorageKey({
      projectId: "11111111-1111-4111-8111-111111111111",
      runId: "22222222-2222-4222-8222-222222222222",
      workOrderId: "33333333-3333-4333-8333-333333333333",
      sha256: "d".repeat(64),
    });
    expect(assertStorageKey(key)).toBe(key);
    expect(assertStorageKey(key).split("/").every((segment) => segment !== "..")).toBe(true);
  });

  it("refuses an absolute path", () => {
    expect(() => assertStorageKey("/etc/passwd")).toThrow(/不是相对路径/);
  });

  it("refuses a key that climbs out of the root", () => {
    expect(() => assertStorageKey("a/../../etc/passwd")).toThrow(/空段|`\.\.`/);
    expect(() => assertStorageKey("../secrets")).toThrow(/空段|`\.\.`/);
  });

  it("refuses a key with an empty segment", () => {
    expect(() => assertStorageKey("a//b")).toThrow(/空段|`\.\.`/);
    expect(() => assertStorageKey("a/./b")).toThrow(/空段|`\.\.`/);
  });

  it("refuses backslashes and blanks", () => {
    expect(() => assertStorageKey("a\\b")).toThrow(/反斜杠/);
    expect(() => assertStorageKey("   ")).toThrow(/为空/);
    expect(() => assertStorageKey(undefined)).toThrow(/为空/);
  });

  it("reports these as an internal problem, not a client mistake", () => {
    try {
      assertStorageKey("/etc/passwd");
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).code).toBe("INTERNAL");
      expect((error as ApiError).details).toMatchObject({ reason: "bad-storage-key" });
    }
  });
});

describe("the filename header", () => {
  it("keeps ASCII names as they are", () => {
    expect(asciiFallback("run.log")).toBe("run.log");
    expect(asciiFallback("change.patch")).toBe("change.patch");
  });

  it("replaces everything a header cannot carry", () => {
    expect(asciiFallback("报告.md")).toBe("__.md");
    expect(asciiFallback('a"b.md')).toBe("a_b.md");
    expect(asciiFallback("a\\b.md")).toBe("a_b.md");
    expect(asciiFallback("a\u0000b.md")).toBe("a_b.md");
    expect(asciiFallback("a\nb.md")).toBe("a_b.md");
  });

  it("falls back when nothing survives", () => {
    expect(asciiFallback("报告")).toBe("__");
    expect(asciiFallback("")).toBe(FALLBACK_FILENAME);
    expect(asciiFallback("   ")).toBe(FALLBACK_FILENAME);
  });

  it("gives both an ASCII name and the real one", () => {
    const header = contentDisposition("报告.md");
    expect(header.startsWith("attachment; ")).toBe(true);
    expect(header).toContain('filename="__.md"');
    expect(header).toContain(`filename*=UTF-8''${encodeURIComponent("报告.md")}`);
  });

  it("switches between attachment and inline", () => {
    expect(contentDisposition("a.txt", false).startsWith("attachment; ")).toBe(true);
    expect(contentDisposition("a.txt", true).startsWith("inline; ")).toBe(true);
  });
});

describe("response headers", () => {
  it("describes the bytes without naming the storage key", () => {
    const headers = downloadHeaders({ descriptor: descriptor() });
    expect(header(headers, "content-type")).toBe("text/markdown");
    expect(header(headers, "content-length")).toBe("128");
    expect(header(headers, "x-artifact-sha256")).toBe("e".repeat(64));
    expect(Object.keys(headers).some((name) => name.includes("storage"))).toBe(false);
    expect(JSON.stringify(headers)).not.toContain("storage");
  });

  it("never emits a header value that would break the response line", () => {
    // 含 CR/LF 的 contentType 会让 node 抛 ERR_INVALID_CHAR，把下载变成 500；
    // 严格说还可能是响应头注入。入口已经校验，这里是最后一道兜底。
    for (const contentType of [
      "text/plain;a=b\r\nc=d",
      "text/plain\n",
      "text/plain\u2028x",
      "text/plain\u0000",
    ]) {
      const headers = downloadHeaders({ descriptor: descriptor({ contentType }) });
      expect(header(headers, "content-type"), JSON.stringify(contentType)).toBe(
        "application/octet-stream",
      );
    }
    // 合法值不受影响。
    expect(
      header(downloadHeaders({ descriptor: descriptor({ contentType: "text/plain; charset=utf-8" }) }), "content-type"),
    ).toBe("text/plain; charset=utf-8");
  });

  it("never lets a cached copy outlive the permission check", () => {
    const headers = downloadHeaders({ descriptor: descriptor() });
    expect(header(headers, "cache-control")).toBe("private, no-store");
    expect(header(headers, "x-content-type-options")).toBe("nosniff");
  });

  it("only renders inline what the whitelist allows", () => {
    const safe = downloadHeaders({
      descriptor: descriptor({ filename: "a.txt", contentType: "text/plain" }),
      inline: true,
    });
    expect(header(safe, "content-disposition").startsWith("inline")).toBe(true);

    const unsafe = downloadHeaders({
      descriptor: descriptor({ filename: "a.md", contentType: "text/markdown" }),
      inline: true,
    });
    expect(header(unsafe, "content-disposition").startsWith("attachment")).toBe(true);
  });

  it("defaults to attachment", () => {
    const headers = downloadHeaders({ descriptor: descriptor({ contentType: "image/png" }) });
    expect(header(headers, "content-disposition").startsWith("attachment")).toBe(true);
  });
});

describe("digesting bytes", () => {
  it("agrees with the platform hash", () => {
    const body = Buffer.from("hello 世界", "utf8");
    expect(sha256Of(body)).toBe(createHash("sha256").update(body).digest("hex"));
  });
});

describe("downloading a ready artifact", () => {
  it("hands back exactly the bytes that were stored", async () => {
    const seeded = await seed();
    const content = "# 报告\n\n一切正常。\n";
    const uploaded = await upload(seeded, content);

    const download = await downloadArtifact(
      downloadDeps(seeded),
      bob,
      seeded.projectId,
      uploaded.artifactId,
    );
    const body = await collect(download.open());
    expect(body.toString("utf8")).toBe(content);
    expect(download.verifiedSha256).toBe(uploaded.sha256);
    await seeded.cleanup();
  });

  it("describes the artifact without leaking where it lives", async () => {
    const seeded = await seed();
    const uploaded = await upload(seeded, "内容");

    const download = await downloadArtifact(
      downloadDeps(seeded),
      alice,
      seeded.projectId,
      uploaded.artifactId,
    );
    expect(download.descriptor.artifactId).toBe(uploaded.artifactId);
    expect(download.descriptor.byteSize).toBe(uploaded.byteSize);
    expect(download.descriptor.sha256).toBe(uploaded.sha256);
    expect(download.descriptor.filename).toBe("报告.md");
    expect(download.descriptor.runId).toBe(seeded.runId);
    expect(JSON.stringify(download.descriptor)).not.toContain(uploaded.storageKey);
    await seeded.cleanup();
  });

  it("opens a fresh stream each time it is asked", async () => {
    const seeded = await seed();
    const uploaded = await upload(seeded, "两次");

    const download = await downloadArtifact(
      downloadDeps(seeded),
      alice,
      seeded.projectId,
      uploaded.artifactId,
    );
    expect((await collect(download.open())).toString("utf8")).toBe("两次");
    expect((await collect(download.open())).toString("utf8")).toBe("两次");
    await seeded.cleanup();
  });

  it("reads the object once to verify and not again to serve", async () => {
    const seeded = await seed();
    const uploaded = await upload(seeded, "只读一遍");
    const counter = countingStore(seeded.store);

    const download = await downloadArtifact(
      downloadDeps(seeded, counter.store),
      alice,
      seeded.projectId,
      uploaded.artifactId,
    );
    expect(counter.opens()).toBe(1);
    const served = await collect(download.open());
    // 校验时已经读过一遍，服务时不该再读一次。这条用例的名字一直写的是
    // 「读一次、不再为服务读第二次」，但此前断言的是 `opens() === 2` ——
    // 把双读固化成了预期。
    expect(counter.opens()).toBe(1);
    // 而且交出去的字节必须与校验过的那份完全一致。
    expect(served.equals(toBuffer("只读一遍"))).toBe(true);
    await seeded.cleanup();
  });

  it("skips the verification read when asked", async () => {
    const seeded = await seed();
    const uploaded = await upload(seeded, "不验证");
    const counter = countingStore(seeded.store);

    const download = await downloadArtifact(
      downloadDeps(seeded, counter.store),
      alice,
      seeded.projectId,
      uploaded.artifactId,
      { verify: false },
    );
    expect(counter.opens()).toBe(0);
    expect(download.verifiedSha256).toBe(uploaded.sha256);
    await collect(download.open());
    expect(counter.opens()).toBe(1);
    await seeded.cleanup();
  });

  it("serves a binary artifact byte for byte", async () => {
    const seeded = await seed();
    const content = Buffer.from([0x00, 0xff, 0x10, 0x80, 0x7f, 0x00]);
    const uploaded = await upload(seeded, content, {
      kind: "patch",
      filename: "change.patch",
      contentType: "application/octet-stream",
    });

    const download = await downloadArtifact(
      downloadDeps(seeded),
      alice,
      seeded.projectId,
      uploaded.artifactId,
    );
    const body = await collect(download.open());
    expect(Buffer.compare(body, content)).toBe(0);
    await seeded.cleanup();
  });
});

describe("artifacts that are not downloadable yet", () => {
  it("refuses a pending artifact with a conflict", async () => {
    const seeded = await seed();
    const uploaded = await upload(seeded, "还在写");
    await seeded.pool.query(
      "UPDATE artifacts SET state = 'pending', ready_at = NULL WHERE id = $1",
      [uploaded.artifactId],
    );

    const error = await expectApiError(
      downloadArtifact(downloadDeps(seeded), alice, seeded.projectId, uploaded.artifactId),
      "CONFLICT",
    );
    expect(error.details).toMatchObject({ reason: "not-ready", state: "pending" });
    await seeded.cleanup();
  });

  it("refuses a failed artifact the same way", async () => {
    const seeded = await seed();
    const uploaded = await upload(seeded, "坏掉的上传");
    await seeded.pool.query(
      "UPDATE artifacts SET state = 'failed', ready_at = NULL, failure_reason = 'bad-hash' WHERE id = $1",
      [uploaded.artifactId],
    );

    const error = await expectApiError(
      downloadArtifact(downloadDeps(seeded), alice, seeded.projectId, uploaded.artifactId),
      "CONFLICT",
    );
    expect(error.details).toMatchObject({ reason: "not-ready" });
    await seeded.cleanup();
  });

  it("refuses a pending artifact by state, without telling whether its object exists", async () => {
    // 状态检查必须排在「文件在不在」之前。
    //
    // 反过来的话，pending 制品的响应会随磁盘状态变化：文件还在是 `not-ready`，
    // 文件没了是 `missing-object` —— 把两件事放在一起看，就能从错误码反推
    // 上传进度。文件头第 2 条写的就是「state 在前、exists 在后」。
    const seeded = await seed();
    const uploaded = await upload(seeded, "半成品");
    await seeded.pool.query(
      "UPDATE artifacts SET state = 'pending', ready_at = NULL WHERE id = $1",
      [uploaded.artifactId],
    );
    // 两种情况都必须给同一个答案。
    for (const removeObject of [false, true]) {
      if (removeObject) await rm(path.join(seeded.root, uploaded.storageKey), { force: true });
      const error = await expectApiError(
        downloadArtifact(downloadDeps(seeded), alice, seeded.projectId, uploaded.artifactId),
        "CONFLICT",
      );
      expect(error.details, `removeObject=${removeObject}`).toMatchObject({ reason: "not-ready" });
    }
    await seeded.cleanup();
  });

  it("answers 404, not a conflict, when the object vanished from a ready row", async () => {
    const seeded = await seed();
    const uploaded = await upload(seeded, "文件被清理了");
    await rm(path.join(seeded.root, uploaded.storageKey), { force: true });

    const error = await expectApiError(
      downloadArtifact(downloadDeps(seeded), alice, seeded.projectId, uploaded.artifactId),
      "NOT_FOUND",
    );
    expect(error.details).toMatchObject({ reason: "missing-object" });
    await seeded.cleanup();
  });

  it("reads through the key the ingest module wrote, not one it rebuilt", async () => {
    const seeded = await seed();
    const uploaded = await upload(seeded, "会回来的");

    const workOrderId = seeded.design.id;
    const key = artifactStorageKey({
      projectId: seeded.projectId,
      runId: seeded.runId,
      workOrderId,
      sha256: uploaded.sha256,
    });
    expect(key).toBe(uploaded.storageKey);

    const download = await downloadArtifact(
      downloadDeps(seeded),
      alice,
      seeded.projectId,
      uploaded.artifactId,
    );
    expect((await collect(download.open())).toString("utf8")).toBe("会回来的");
    await seeded.cleanup();
  });
});

describe("bytes that no longer match the ledger", () => {
  it("refuses a file whose content changed", async () => {
    const seeded = await seed();
    const uploaded = await upload(seeded, "原始内容");
    const file = path.join(seeded.root, uploaded.storageKey);
    await rm(file, { force: true });
    // 同长度、不同内容：这样长度对得上，只有摘要能发现。
    await writeBytes(file, Buffer.from("被改内容"));

    const error = await expectApiError(
      downloadArtifact(downloadDeps(seeded), alice, seeded.projectId, uploaded.artifactId),
      "INTERNAL",
    );
    expect(error.details).toMatchObject({ reason: "hash-mismatch" });
    await seeded.cleanup();
  });

  it("says both digests so an operator can see what happened", async () => {
    const seeded = await seed();
    const uploaded = await upload(seeded, "原始内容");
    const file = path.join(seeded.root, uploaded.storageKey);
    await rm(file, { force: true });
    await writeBytes(file, Buffer.from("被改内容"));

    const error = await expectApiError(
      downloadArtifact(downloadDeps(seeded), alice, seeded.projectId, uploaded.artifactId),
      "INTERNAL",
    );
    expect(error.message).toContain(uploaded.sha256);
    expect(error.message).toContain(sha256Of(Buffer.from("被改内容", "utf8")));
    await seeded.cleanup();
  });

  it("leaves the ledger alone when it refuses", async () => {
    const seeded = await seed();
    const uploaded = await upload(seeded, "原始内容");
    const file = path.join(seeded.root, uploaded.storageKey);
    await rm(file, { force: true });
    await writeBytes(file, Buffer.from("被改内容"));

    const before = await artifactRow(seeded.pool, uploaded.artifactId);
    await expectApiError(
      downloadArtifact(downloadDeps(seeded), alice, seeded.projectId, uploaded.artifactId),
      "INTERNAL",
    );
    const after = await artifactRow(seeded.pool, uploaded.artifactId);
    expect(after.sha256).toBe(before.sha256);
    expect(after.state).toBe(before.state);
    expect(after.ready_at?.toISOString()).toBe(before.ready_at?.toISOString());
    await seeded.cleanup();
  });

  it("refuses a truncated file as a mismatch rather than serving half of it", async () => {
    const seeded = await seed();
    const uploaded = await upload(seeded, "这是一段足够长的内容用来截断");
    const file = path.join(seeded.root, uploaded.storageKey);
    const full = await readBytes(file);
    await rm(file, { force: true });
    await writeBytes(file, full.subarray(0, 4));

    const error = await expectApiError(
      downloadArtifact(downloadDeps(seeded), alice, seeded.projectId, uploaded.artifactId),
      "INTERNAL",
    );
    expect(error.details).toMatchObject({ reason: "hash-mismatch" });
    await seeded.cleanup();
  });

  it("refuses when the ledger's digest is not a digest", async () => {
    const seeded = await seed();
    const uploaded = await upload(seeded, "摘要被写坏了");
    // 正常写入是拦得住的（`artifacts_sha_shape`）。这里要测的是「万一它真被
    // 写坏了」时下载会不会照样把字节发出去，所以先把那道检查卸掉。
    await seeded.pool.query("ALTER TABLE artifacts DROP CONSTRAINT artifacts_sha_shape");
    await seeded.pool.query("UPDATE artifacts SET sha256 = $2 WHERE id = $1", [
      uploaded.artifactId,
      "not-a-digest",
    ]);

    const error = await expectApiError(
      downloadArtifact(downloadDeps(seeded), alice, seeded.projectId, uploaded.artifactId),
      "INTERNAL",
    );
    expect(error.message).toContain("摘要形状不对");
    await seeded.cleanup();
  });
});

describe("who may download", () => {
  it("lets a project author download", async () => {
    const seeded = await seed();
    const uploaded = await upload(seeded, "给 bob 的");
    const download = await downloadArtifact(
      downloadDeps(seeded),
      bob,
      seeded.projectId,
      uploaded.artifactId,
    );
    expect((await collect(download.open())).toString("utf8")).toBe("给 bob 的");
    await seeded.cleanup();
  });

  it("answers 404 to someone outside the project", async () => {
    const seeded = await seed();
    const uploaded = await upload(seeded, "外人看不到");
    await expectApiError(
      downloadArtifact(downloadDeps(seeded), dave, seeded.projectId, uploaded.artifactId),
      "NOT_FOUND",
    );
    await seeded.cleanup();
  });

  it("gives the same answer for an outsider as for a missing artifact", async () => {
    const seeded = await seed();
    const uploaded = await upload(seeded, "存在性");
    const outsider = await expectApiError(
      downloadArtifact(downloadDeps(seeded), dave, seeded.projectId, uploaded.artifactId),
      "NOT_FOUND",
    );
    const absent = await expectApiError(
      downloadArtifact(
        downloadDeps(seeded),
        alice,
        seeded.projectId,
        "99999999-9999-4999-8999-999999999999",
      ),
      "NOT_FOUND",
    );
    // 两句话不同——一句说项目、一句说制品——但都在「不存在或无权访问」这个
    // 说法里，读完都得不到「这个 id 是真的」。
    expect(outsider.message).toContain("不存在或无权访问");
    expect(absent.message).toContain("不存在或无权访问");
    expect(outsider.code).toBe(absent.code);
    await seeded.cleanup();
  });

  it("answers 404 to a coordinator that is not a member", async () => {
    const seeded = await seed();
    const uploaded = await upload(seeded, "协调进程");
    await expectApiError(
      downloadArtifact(downloadDeps(seeded), coordinator, seeded.projectId, uploaded.artifactId),
      "NOT_FOUND",
    );
    await seeded.cleanup();
  });

  it("refuses an artifact that belongs to another project", async () => {
    const seeded = await seed();
    const other = await createProject(
      dave,
      { slug: "beta", name: "Beta", timeZone: "Asia/Shanghai" },
      { pool: seeded.pool },
    );
    const otherFeature = await createFeature({ pool: seeded.pool }, dave, other.id, {
      title: "Beta 功能",
      ownerId: dave.id,
      summary: "",
    });
    const otherOrder = await createWorkOrder({ pool: seeded.pool }, dave, other.id, {
      type: "design",
      title: "另一张单",
      goal: "目标",
      scope: "范围",
      deliverables: ["交付物"],
      criteria: ["标准"],
      featureId: otherFeature.id,
      commandKey: "wo-beta",
    });

    // 直接写一行台账：这一组要测的是「跨项目读不到」，不是「人工附件怎么上传」。
    const inserted = await seeded.pool.query<{ id: string }>(
      `INSERT INTO artifacts
         (id, project_id, run_id, work_order_id, actor_id, uploaded_by, source, kind,
          filename, byte_size, sha256, content_type, storage_key, state, ready_at)
       VALUES (gen_random_uuid(), $1, NULL, $2, $3, $3, 'human', 'attachment',
               'beta.txt', 3, $4, 'text/plain', $5, 'ready', now())
       RETURNING id`,
      [other.id, otherOrder.id, dave.id, "f".repeat(64), `${other.id}/human-${otherOrder.id}/${"f".repeat(64)}`],
    );
    const betaId = inserted.rows[0]?.id;
    expect(betaId).toBeDefined();

    // alice 是 alpha 的管理员，但对 beta 什么都不是。
    await expectApiError(
      downloadArtifact(downloadDeps(seeded), alice, other.id, betaId as string),
      "NOT_FOUND",
    );
    // 换成 alice 用 alpha 的路径去拿 beta 的制品，也一样。
    await expectApiError(
      downloadArtifact(downloadDeps(seeded), alice, seeded.projectId, betaId as string),
      "NOT_FOUND",
    );
    await seeded.cleanup();
  });

  it("rejects a malformed artifact id before it touches the database", async () => {
    const seeded = await seed();
    const error = await expectApiError(
      downloadArtifact(downloadDeps(seeded), alice, seeded.projectId, "not-a-uuid"),
      "VALIDATION_FAILED",
    );
    expect(error.details).toMatchObject({ field: "artifactId" });
    await seeded.cleanup();
  });
});

describe("the download button's availability", () => {
  it("says yes for a ready artifact", async () => {
    const seeded = await seed();
    const uploaded = await upload(seeded, "可下载");
    const answer = await canDownload(downloadDeps(seeded), alice, seeded.projectId, uploaded.artifactId);
    expect(answer).toEqual({ downloadable: true, reason: null });
    await seeded.cleanup();
  });

  it("says no for a pending artifact without touching the disk", async () => {
    const seeded = await seed();
    const uploaded = await upload(seeded, "还没好");
    await seeded.pool.query(
      "UPDATE artifacts SET state = 'pending', ready_at = NULL WHERE id = $1",
      [uploaded.artifactId],
    );
    const counter = countingStore(seeded.store);
    const answer = await canDownload(
      downloadDeps(seeded, counter.store),
      alice,
      seeded.projectId,
      uploaded.artifactId,
    );
    expect(answer).toEqual({ downloadable: false, reason: "not-ready" });
    expect(counter.opens()).toBe(0);
    await seeded.cleanup();
  });

  it("still says yes when the object is gone, because that is a click-time question", async () => {
    const seeded = await seed();
    const uploaded = await upload(seeded, "点下去才知道");
    await rm(path.join(seeded.root, uploaded.storageKey), { force: true });
    const answer = await canDownload(downloadDeps(seeded), alice, seeded.projectId, uploaded.artifactId);
    expect(answer).toEqual({ downloadable: true, reason: null });
    await seeded.cleanup();
  });

  it("reports unknown artifacts as simply unavailable", async () => {
    const seeded = await seed();
    const answer = await canDownload(
      downloadDeps(seeded),
      alice,
      seeded.projectId,
      "99999999-9999-4999-8999-999999999999",
    );
    expect(answer).toEqual({ downloadable: false, reason: null });
    await seeded.cleanup();
  });

  it("asks the same permission the download asks", async () => {
    const seeded = await seed();
    const uploaded = await upload(seeded, "外人");
    await expectApiError(
      canDownload(downloadDeps(seeded), dave, seeded.projectId, uploaded.artifactId),
      "NOT_FOUND",
    );
    await seeded.cleanup();
  });
});

/* ------------------------------------------------------------------ */

async function writeBytes(file: string, content: Uint8Array): Promise<void> {
  const { writeFile } = await import("node:fs/promises");
  await writeFile(file, content);
}

async function readBytes(file: string): Promise<Buffer> {
  const { readFile } = await import("node:fs/promises");
  return readFile(file);
}
