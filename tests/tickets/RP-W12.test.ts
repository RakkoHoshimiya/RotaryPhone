import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile, readdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";
import { ApiError } from "@rotaryphone/api/http/errors";
import type { Principal } from "@rotaryphone/api/auth/principal";
import { createProject } from "@rotaryphone/api/projects/create";
import { createFeature } from "@rotaryphone/api/features/mutations";
import { readEvents } from "@rotaryphone/api/events/project-log";
import { createWorkOrder, type WorkOrder } from "@rotaryphone/api/work-orders/draft";
import { createDocument } from "@rotaryphone/api/documents/revision";
import { reviewRevision } from "@rotaryphone/api/documents/review";
import { createPackage } from "@rotaryphone/api/packages/draft";
import { publishPackage, setVerificationProfile } from "@rotaryphone/api/packages/publish";
import { startHumanWorkOrder } from "@rotaryphone/api/work-orders/human-start";
import { attachHumanArtifact } from "@rotaryphone/api/work-orders/human-artifact";
import { createLocalArtifactStore, type ArtifactStore } from "@rotaryphone/api/artifacts/ingest";
import {
  EVIDENCE_HASH_PATTERN,
  HUMAN_SUBMITTABLE_STATES,
  HUMAN_SUBMITTED_STATE,
  HUMAN_SUBMIT_EVENT,
  HUMAN_SUBMIT_PERMISSION,
  HUMAN_SUBMIT_REFUSALS,
  MAX_EVIDENCE_REFS,
  MAX_SUBMIT_SUMMARY_LENGTH,
  NON_VALIDATION_KINDS,
  evidenceStillMatches,
  humanSubmitAvailable,
  listHumanSubmissions,
  readHumanSubmission,
  submitHumanWork,
  type HumanSubmitDeps,
} from "@rotaryphone/api/work-orders/human-submit";
import { mkdtemp } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path, { join } from "node:path";

/**
 * 人工工单结单：把手上做完的东西交上去，让人审。
 *
 * 手工单没有 runner、没有租约、没有原生会话，所以「我做完了」这句话本身
 * 就是它唯一能被审的入口。这组测试盯的就是这句话能不能站得住：
 *
 *  1. 只有本人能交，且只有进行中的手工单能交——服务身份不能替人签，
 *     自动单不能从人工这道门漏出去；
 *  2. 证据是被钉住的，不是被描述的：摘要从库里那几行算出来，同一次提交
 *     重复提交只有一条记录，事后改掉任何一件，钉住的摘要就对不上；
 *  3. 交了也不代表通过：提交只把工单推到 review，永远不会自己变成 done，
 *     也不会登记任何签名或验证结论。
 */
const MIGRATIONS_DIR = fileURLToPath(new URL("../../infra/migrations/", import.meta.url));

/**
 * Every migration, read off disk.
 *
 * The list used to be written out by hand, and hand-written lists drift: 073,
 * 075 and 076 arrived after this file was first drafted, and a test that skips
 * them fails later with "relation does not exist" instead of failing here.
 * `migrate` orders by each file's `-- depends-on:` header anyway.
 */
