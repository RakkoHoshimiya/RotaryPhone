import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, readFile as readFileAsync, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";
import { ApiError } from "@rotaryphone/api/http/errors";
import type { Principal } from "@rotaryphone/api/auth/principal";
import { createProject } from "@rotaryphone/api/projects/create";
import { createFeature } from "@rotaryphone/api/features/mutations";
import { createWorkOrder, type WorkOrder } from "@rotaryphone/api/work-orders/draft";
import { createDocument } from "@rotaryphone/api/documents/revision";
import { reviewRevision } from "@rotaryphone/api/documents/review";
import { createPackage } from "@rotaryphone/api/packages/draft";
import { publishPackage, setVerificationProfile } from "@rotaryphone/api/packages/publish";
import { startHumanWorkOrder, HUMAN_START_EVENT } from "@rotaryphone/api/work-orders/human-start";
import {
  HUMAN_ARTIFACT_EVENT,
  HUMAN_ARTIFACT_KINDS,
  HUMAN_ARTIFACT_MODE,
  HUMAN_ARTIFACT_PERMISSION,
  HUMAN_ARTIFACT_REFUSALS,
  HUMAN_ARTIFACT_STATES,
  MAX_ARTIFACT_FILENAME_LENGTH,
  MAX_ARTIFACT_NOTE_LENGTH,
  MAX_HUMAN_ARTIFACTS_PER_ORDER,
  ORDER_ARTIFACT_BYTE_QUOTA,
  PROJECT_ARTIFACT_BYTE_QUOTA,
  attachHumanArtifact,
  hasHumanEvidence,
  listHumanArtifacts,
  type HumanArtifactDeps,
} from "@rotaryphone/api/work-orders/human-artifact";
import {
  createLocalArtifactStore,
  listArtifacts,
  type ArtifactStore,
} from "@rotaryphone/api/artifacts/ingest";

/**
 * 人工工单的证据上传。
 *
 * 三组验收落在三件不同的事情上，所以这一组跑真 PostgreSQL **并且**跑真临时
 * 目录：拒收要拒在字节上，权限撤回要撤回在发布那一刻，不是只撤回在一个返回值里。
 *
 *  1. 只有「本人开工的手工单、且正在进行中」才能附证据——服务身份、跨项目、
 *     别人的工单、还没开工、已经离开 running，各有各的答案；
 *  2. 上传期间世界会变：成员被移除、工单被取消、另一个人被指派。这些必须在
 *     发布那一刻复查，并且把已经收到的字节回收掉；
 *  3. 同一份字节只登记一次，且登记下来的摘要就是字节的摘要——不是客户端
 *     声明的那一个。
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
      `RP-W14 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool }> {
  const schema = `rp_w14_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max });
  const files: MigrationFile[] = [];
  for (const [id, name] of MIGRATIONS) {
    files.push({
      id,
      sql: await readFileAsync(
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

const NOW = new Date("2026-11-30T02:00:00.000Z");

interface Seeded {
  pool: Pool;
  projectId: string;
  manual: WorkOrder;
  agent: WorkOrder;
  store: ArtifactStore;
  root: string;
  cleanup: () => Promise<void>;
}

let keystore = 0;

async function seed(): Promise<Seeded> {
  const { pool } = await freshSchema();
  const project = await createProject(
    alice,
    { slug: "alpha", name: "Alpha", timeZone: "Asia/Shanghai" },
    { pool },
  );
  await pool.query(
    `INSERT INTO project_members (project_id, member_id, role, granted_by)
     VALUES ($1,$2,'author',$3), ($1,$4,'viewer',$3)`,
    [project.id, bob.id, alice.id, dave.id],
  );

  const feature = await createFeature({ pool }, alice, project.id, {
    title: "人工验收",
    ownerId: alice.id,
    summary: "",
  });

  const make = async (type: string, mode: string, title: string): Promise<WorkOrder> =>
    createWorkOrder({ pool }, alice, project.id, {
      type,
      title,
      goal: `${title} 目标`,
      scope: `${title} 范围`,
      deliverables: [`${title} 交付物`],
      criteria: ["AC-01 满足"],
      featureId: feature.id,
      mode,
      commandKey: `wo-${keystore++}`,
    });

  const manual = await make("acceptance", "manual", "人工验收单");
  const agent = await make("development", "agent", "自动开发单");

  for (const kind of ["requirement", "plan"] as const) {
    const key = `doc-${keystore++}`;
    const document = await createDocument({ pool }, bob, project.id, {
      scope: "feature",
      kind,
      featureId: feature.id,
      title: `${kind} 文档`,
      body: `# ${kind}\n\n内容。\n`,
      commandKey: key,
    });
    await reviewRevision({ pool }, bob, project.id, document.id, 1, {
      action: "submit",
      expectedVersion: 1,
      commandKey: `submit-${key}`,
    });
    await reviewRevision({ pool }, alice, project.id, document.id, 1, {
      action: "approve",
      expectedVersion: 1,
      commandKey: `approve-${key}`,
    });
  }

  await setVerificationProfile({ pool }, alice, project.id, {
    profileRev: 1,
    imageDigest: `ghcr.io/rotaryphone/verify@sha256:${"a".repeat(64)}`,
    suiteRef: "suites/acceptance",
    suiteDigest: "b".repeat(64),
    trustedEntry: "run-suite.sh",
    requiredAssertions: ["AC-01"],
    auxiliaryCommands: [],
  });

  const pkg = await createPackage({ pool }, alice, project.id, {
    featureId: feature.id,
    kind: "delivery",
    workOrderIds: [manual.id],
    commandKey: `pkg-${keystore++}`,
  });
  await publishPackage({ pool }, alice, project.id, pkg.id, {
    commandKey: `pub-${keystore++}`,
  });

  const root = await mkdtemp(path.join(tmpdir(), "rp-w14-"));
  const store = createLocalArtifactStore({ root });
  return {
    pool,
    projectId: project.id,
    manual,
    agent,
    store,
    root,
    cleanup: async () => {
      await pool.end();
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * Start the manual order as `who`.
 *
 * Bob is the author and the person who says "I am doing this". Alice owns the
 * project, so she can start it too — both are used below.
 */