async function readMigrationFiles(): Promise<MigrationFile[]> {
  const names = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith(".sql")).sort();
  const files: MigrationFile[] = [];
  for (const name of names) {
    files.push({
      id: name.replace(/\.sql$/, ""),
      sql: await readFile(join(MIGRATIONS_DIR, name), "utf8"),
    });
  }
  return files;
}

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-W12 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool }> {
  const schema = `rp_w12_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max });
  await migrate(pool, await readMigrationFiles());
  return { pool };
}

const alice: Principal = { kind: "human", id: "alice@example.test" };
const bob: Principal = { kind: "human", id: "bob@example.test" };
const dave: Principal = { kind: "human", id: "dave@example.test" };
const runner: Principal = { kind: "runner", id: "runner-1@example.test" };

const NOW = new Date("2026-11-30T02:00:00.000Z");

interface Seeded {
  pool: Pool;
  projectId: string;
  featureId: string;
  manual: WorkOrder;
  agent: WorkOrder;
  other: WorkOrder;
  store: ArtifactStore;
  root: string;
}

let keystore = 0;

async function seed(options: { start?: boolean } = {}): Promise<Seeded> {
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

  // A manual order has to sit in a package like any other, and only
  // `development`/`test`/`acceptance` may join an execution package — so the
  // manual order is a development order that a person does by hand.
  const manual = await make("development", "manual", "人工开发单");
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

  // A second manual order the same person owns, used to prove that citing
  // evidence from an unrelated order is refused. It is published together with
  // the first one, because a manual order cannot be started before publication
  // and it cannot receive evidence before it is started.
  const other = await make("test", "manual", "另一张人工单");

  const pkg = await createPackage({ pool }, alice, project.id, {
    featureId: feature.id,
    kind: "delivery",
    workOrderIds: [manual.id, other.id],
    commandKey: `pkg-${keystore++}`,
  });
  await publishPackage({ pool }, alice, project.id, pkg.id, {
    commandKey: `pub-${keystore++}`,
  });

  const root = await mkdtemp(path.join(tmpdir(), "rp-w12-"));
  const store = createLocalArtifactStore({ root });

  if (options.start !== false) {
    await startOrder({ pool }, project.id, manual.id);
  }

  return {
    pool,
    projectId: project.id,
    featureId: feature.id,
    manual,
    agent,
    other,
    store,
    root,
  };
}

/**
 * Starts a manual order the way the product does — through RP-W10.
 *
 * Writing `state = 'running'` straight into the table looks equivalent and is
 * not: RP-W14 reads the latest `work_order.human_started` event to learn *who*
 * is working, so an order moved by hand has nobody's evidence to attach.
 */
async function startOrder(
  deps: { pool: Pool },
  projectId: string,
  workOrderId: string,
  who: Principal = bob,
): Promise<void> {
  const { rows } = await deps.pool.query<{ version: number }>(
    "SELECT version FROM work_orders WHERE project_id = $1 AND id = $2",
    [projectId, workOrderId],
  );
  await startHumanWorkOrder({ ...deps, now: () => NOW }, who, projectId, workOrderId, {
    expectedVersion: rows[0]!.version,
  });
}

/**
 * One test, one world.
 *
 * These commands move the order, so a describe-level fixture would make every
 * test depend on the ones before it — and the first failure would look like
 * five unrelated failures.
 */
async function within<T>(
  options: { start?: boolean },
  body: (seeded: Seeded) => Promise<T>,
): Promise<T> {
  const seeded = await seed(options);
  try {
    return await body(seeded);
  } finally {
    await teardown(seeded);
  }
}

async function teardown(seeded: Seeded): Promise<void> {
  await seeded.pool.end();
  await rm(seeded.root, { recursive: true, force: true });
}

function deps(seeded: Seeded, overrides: Partial<HumanSubmitDeps> = {}): HumanSubmitDeps {
  return { pool: seeded.pool, now: () => NOW, ...overrides };
}

function sha256Of(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function streamOf(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  return (async function* () {
    yield bytes;
  })();
}

/** Uploads one attachment as `bob` and returns the ready artifact id. */
async function upload(
  seeded: Seeded,
  overrides: { bytes?: Uint8Array; kind?: string; filename?: string; who?: Principal } = {},
): Promise<string> {
  const bytes = overrides.bytes ?? new TextEncoder().encode(`证据-${keystore++}`);
  const result = await attachHumanArtifact(
    { pool: seeded.pool, store: seeded.store, now: () => NOW },
    overrides.who ?? bob,
    seeded.projectId,
    streamOf(bytes),
    {
      workOrderId: seeded.manual.id,
      sha256: sha256Of(bytes),
      byteSize: bytes.byteLength,
      kind: (overrides.kind ?? "attachment") as never,
      filename: overrides.filename ?? `evidence-${keystore}.txt`,
    },
  );
  return result.artifact.id;
}

/** Uploads one attachment to an arbitrary order as `bob`. */
async function uploadTo(
  seeded: Seeded,
  workOrderId: string,
  filename: string,
): Promise<string> {
  const bytes = new TextEncoder().encode(`${filename}-${keystore++}`);
  const result = await attachHumanArtifact(
    { pool: seeded.pool, store: seeded.store, now: () => NOW },
    bob,
    seeded.projectId,
    streamOf(bytes),
    {
      workOrderId,
      sha256: sha256Of(bytes),
      byteSize: bytes.byteLength,
      kind: "attachment",
      filename,
    },
  );
  return result.artifact.id;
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

async function orderState(
  pool: Pool,
  workOrderId: string,
): Promise<{ state: string; version: number }> {
  const { rows } = await pool.query<{ state: string; version: number }>(
    "SELECT state, version FROM work_orders WHERE id = $1",
    [workOrderId],
  );
  const row = rows[0];
  if (row === undefined) throw new Error("work order vanished");
  return row;
}

async function submitEventCount(pool: Pool, projectId: string, workOrderId: string): Promise<number> {
  const { rows } = await pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM project_events
      WHERE project_id = $1 AND resource_id = $2 AND type = $3`,
    [projectId, workOrderId, HUMAN_SUBMIT_EVENT],
  );
  return Number(rows[0]?.n ?? "0");
}