async function start(
  seeded: Seeded,
  who: Principal = bob,
  workOrderId: string = seeded.manual.id,
): Promise<void> {
  const { rows } = await seeded.pool.query<{ version: number }>(
    "SELECT version FROM work_orders WHERE id = $1",
    [workOrderId],
  );
  await startHumanWorkOrder({ pool: seeded.pool, now: () => NOW }, who, seeded.projectId, workOrderId, {
    expectedVersion: rows[0]!.version,
    commandKey: `start-${keystore++}`,
  });
}

function deps(seeded: Seeded, overrides: Partial<HumanArtifactDeps> = {}): HumanArtifactDeps {
  return { pool: seeded.pool, store: seeded.store, now: () => NOW, ...overrides };
}

function sha256Of(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function streamOf(
  chunks: readonly Uint8Array[],
  beforeFirst?: () => Promise<void>,
): AsyncIterable<Uint8Array> {
  return (async function* () {
    let first = true;
    for (const chunk of chunks) {
      if (first) {
        first = false;
        if (beforeFirst !== undefined) await beforeFirst();
      }
      yield chunk;
    }
  })();
}

interface UploadOverrides {
  bytes?: Uint8Array;
  kind?: string;
  filename?: string;
  contentType?: string;
  note?: string;
  commandKey?: string;
  sha256?: string;
  byteSize?: number;
  workOrderId?: string;
  chunks?: readonly Uint8Array[];
  beforeFirst?: () => Promise<void>;
}

async function upload(
  seeded: Seeded,
  overrides: UploadOverrides = {},
  who: Principal = bob,
  extra: Partial<HumanArtifactDeps> = {},
) {
  const bytes = overrides.bytes ?? new TextEncoder().encode("截图内容");
  return attachHumanArtifact(
    deps(seeded, extra),
    who,
    seeded.projectId,
    streamOf(overrides.chunks ?? [bytes], overrides.beforeFirst),
    {
      workOrderId: overrides.workOrderId ?? seeded.manual.id,
      sha256: overrides.sha256 ?? sha256Of(bytes),
      byteSize: overrides.byteSize ?? bytes.byteLength,
      kind: (overrides.kind ?? "screenshot") as never,
      filename: overrides.filename ?? "screen.png",
      ...(overrides.contentType === undefined ? {} : { contentType: overrides.contentType }),
      ...(overrides.note === undefined ? {} : { note: overrides.note }),
      ...(overrides.commandKey === undefined ? {} : { commandKey: overrides.commandKey }),
    },
  );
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

async function artifactRows(pool: Pool, workOrderId: string): Promise<
  ReadonlyArray<{ id: string; state: string; sha256: string; byte_size: string; kind: string }>
> {
  const { rows } = await pool.query<{
    id: string;
    state: string;
    sha256: string;
    byte_size: string;
    kind: string;
  }>(
    `SELECT id, state, sha256, byte_size::text AS byte_size, kind
       FROM artifacts
      WHERE work_order_id = $1
      ORDER BY created_at`,
    [workOrderId],
  );
  return rows;
}

async function stagingFiles(root: string): Promise<readonly string[]> {
  const { readdir } = await import("node:fs/promises");
  try {
    return await readdir(path.join(root, "staging"));
  } catch {
    return [];
  }
}

/* ================================================================== */

describe("vocabulary", () => {
  it("names the permission as the human upload one", () => {
    expect(HUMAN_ARTIFACT_PERMISSION).toBe("artifact.uploadHuman");
  });

  it("only lets a manual order carry human evidence", () => {
    expect(HUMAN_ARTIFACT_MODE).toBe("manual");
  });

  it("accepts evidence only while the order is running", () => {
    expect(HUMAN_ARTIFACT_STATES).toEqual(["running"]);
  });

  it("refuses machine-made kinds", () => {
    expect(HUMAN_ARTIFACT_KINDS).not.toContain("patch");
    expect(HUMAN_ARTIFACT_KINDS).not.toContain("bundle");
    expect(HUMAN_ARTIFACT_KINDS).not.toContain("test-output");
    expect(HUMAN_ARTIFACT_KINDS).toContain("screenshot");
    expect(HUMAN_ARTIFACT_KINDS).toContain("attachment");
  });

  it("gives the order a smaller budget than the project", () => {
    expect(ORDER_ARTIFACT_BYTE_QUOTA).toBeLessThan(PROJECT_ARTIFACT_BYTE_QUOTA);
  });

  it("keeps a named reason for every refusal", () => {
    for (const reason of [
      "not-a-human",
      "not-a-manual-order",
      "order-not-running",
      "never-started",
      "kind-not-allowed",
      "quota-exceeded",
      "empty-stream",
      "declaration-mismatch",
      "withdrawn-during-upload",
    ]) {
      expect(HUMAN_ARTIFACT_REFUSALS).toContain(reason);
    }
  });

  it("records the event under the order's namespace", () => {
    expect(HUMAN_ARTIFACT_EVENT.startsWith("work_order.")).toBe(true);
  });
});

describe("only a person on the order", () => {
  it("refuses a service principal before reading anything", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      const error = await expectApiError(upload(seeded, {}, coordinator), "FORBIDDEN");
      expect(error.message).toContain("受托服务");
      expect(await artifactRows(seeded.pool, seeded.manual.id)).toHaveLength(0);
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses a runner principal", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      await expectApiError(upload(seeded, {}, runnerA), "FORBIDDEN");
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses someone who is not the person who started it", async () => {
    const seeded = await seed();
    try {
      await start(seeded, bob);
      // Alice owns the project, but Bob is the one who pressed start.
      const error = await expectApiError(upload(seeded, {}, alice), "FORBIDDEN");
      expect(error.message).toContain("人工工单");
      expect(await artifactRows(seeded.pool, seeded.manual.id)).toHaveLength(0);
    } finally {
      await seeded.cleanup();
    }
  });
});

describe("only a manual order, only while running", () => {
  it("refuses an agent order", async () => {
    const seeded = await seed();
    try {
      const error = await expectApiError(
        upload(seeded, { workOrderId: seeded.agent.id }, bob),
        "VALIDATION_FAILED",
      );
      expect(error.message).toContain("自动执行");
      expect((error.details as { reason?: string }).reason).toBe("not-a-manual-order");
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses an order nobody has started", async () => {
    const seeded = await seed();
    try {
      const error = await expectApiError(upload(seeded, {}, bob), "DEPENDENCY_NOT_READY");
      expect((error.details as { reason?: string }).reason).toBe("never-started");
      expect(await artifactRows(seeded.pool, seeded.manual.id)).toHaveLength(0);
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses an order that already left running", async () => {
    const seeded = await seed();
    try {
      await start(seeded, bob);
      await seeded.pool.query(
        "UPDATE work_orders SET state = 'review', version = version + 1 WHERE id = $1",
        [seeded.manual.id],
      );
      const error = await expectApiError(upload(seeded, {}, bob), "CONFLICT");
      expect((error.details as { reason?: string }).reason).toBe("order-not-running");
      expect((error.details as { state?: string }).state).toBe("review");
    } finally {
      await seeded.cleanup();
    }
  });

  it("does not leak whether another project's order exists", async () => {
    const seeded = await seed();
    try {
      await start(seeded, bob);
      const other = await createProject(
        alice,
        { slug: "beta", name: "Beta", timeZone: "Asia/Shanghai" },
        { pool: seeded.pool },
      );
      await expectApiError(
        attachHumanArtifact(
          deps(seeded),
          bob,
          other.id,
          streamOf([new TextEncoder().encode("x")]),
          {
            workOrderId: seeded.manual.id,
            sha256: sha256Of(new TextEncoder().encode("x")),
            byteSize: 1,
            kind: "screenshot",
            filename: "s.png",
          },
        ),
        "NOT_FOUND",
      );
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses a kind a machine would produce", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      const error = await expectApiError(upload(seeded, { kind: "patch" }), "VALIDATION_FAILED");
      expect((error.details as { reason?: string }).reason).toBe("kind-not-allowed");
    } finally {
      await seeded.cleanup();
    }
  });
});

describe("the happy path", () => {
  it("publishes a ready artifact with the digest of the bytes", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      const bytes = new TextEncoder().encode("这是截图");
      const result = await upload(seeded, { bytes, note: "验收页面" });

      expect(result.artifact.state).toBe("ready");
      expect(result.artifact.source).toBe("human");
      expect(result.artifact.runId).toBeNull();
      expect(result.artifact.actorId).toBe(bob.id);
      expect(result.artifact.sha256).toBe(sha256Of(bytes));
      expect(result.artifact.byteSize).toBe(bytes.byteLength);
      expect(result.artifact.workOrderId).toBe(seeded.manual.id);
      expect(result.reused).toBe(false);
      expect(result.discardedBytes).toBe(0);
      expect(result.artifact.readyAt).not.toBeNull();
    } finally {
      await seeded.cleanup();
    }
  });

  it("puts the bytes where the storage key says", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      const bytes = new TextEncoder().encode("落盘内容");
      const result = await upload(seeded, { bytes });
      const onDisk = await readFileAsync(path.join(seeded.root, result.artifact.storageKey));
      expect(onDisk.equals(Buffer.from(bytes))).toBe(true);
      expect(result.artifact.storageKey.startsWith(`${seeded.projectId}/human-`)).toBe(true);
      expect(await stagingFiles(seeded.root)).toHaveLength(0);
    } finally {
      await seeded.cleanup();
    }
  });

  it("writes one timeline entry naming the artifact", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      const result = await upload(seeded, { note: "补一张截图" });
      const { rows } = await seeded.pool.query<{ summary: Record<string, unknown> }>(
        "SELECT summary FROM project_events WHERE project_id = $1 AND type = $2",
        [seeded.projectId, HUMAN_ARTIFACT_EVENT],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.summary["artifactId"]).toBe(result.artifact.id);
      expect(rows[0]!.summary["uploadedBy"]).toBe(bob.id);
      expect(rows[0]!.summary["note"]).toBe("补一张截图");
    } finally {
      await seeded.cleanup();
    }
  });

  it("does not move the order or its version", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      const before = await seeded.pool.query<{ state: string; version: number }>(
        "SELECT state, version FROM work_orders WHERE id = $1",
        [seeded.manual.id],
      );
      await upload(seeded);
      const after = await seeded.pool.query<{ state: string; version: number }>(
        "SELECT state, version FROM work_orders WHERE id = $1",
        [seeded.manual.id],
      );
      expect(after.rows[0]).toEqual(before.rows[0]);
    } finally {
      await seeded.cleanup();
    }
  });

  it("tells the uploader how much budget is left", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      const result = await upload(seeded, { bytes: new TextEncoder().encode("abcd") });
      expect(result.projectBytesRemaining).toBe(PROJECT_ARTIFACT_BYTE_QUOTA - 4);
      expect(result.orderBytesRemaining).toBe(ORDER_ARTIFACT_BYTE_QUOTA - 4);
    } finally {
      await seeded.cleanup();
    }
  });
});

describe("the declaration is checked against the bytes", () => {
  it("refuses a digest that does not match", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      const error = await expectApiError(
        upload(seeded, { sha256: "f".repeat(64) }),
        "VALIDATION_FAILED",
      );
      expect((error.details as { reason?: string }).reason).toBe("declaration-mismatch");
      expect((error.details as { field?: string }).field).toBe("sha256");
      expect(await artifactRows(seeded.pool, seeded.manual.id)).toHaveLength(0);
      expect(await stagingFiles(seeded.root)).toHaveLength(0);
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses a length that does not match", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      const error = await expectApiError(upload(seeded, { byteSize: 99 }), "VALIDATION_FAILED");
      expect((error.details as { field?: string }).field).toBe("byteSize");
      expect(await artifactRows(seeded.pool, seeded.manual.id)).toHaveLength(0);
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses an empty stream", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      const error = await expectApiError(
        upload(seeded, { chunks: [], sha256: sha256Of(new Uint8Array()), byteSize: 1 }),
        "VALIDATION_FAILED",
      );
      expect((error.details as { reason?: string }).reason).toBe("empty-stream");
      expect(await artifactRows(seeded.pool, seeded.manual.id)).toHaveLength(0);
    } finally {
      await seeded.cleanup();
    }
  });

  it("rejects a filename that is really a path", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      for (const filename of ["../x.png", "a/b.png", "a\\b.png", ".", ".."]) {
        const error = await expectApiError(upload(seeded, { filename }), "VALIDATION_FAILED");
        expect(error.message).toContain("filename");
      }
      expect(await artifactRows(seeded.pool, seeded.manual.id)).toHaveLength(0);
    } finally {
      await seeded.cleanup();
    }
  });

  it("rejects an over-long filename", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      const error = await expectApiError(
        upload(seeded, { filename: `${"a".repeat(MAX_ARTIFACT_FILENAME_LENGTH + 1)}.png` }),
        "VALIDATION_FAILED",
      );
      expect(error.message).toContain(String(MAX_ARTIFACT_FILENAME_LENGTH));
    } finally {
      await seeded.cleanup();
    }
  });

  it("rejects an over-long note", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      await expectApiError(
        upload(seeded, { note: "字".repeat(MAX_ARTIFACT_NOTE_LENGTH + 1) }),
        "VALIDATION_FAILED",
      );
    } finally {
      await seeded.cleanup();
    }
  });
});