/* ------------------------------------------------------------------ */
/* 词汇                                                                */
/* ------------------------------------------------------------------ */

describe("RP-W12 vocabulary", () => {
  it("submits only from running, and lands in review", () => {
    expect(HUMAN_SUBMITTABLE_STATES).toEqual(["running"]);
    // The whole point of rule 6: review is as far as this command reaches.
    expect(HUMAN_SUBMITTED_STATE).toBe("review");
  });

  it("asks for the human permission, not review", () => {
    // `workOrder.review` would let an author approve their own submission.
    expect(HUMAN_SUBMIT_PERMISSION).toBe("workOrder.human");
  });

  it("names one event type the timeline accepts", () => {
    expect(HUMAN_SUBMIT_EVENT).toBe("work_order.human_submitted");
    expect(HUMAN_SUBMIT_EVENT).toMatch(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
  });

  it("caps the summary at the timeline's per-value limit", () => {
    // Not an editorial choice: project_events truncates at 500, and a truncated
    // audit sentence is worse than a form that asks for a shorter one.
    expect(MAX_SUBMIT_SUMMARY_LENGTH).toBe(500);
  });

  it("refuses human test transcripts as validation", () => {
    expect(NON_VALIDATION_KINDS).toContain("test-output");
  });

  it("keeps every refusal a separate value", () => {
    expect(new Set(HUMAN_SUBMIT_REFUSALS).size).toBe(HUMAN_SUBMIT_REFUSALS.length);
    expect(HUMAN_SUBMIT_REFUSALS).toContain("no-evidence");
    expect(HUMAN_SUBMIT_REFUSALS).toContain("human-test-output");
  });
});

/* ------------------------------------------------------------------ */
/* 提交                                                                */
/* ------------------------------------------------------------------ */

describe("RP-W12 submission", () => {
  it("moves a running manual order to review and records who claimed what", async () => {
    await within({}, async (seeded) => {
      const first = await upload(seeded);
      const second = await upload(seeded, { kind: "screenshot", filename: "screen.png" });
      const before = await orderState(seeded.pool, seeded.manual.id);

      const result = await submitHumanWork(
        deps(seeded),
        bob,
        seeded.projectId,
        seeded.manual.id,
        {
          summary: "  设计说明已写完，附上调研记录与原型截图  ",
          evidenceRefs: [first, second],
          expectedVersion: before.version,
        },
      );

      expect(result.duplicate).toBe(false);
      expect(result.replayed).toBe(false);
      expect(result.submission.summary).toBe("设计说明已写完，附上调研记录与原型截图");
      expect(result.submission.submittedBy).toBe(bob.id);
      expect(result.submission.fromState).toBe("running");
      expect(result.submission.toState).toBe("review");
      // Order is the submitter's: it is how they told you to read the evidence.
      expect(result.submission.evidenceRefs).toEqual([first, second]);
      expect(result.submission.evidenceHash).toMatch(EVIDENCE_HASH_PATTERN);
      expect(result.submission.submissionHash).toMatch(EVIDENCE_HASH_PATTERN);

      const after = await orderState(seeded.pool, seeded.manual.id);
      expect(after.state).toBe("review");
      expect(after.version).toBe(before.version + 1);
    });
  });

  it("says the same submission twice is one submission", async () => {
    // The order is already in review; a retry arrives with the version the
    // *first* attempt produced plus one, which is exactly the state the retry
    // itself caused. Answering it with STALE_VERSION would be answering a
    // double click with an error nobody can act on.
    await within({}, async (seeded) => {
      const id = await upload(seeded);
      const before = await orderState(seeded.pool, seeded.manual.id);
      await submitHumanWork(deps(seeded), bob, seeded.projectId, seeded.manual.id, {
        summary: "交一次就够了",
        evidenceRefs: [id],
        expectedVersion: before.version,
      });

      const state = await orderState(seeded.pool, seeded.manual.id);
      const first = await readHumanSubmission(
        deps(seeded),
        bob,
        seeded.projectId,
        seeded.manual.id,
      );
      expect(first).not.toBeNull();

      const again = await submitHumanWork(
        deps(seeded),
        bob,
        seeded.projectId,
        seeded.manual.id,
        {
          summary: first!.summary,
          evidenceRefs: first!.evidenceRefs,
          expectedVersion: state.version,
        },
      );

      expect(again.duplicate).toBe(true);
      expect(again.replayed).toBe(false);
      expect(again.submission.submissionId).toBe(first!.submissionId);
      expect(await submitEventCount(seeded.pool, seeded.projectId, seeded.manual.id)).toBe(1);
      // The order did not move again.
      expect(await orderState(seeded.pool, seeded.manual.id)).toEqual(state);
    });
  });

  it("refuses a different submission once the order is already in review", async () => {
    await within({}, async (seeded) => {
      const id = await upload(seeded);
      const before = await orderState(seeded.pool, seeded.manual.id);
      await submitHumanWork(deps(seeded), bob, seeded.projectId, seeded.manual.id, {
        summary: "第一版",
        evidenceRefs: [id],
        expectedVersion: before.version,
      });

      const state = await orderState(seeded.pool, seeded.manual.id);
      const error = await expectApiError(
        submitHumanWork(deps(seeded), bob, seeded.projectId, seeded.manual.id, {
          summary: "又想到一点补充",
          evidenceRefs: [id],
          expectedVersion: state.version,
        }),
        "CONFLICT",
      );
      expect(error.details).toMatchObject({ state: "review" });
    });
  });

  it("reads back the pinned record and confirms the evidence still matches", async () => {
    await within({}, async (seeded) => {
      const id = await upload(seeded);
      const before = await orderState(seeded.pool, seeded.manual.id);
      await submitHumanWork(deps(seeded), bob, seeded.projectId, seeded.manual.id, {
        summary: "读完还能对得上",
        evidenceRefs: [id],
        expectedVersion: before.version,
      });

      const submission = await readHumanSubmission(
        deps(seeded),
        bob,
        seeded.projectId,
        seeded.manual.id,
      );
      expect(submission).not.toBeNull();
      expect(submission!.toState).toBe("review");

      const verdict = await evidenceStillMatches(seeded.pool, seeded.projectId, submission!);
      expect(verdict).toEqual({ matches: true, reason: null });

      const history = await listHumanSubmissions(
        deps(seeded),
        dave,
        seeded.projectId,
        seeded.manual.id,
      );
      expect(history).toHaveLength(1);
    });
  });

  it("is readable by a viewer but not writable by one", async () => {
    await within({}, async (seeded) => {
      const id = await upload(seeded);
      const state = await orderState(seeded.pool, seeded.manual.id);
      // dave is a viewer: reading is allowed (asked below), submitting is not.
      const history = await listHumanSubmissions(
        deps(seeded),
        dave,
        seeded.projectId,
        seeded.manual.id,
      );
      expect(history).toHaveLength(0);

      await expectApiError(
        submitHumanWork(deps(seeded), dave, seeded.projectId, seeded.manual.id, {
          summary: "viewer 想提交",
          evidenceRefs: [id],
          expectedVersion: state.version,
        }),
        "FORBIDDEN",
      );
    });
  });

  it("refuses a runner even if it somehow holds the permission", async () => {
    await within({}, async (seeded) => {
      const id = await upload(seeded);
      const state = await orderState(seeded.pool, seeded.manual.id);
      const withGrant: HumanSubmitDeps = {
        pool: seeded.pool,
        now: () => NOW,
        // A service grant is enough to reach the permission check; the `human`
        // principal check is what has to refuse, and it must refuse *after*
        // the grant would have allowed it, or the test proves nothing.
        integrations: [],
        services: [
          {
            serviceId: runner.id,
            projectId: seeded.projectId,
            permissions: ["workOrder.human", "workOrder.read"],
            enabled: true,
          },
        ],
      };
      const error = await expectApiError(
        submitHumanWork(withGrant, runner, seeded.projectId, seeded.manual.id, {
          summary: "runner 替人提交",
          evidenceRefs: [id],
          expectedVersion: state.version,
        }),
        "FORBIDDEN",
      );
      expect(error.message).toContain("本人");
    });
  });

  it("refuses an agent-mode order", async () => {
    await within({}, async (seeded) => {
      const state = await orderState(seeded.pool, seeded.agent.id);
      const error = await expectApiError(
        submitHumanWork(deps(seeded), bob, seeded.projectId, seeded.agent.id, {
          summary: "人工提交自动单",
          evidenceRefs: ["00000000-0000-4000-8000-000000000001"],
          expectedVersion: state.version,
        }),
        "VALIDATION_FAILED",
      );
      expect(error.details).toMatchObject({ field: "mode" });
    });
  });
});

describe("RP-W12 evidence", () => {
  it("refuses a submission with nothing attached", async () => {
    await within({}, async (seeded) => {
      const state = await orderState(seeded.pool, seeded.manual.id);
      const error = await expectApiError(
        submitHumanWork(deps(seeded), bob, seeded.projectId, seeded.manual.id, {
          summary: "做完了",
          evidenceRefs: [],
          expectedVersion: state.version,
        }),
        "VALIDATION_FAILED",
      );
      expect(error.details).toMatchObject({ refusal: "no-evidence" });
    });
  });

  it("names the index of the reference that is not an artifact", async () => {
    await within({}, async (seeded) => {
      const good = await upload(seeded);
      const state = await orderState(seeded.pool, seeded.manual.id);
      const error = await expectApiError(
        submitHumanWork(deps(seeded), bob, seeded.projectId, seeded.manual.id, {
          summary: "引用了一条不存在的证据",
          evidenceRefs: [good, "00000000-0000-4000-8000-000000000000"],
          expectedVersion: state.version,
        }),
        "VALIDATION_FAILED",
      );
      expect(error.details).toMatchObject({ index: 1, refusal: "unknown-evidence" });
    });
  });

  it("refuses an artifact from another project", async () => {
    await within({}, async (seeded) => {
      // A second project, its own manual order, its own artifact.
      const other = await createProject(
        alice,
        { slug: "beta", name: "Beta", timeZone: "Asia/Shanghai" },
        { pool: seeded.pool },
      );
      const feature = await createFeature({ pool: seeded.pool }, alice, other.id, {
        title: "另一个项目",
        ownerId: alice.id,
        summary: "",
      });
      const foreign = await createWorkOrder({ pool: seeded.pool }, alice, other.id, {
        type: "development",
        title: "别的项目的单",
        goal: "g",
        scope: "s",
        deliverables: ["d"],
        criteria: ["AC-01"],
        featureId: feature.id,
        mode: "manual",
        commandKey: `wo-${keystore++}`,
      });
      // The row is written directly rather than uploaded: a second project
      // would need its own published package before it could take an upload,
      // and what this test is about is the row's project id, not the upload
      // path (that is RP-W14's subject).
      const bytes = new TextEncoder().encode("别的项目的证据");
      const foreignId = "22222222-2222-4222-8222-222222222222";
      await seeded.pool.query(
        `INSERT INTO artifacts
           (id, project_id, run_id, work_order_id, actor_id, uploaded_by, source, kind,
            filename, byte_size, sha256, storage_key, state, ready_at)
         VALUES ($1,$2,NULL,$3,$4,$4,'human','attachment','foreign.txt',$5,$6,$7,'ready',now())`,
        [
          foreignId,
          other.id,
          foreign.id,
          alice.id,
          bytes.byteLength,
          sha256Of(bytes),
          `${other.id}/human/${foreignId}`,
        ],
      );

      const state = await orderState(seeded.pool, seeded.manual.id);
      const error = await expectApiError(
        submitHumanWork(deps(seeded), bob, seeded.projectId, seeded.manual.id, {
          summary: "跨项目引用",
          evidenceRefs: [foreignId],
          expectedVersion: state.version,
        }),
        "VALIDATION_FAILED",
      );
      expect(error.details).toMatchObject({ refusal: "cross-project-evidence" });
    });
  });

  it("refuses an artifact from an order that is not a prerequisite", async () => {
    await within({}, async (seeded) => {
      await startOrder({ pool: seeded.pool }, seeded.projectId, seeded.other.id);
      const foreign = await uploadTo(seeded, seeded.other.id, "other-order.txt");

      const current = await orderState(seeded.pool, seeded.manual.id);
      const error = await expectApiError(
        submitHumanWork(deps(seeded), bob, seeded.projectId, seeded.manual.id, {
          summary: "引用了别的单的产物",
          evidenceRefs: [foreign],
          expectedVersion: current.version,
        }),
        "VALIDATION_FAILED",
      );
      expect(error.details).toMatchObject({ refusal: "evidence-not-a-dependency" });
    });
  });

  it("allows an artifact from a declared prerequisite that is done", async () => {
    await within({}, async (seeded) => {
      // Wire other -> manual as a prerequisite, finish other, then cite it.
      await seeded.pool.query(
        `INSERT INTO work_order_dependencies
           (project_id, work_order_id, depends_on_id, required_artifacts, created_by)
         VALUES ($1,$2,$3,'[]'::jsonb,$4)`,
        [seeded.projectId, seeded.manual.id, seeded.other.id, alice.id],
      );
      await startOrder({ pool: seeded.pool }, seeded.projectId, seeded.other.id);
      const fromDependency = await uploadTo(seeded, seeded.other.id, "from-dependency.txt");
      await seeded.pool.query("UPDATE work_orders SET state = 'done' WHERE id = $1", [
        seeded.other.id,
      ]);

      const own = await upload(seeded);
      const state = await orderState(seeded.pool, seeded.manual.id);

      const result = await submitHumanWork(
        deps(seeded),
        bob,
        seeded.projectId,
        seeded.manual.id,
        {
          summary: "借用了前置单的产出",
          evidenceRefs: [own, fromDependency],
          expectedVersion: state.version,
        },
      );
      expect(result.duplicate).toBe(false);
      expect(result.submission.evidenceRefs).toContain(fromDependency);
    });
  });

  it("refuses a human test transcript as if it were the verification", async () => {
    await within({}, async (seeded) => {
      // W14 will not upload this kind, so the row is written directly: the check
      // has to hold against the row, not only against the upload path.
      const bytes = new TextEncoder().encode("手工贴的测试输出");
      const id = "11111111-1111-4111-8111-111111111111";
      await seeded.pool.query(
        `INSERT INTO artifacts
           (id, project_id, run_id, work_order_id, actor_id, uploaded_by, source, kind,
            filename, byte_size, sha256, storage_key, state, ready_at)
         VALUES ($1,$2,NULL,$3,$4,$4,'human','test-output','t.txt',$5,$6,$7,'ready',now())`,
        [
          id,
          seeded.projectId,
          seeded.manual.id,
          bob.id,
          bytes.byteLength,
          sha256Of(bytes),
          `${seeded.projectId}/human/${id}`,
        ],
      );

      const state = await orderState(seeded.pool, seeded.manual.id);
      const error = await expectApiError(
        submitHumanWork(deps(seeded), bob, seeded.projectId, seeded.manual.id, {
          summary: "拿自己贴的输出当验证",
          evidenceRefs: [id],
          expectedVersion: state.version,
        }),
        "VALIDATION_FAILED",
      );
      expect(error.details).toMatchObject({ refusal: "human-test-output" });
    });
  });

  it("treats the same artifact listed twice as one", async () => {
    await within({}, async (seeded) => {
      const id = await upload(seeded);
      const state = await orderState(seeded.pool, seeded.manual.id);
      const result = await submitHumanWork(
        deps(seeded),
        bob,
        seeded.projectId,
        seeded.manual.id,
        {
          summary: "同一条写了两遍",
          evidenceRefs: [id, id],
          expectedVersion: state.version,
        },
      );
      expect(result.submission.evidenceRefs).toEqual([id]);
    });
  });

  it("bounds how many references one submission may carry", async () => {
    await within({}, async (seeded) => {
      const refs = Array.from({ length: MAX_EVIDENCE_REFS + 1 }, (_, i) =>
        `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      );
      const state = await orderState(seeded.pool, seeded.manual.id);
      await expectApiError(
        submitHumanWork(deps(seeded), bob, seeded.projectId, seeded.manual.id, {
          summary: "太多引用",
          evidenceRefs: refs,
          expectedVersion: state.version,
        }),
        "VALIDATION_FAILED",
      );
    });
  });

  it("notices when a cited artifact changed after the submission", async () => {
    await within({}, async (seeded) => {
      const id = await upload(seeded);
      const before = await orderState(seeded.pool, seeded.manual.id);
      await submitHumanWork(deps(seeded), bob, seeded.projectId, seeded.manual.id, {
        summary: "钉住之后改了文件",
        evidenceRefs: [id],
        expectedVersion: before.version,
      });

      const submission = await readHumanSubmission(
        deps(seeded),
        bob,
        seeded.projectId,
        seeded.manual.id,
      );
      expect(submission).not.toBeNull();

      // Re-point the cited row at different bytes, as a tampering would.
      await seeded.pool.query("UPDATE artifacts SET sha256 = $2 WHERE id = $1", [
        id,
        "c".repeat(64),
      ]);

      const verdict = await evidenceStillMatches(seeded.pool, seeded.projectId, submission!);
      expect(verdict).toEqual({ matches: false, reason: "digest-mismatch" });
    });
  });
});

/* ------------------------------------------------------------------ */
/* 状态与幂等                                                          */
/* ------------------------------------------------------------------ */

describe("RP-W12 gating", () => {
  it("refuses an order that has not started", async () => {
    await within({ start: false }, async (seeded) => {
      const state = await orderState(seeded.pool, seeded.manual.id);
      expect(state.state).toBe("ready");
      const error = await expectApiError(
        submitHumanWork(deps(seeded), bob, seeded.projectId, seeded.manual.id, {
          summary: "还没开工就交",
          evidenceRefs: ["00000000-0000-4000-8000-000000000001"],
          expectedVersion: state.version,
        }),
        "VALIDATION_FAILED",
      );
      // The bad reference is reported before the state, so the person fixes the
      // file list first — but either way nothing moved.
      expect(error.details).toMatchObject({ refusal: "unknown-evidence" });
      expect(await orderState(seeded.pool, seeded.manual.id)).toEqual(state);
    });
  });

  it("refuses a stale version with the current one", async () => {
    await within({}, async (seeded) => {
      const id = await upload(seeded);
      const state = await orderState(seeded.pool, seeded.manual.id);
      expect(state.version).toBeGreaterThan(1);
      // Handing in version 1 is what a page opened before the start would send.
      const error = await expectApiError(
        submitHumanWork(deps(seeded), bob, seeded.projectId, seeded.manual.id, {
          summary: "拿着旧版本提交",
          evidenceRefs: [id],
          expectedVersion: 1,
        }),
        "STALE_VERSION",
      );
      expect(error.details).toMatchObject({ currentVersion: state.version });
    });
  });

  it("refuses an unpublished order", async () => {
    const { pool } = await freshSchema();
    try {
      const project = await createProject(
        alice,
        { slug: "gamma", name: "Gamma", timeZone: "Asia/Shanghai" },
        { pool },
      );
      await pool.query(
        "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1,$2,'author',$3)",
        [project.id, bob.id, alice.id],
      );
      const feature = await createFeature({ pool }, alice, project.id, {
        title: "未发布",
        ownerId: alice.id,
        summary: "",
      });
      const order = await createWorkOrder({ pool }, alice, project.id, {
        type: "development",
        title: "草稿单",
        goal: "g",
        scope: "s",
        deliverables: ["d"],
        criteria: ["AC-01"],
        featureId: feature.id,
        mode: "manual",
        commandKey: `wo-${keystore++}`,
      });
      // Force it into running so the only remaining objection is publication.
      // (No evidence is needed to reach the publication check: the two
      // structural checks run before the evidence list is even looked at.)
      await pool.query("UPDATE work_orders SET state = 'running' WHERE id = $1", [order.id]);
      const { rows } = await pool.query<{ version: number }>(
        "SELECT version FROM work_orders WHERE id = $1",
        [order.id],
      );

      const error = await expectApiError(
        submitHumanWork({ pool, now: () => NOW }, bob, project.id, order.id, {
          summary: "草稿也想交",
          evidenceRefs: ["00000000-0000-4000-8000-000000000001"],
          expectedVersion: rows[0]!.version,
        }),
        "VALIDATION_FAILED",
      );
      expect(error.details).toMatchObject({ field: "publishedRevision" });
    } finally {
      await pool.end();
    }
  });

  it("replays the same commandKey without writing a second submission", async () => {
    await within({}, async (seeded) => {
      const id = await upload(seeded);
      const state = await orderState(seeded.pool, seeded.manual.id);
      const input = {
        summary: "带幂等键的提交",
        evidenceRefs: [id],
        expectedVersion: state.version,
        commandKey: "submit-once",
      };
      const first = await submitHumanWork(
        deps(seeded),
        bob,
        seeded.projectId,
        seeded.manual.id,
        input,
      );
      const second = await submitHumanWork(
        deps(seeded),
        bob,
        seeded.projectId,
        seeded.manual.id,
        input,
      );

      expect(first.replayed).toBe(false);
      expect(second.replayed).toBe(true);
      expect(second.submission.submissionId).toBe(first.submission.submissionId);
      expect(await submitEventCount(seeded.pool, seeded.projectId, seeded.manual.id)).toBe(1);
    });
  });

  it("refuses the same commandKey used for different content", async () => {
    await within({}, async (seeded) => {
      const id = await upload(seeded);
      const state = await orderState(seeded.pool, seeded.manual.id);
      await submitHumanWork(deps(seeded), bob, seeded.projectId, seeded.manual.id, {
        summary: "第一次",
        evidenceRefs: [id],
        expectedVersion: state.version,
        commandKey: "same-key",
      });
      await expectApiError(
        submitHumanWork(deps(seeded), bob, seeded.projectId, seeded.manual.id, {
          summary: "换了内容但没换键",
          evidenceRefs: [id],
          expectedVersion: state.version,
          commandKey: "same-key",
        }),
        "IDEMPOTENCY_MISMATCH",
      );
    });
  });

  it("never marks the order done and writes no signature or verification", async () => {
    await within({}, async (seeded) => {
      const id = await upload(seeded);
      const state = await orderState(seeded.pool, seeded.manual.id);
      await submitHumanWork(deps(seeded), bob, seeded.projectId, seeded.manual.id, {
        summary: "做完交审",
        evidenceRefs: [id],
        expectedVersion: state.version,
      });

      const after = await orderState(seeded.pool, seeded.manual.id);
      expect(after.state).toBe("review");
      expect(after.state).not.toBe("done");

      // Neither of the two tables the review gate reads may gain a row here.
      for (const table of ["run_validation_runs", "delivery_reviews"]) {
        const { rows } = await seeded.pool.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ${table}`,
        );
        expect(Number(rows[0]!.n)).toBe(0);
      }

      // And the timeline event says "submitted", not "approved".
      const events = await readEvents(seeded.pool, seeded.projectId, { limit: 50 });
      const submission = events.events.find(
        (event) => event.type === HUMAN_SUBMIT_EVENT && event.resourceId === seeded.manual.id,
      );
      expect(submission).toBeDefined();
      expect(submission!.summary).toMatchObject({ toState: "review" });
    });
  });

  it("reports whether the form should be shown at all", async () => {
    await within({}, async (seeded) => {
      expect(await humanSubmitAvailable(seeded.pool, seeded.projectId, seeded.manual.id)).toBe(
        true,
      );
      // An agent order never takes a human submission, whatever its state.
      expect(await humanSubmitAvailable(seeded.pool, seeded.projectId, seeded.agent.id)).toBe(
        false,
      );
    });
  });

  it("hides the form once the order has left running", async () => {
    await within({}, async (seeded) => {
      const id = await upload(seeded);
      const state = await orderState(seeded.pool, seeded.manual.id);
      await submitHumanWork(deps(seeded), bob, seeded.projectId, seeded.manual.id, {
        summary: "交完表单就该收起",
        evidenceRefs: [id],
        expectedVersion: state.version,
      });
      expect(await humanSubmitAvailable(seeded.pool, seeded.projectId, seeded.manual.id)).toBe(
        false,
      );
    });
  });

  it("hides the form before the order has started", async () => {
    await within({ start: false }, async (seeded) => {
      expect(await humanSubmitAvailable(seeded.pool, seeded.projectId, seeded.manual.id)).toBe(
        false,
      );
    });
  });

  it("records the submission with evidence counts a reader can check", async () => {
    await within({}, async (seeded) => {
      const a = await upload(seeded);
      const b = await upload(seeded, { kind: "screenshot", filename: "s.png" });
      const state = await orderState(seeded.pool, seeded.manual.id);
      await submitHumanWork(deps(seeded), bob, seeded.projectId, seeded.manual.id, {
        summary: "两条证据",
        evidenceRefs: [a, b],
        expectedVersion: state.version,
      });

      const { rows } = await seeded.pool.query<{ summary: Record<string, unknown> }>(
        `SELECT summary FROM project_events
          WHERE project_id = $1 AND resource_id = $2 AND type = $3`,
        [seeded.projectId, seeded.manual.id, HUMAN_SUBMIT_EVENT],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.summary).toMatchObject({
        evidenceCount: 2,
        evidenceKinds: "attachment,screenshot",
        reusedFromOtherOrders: 0,
        fromState: "running",
        toState: "review",
      });
    });
  });
});