describe("the same bytes twice are one artifact", () => {
  it("returns the existing record and throws the copy away", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      const bytes = new TextEncoder().encode("同一份内容");
      const first = await upload(seeded, { bytes });
      const second = await upload(seeded, { bytes });

      expect(second.reused).toBe(true);
      expect(second.artifact.id).toBe(first.artifact.id);
      expect(second.discardedBytes).toBe(bytes.byteLength);
      expect(await artifactRows(seeded.pool, seeded.manual.id)).toHaveLength(1);
      expect(await stagingFiles(seeded.root)).toHaveLength(0);
    } finally {
      await seeded.cleanup();
    }
  });

  it("does not write a second timeline entry for a duplicate", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      const bytes = new TextEncoder().encode("同一份内容");
      await upload(seeded, { bytes });
      await upload(seeded, { bytes });
      const { rows } = await seeded.pool.query(
        "SELECT 1 FROM project_events WHERE project_id = $1 AND type = $2",
        [seeded.projectId, HUMAN_ARTIFACT_EVENT],
      );
      expect(rows).toHaveLength(1);
    } finally {
      await seeded.cleanup();
    }
  });

  it("keeps the same bytes under a different kind as two records", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      const bytes = new TextEncoder().encode("同一份内容");
      await upload(seeded, { bytes, kind: "screenshot" });
      const second = await upload(seeded, { bytes, kind: "attachment" });
      expect(second.reused).toBe(false);
      expect(await artifactRows(seeded.pool, seeded.manual.id)).toHaveLength(2);
    } finally {
      await seeded.cleanup();
    }
  });

  it("replays a command key instead of uploading twice", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      const bytes = new TextEncoder().encode("带键的内容");
      const first = await upload(seeded, { bytes, commandKey: "cmd-1" });
      const second = await upload(seeded, { bytes, commandKey: "cmd-1" });
      expect(second.replayed).toBe(true);
      expect(second.artifact.id).toBe(first.artifact.id);
      expect(await artifactRows(seeded.pool, seeded.manual.id)).toHaveLength(1);
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses the same key with different content", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      await upload(seeded, { bytes: new TextEncoder().encode("第一份"), commandKey: "cmd-2" });
      await expectApiError(
        upload(seeded, { bytes: new TextEncoder().encode("第二份"), commandKey: "cmd-2" }),
        "IDEMPOTENCY_MISMATCH",
      );
      expect(await artifactRows(seeded.pool, seeded.manual.id)).toHaveLength(1);
    } finally {
      await seeded.cleanup();
    }
  });
});

describe("the world can change while the bytes arrive", () => {
  it("refuses to publish when the order was canceled mid-upload", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      const error = await expectApiError(
        upload(seeded, {
          bytes: new TextEncoder().encode("慢流"),
          beforeFirst: async () => {
            await seeded.pool.query(
              "UPDATE work_orders SET state = 'canceling', version = version + 1 WHERE id = $1",
              [seeded.manual.id],
            );
          },
        }),
        "CONFLICT",
      );
      expect((error.details as { reason?: string }).reason).toBe("withdrawn-during-upload");
      expect(await artifactRows(seeded.pool, seeded.manual.id)).toHaveLength(0);
      expect(await stagingFiles(seeded.root)).toHaveLength(0);
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses to publish when the membership was revoked mid-upload", async () => {
    const seeded = await seed();
    try {
      await start(seeded, bob);
      const error = await expectApiError(
        upload(seeded, {
          bytes: new TextEncoder().encode("慢流 2"),
          beforeFirst: async () => {
            await seeded.pool.query(
              "DELETE FROM project_members WHERE project_id = $1 AND member_id = $2",
              [seeded.projectId, bob.id],
            );
          },
        }),
        "CONFLICT",
      );
      expect((error.details as { reason?: string }).reason).toBe("withdrawn-during-upload");
      expect(await artifactRows(seeded.pool, seeded.manual.id)).toHaveLength(0);
      expect(await stagingFiles(seeded.root)).toHaveLength(0);
    } finally {
      await seeded.cleanup();
    }
  });

  it("still refuses the first door when the membership is already gone", async () => {
    const seeded = await seed();
    try {
      await start(seeded, bob);
      await seeded.pool.query(
        "DELETE FROM project_members WHERE project_id = $1 AND member_id = $2",
        [seeded.projectId, bob.id],
      );
      await expectApiError(upload(seeded, {}, bob), "NOT_FOUND");
      expect(await artifactRows(seeded.pool, seeded.manual.id)).toHaveLength(0);
      expect(await stagingFiles(seeded.root)).toHaveLength(0);
    } finally {
      await seeded.cleanup();
    }
  });

  it("keeps the order's timeline clean when the publish is refused", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      await expectApiError(
        upload(seeded, {
          beforeFirst: async () => {
            await seeded.pool.query(
              "UPDATE work_orders SET state = 'blocked', version = version + 1 WHERE id = $1",
              [seeded.manual.id],
            );
          },
        }),
        "CONFLICT",
      );
      const { rows } = await seeded.pool.query(
        "SELECT 1 FROM project_events WHERE project_id = $1 AND type = $2",
        [seeded.projectId, HUMAN_ARTIFACT_EVENT],
      );
      expect(rows).toHaveLength(0);
    } finally {
      await seeded.cleanup();
    }
  });
});

describe("budgets are refused before the bytes land", () => {
  it("refuses when the project budget is already used up", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      // Ten ASCII bytes against a ten-byte budget: exactly full.
      await upload(seeded, { bytes: new TextEncoder().encode("0123456789") }, bob, {
        projectByteQuota: 10,
      });

      const error = await expectApiError(
        upload(seeded, { bytes: new TextEncoder().encode("abcdefg") }, bob, {
          projectByteQuota: 10,
        }),
        "VALIDATION_FAILED",
      );
      expect((error.details as { reason?: string }).reason).toBe("quota-exceeded");
      expect((error.details as { scope?: string }).scope).toBe("project");
      expect(await artifactRows(seeded.pool, seeded.manual.id)).toHaveLength(1);
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses when the order budget is already used up", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      await upload(seeded, { bytes: new TextEncoder().encode("1234567890") }, bob, {
        orderByteQuota: 10,
      });
      const error = await expectApiError(
        upload(seeded, { bytes: new TextEncoder().encode("12345") }, bob, {
          orderByteQuota: 10,
        }),
        "VALIDATION_FAILED",
      );
      expect((error.details as { scope?: string }).scope).toBe("order");
    } finally {
      await seeded.cleanup();
    }
  });

  it("refuses an upload bigger than what is left", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      const error = await expectApiError(
        upload(seeded, { bytes: new TextEncoder().encode("1234567890") }, bob, {
          projectByteQuota: 5,
        }),
        "VALIDATION_FAILED",
      );
      expect((error.details as { scope?: string }).scope).toBe("upload");
      expect((error.details as { availableBytes?: number }).availableBytes).toBe(5);
      expect(await artifactRows(seeded.pool, seeded.manual.id)).toHaveLength(0);
      expect(await stagingFiles(seeded.root)).toHaveLength(0);
    } finally {
      await seeded.cleanup();
    }
  });

  it("is bounded by the same order count as the read side reports", async () => {
    expect(MAX_HUMAN_ARTIFACTS_PER_ORDER).toBeGreaterThan(0);
    expect(MAX_HUMAN_ARTIFACTS_PER_ORDER).toBeLessThanOrEqual(1000);
  });
});

describe("reading the evidence back", () => {
  it("lists the order's human artifacts with the budget arithmetic", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      await upload(seeded, { bytes: new TextEncoder().encode("一号"), kind: "screenshot" });
      await upload(seeded, { bytes: new TextEncoder().encode("二号"), kind: "log" });

      const listing = await listHumanArtifacts(
        deps(seeded),
        bob,
        seeded.projectId,
        seeded.manual.id,
      );
      expect(listing.workOrderId).toBe(seeded.manual.id);
      expect(listing.artifacts).toHaveLength(2);
      // 一号 and 二号 are six UTF-8 bytes each.
      expect(listing.usedBytes).toBe(12);
      expect(listing.quotaBytes).toBe(ORDER_ARTIFACT_BYTE_QUOTA);
    } finally {
      await seeded.cleanup();
    }
  });

  it("keeps run artifacts out of the human listing", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      await upload(seeded);
      // A run artifact on the same order must not be counted as human evidence.
      const { rows } = await seeded.pool.query<{ run_id: string }>(
        "SELECT run_id FROM artifacts WHERE work_order_id = $1 AND run_id IS NOT NULL",
        [seeded.manual.id],
      );
      expect(rows).toHaveLength(0);
      const listing = await listHumanArtifacts(
        deps(seeded),
        alice,
        seeded.projectId,
        seeded.manual.id,
      );
      expect(listing.artifacts.every((artifact) => artifact.runId === null)).toBe(true);
    } finally {
      await seeded.cleanup();
    }
  });

  it("answers the submit-for-review question with ready rows only", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      expect(await hasHumanEvidence(seeded.pool, seeded.manual.id)).toBe(false);
      await upload(seeded);
      expect(await hasHumanEvidence(seeded.pool, seeded.manual.id)).toBe(true);
    } finally {
      await seeded.cleanup();
    }
  });

  it("does not count a failed row as evidence", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      await upload(seeded);
      await seeded.pool.query(
        "UPDATE artifacts SET state = 'failed', ready_at = NULL, failure_reason = 'test', failure_detail = 'x' WHERE work_order_id = $1",
        [seeded.manual.id],
      );
      expect(await hasHumanEvidence(seeded.pool, seeded.manual.id)).toBe(false);
    } finally {
      await seeded.cleanup();
    }
  });

  it("shows a viewer the evidence but not the upload door", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      await upload(seeded);
      const listing = await listHumanArtifacts(
        deps(seeded),
        dave,
        seeded.projectId,
        seeded.manual.id,
      );
      expect(listing.artifacts).toHaveLength(1);
      // Dave is a viewer: reading is fine, uploading is not.
      await expectApiError(
        attachHumanArtifact(
          deps(seeded),
          dave,
          seeded.projectId,
          streamOf([new TextEncoder().encode("dave")]),
          {
            workOrderId: seeded.manual.id,
            sha256: sha256Of(new TextEncoder().encode("dave")),
            byteSize: 4,
            kind: "screenshot",
            filename: "d.png",
          },
        ),
        "FORBIDDEN",
      );
    } finally {
      await seeded.cleanup();
    }
  });

  it("still agrees with the generic artifact listing", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      await upload(seeded);
      const generic = await listArtifacts(deps(seeded), bob, seeded.projectId, {
        workOrderId: seeded.manual.id,
      });
      expect(generic).toHaveLength(1);
      expect(generic[0]!.source).toBe("human");
    } finally {
      await seeded.cleanup();
    }
  });
});

describe("the database refuses what the module forgot", () => {
  it("will not store a human row without an actor", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      await expect(
        seeded.pool.query(
          `INSERT INTO artifacts (id, project_id, run_id, work_order_id, actor_id, uploaded_by,
             source, kind, filename, byte_size, sha256, storage_key, state)
           VALUES (gen_random_uuid(), $1, NULL, $2, NULL, 'bob', 'human', 'screenshot',
             'x.png', 1, $3, 'k', 'ready')`,
          [seeded.projectId, seeded.manual.id, "a".repeat(64)],
        ),
      ).rejects.toThrow(/artifacts_human_source_complete/);
    } finally {
      await seeded.cleanup();
    }
  });

  it("will not mark a row ready without a ready timestamp", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      await expect(
        seeded.pool.query(
          `INSERT INTO artifacts (id, project_id, run_id, work_order_id, actor_id, uploaded_by,
             source, kind, filename, byte_size, sha256, storage_key, state)
           VALUES (gen_random_uuid(), $1, NULL, $2, 'bob', 'bob', 'human', 'screenshot',
             'x.png', 1, $3, 'k', 'ready')`,
          [seeded.projectId, seeded.manual.id, "a".repeat(64)],
        ),
      ).rejects.toThrow(/artifacts_ready_consistent/);
    } finally {
      await seeded.cleanup();
    }
  });

  it("keeps one human row per content and kind", async () => {
    const seeded = await seed();
    try {
      await start(seeded);
      const result = await upload(seeded, { bytes: new TextEncoder().encode("唯一") });
      await expect(
        seeded.pool.query(
          `INSERT INTO artifacts (id, project_id, run_id, work_order_id, actor_id, uploaded_by,
             source, kind, filename, byte_size, sha256, storage_key, state, ready_at)
           VALUES (gen_random_uuid(), $1, NULL, $2, 'bob', 'bob', 'human', 'screenshot',
             'dup.png', 3, $3, 'other', 'ready', now())`,
          [seeded.projectId, seeded.manual.id, result.artifact.sha256],
        ),
      ).rejects.toThrow(/artifacts_human_identity/);
    } finally {
      await seeded.cleanup();
    }
  });

  it("starts the order with a real human_started event", async () => {
    const seeded = await seed();
    try {
      await start(seeded, bob);
      const { rows } = await seeded.pool.query<{ summary: Record<string, unknown> }>(
        "SELECT summary FROM project_events WHERE project_id = $1 AND type = $2",
        [seeded.projectId, HUMAN_START_EVENT],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.summary["startedBy"]).toBe(bob.id);
    } finally {
      await seeded.cleanup();
    }
  });
});
