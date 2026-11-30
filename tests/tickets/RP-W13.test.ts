import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile, readdir } from "node:fs/promises";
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
import { createPackage, updatePackageDraft } from "@rotaryphone/api/packages/draft";
import { publishPackage, setVerificationProfile } from "@rotaryphone/api/packages/publish";
import { readDependencies } from "@rotaryphone/api/work-orders/replace-dependencies";
import {
  ACTIVE_STATES,
  MAX_REASON_LENGTH,
  REPLACEABLE_STATES,
  REPLACEMENT_EVENT,
  REPLACEMENT_PERMISSION,
  REPLACE_FAILURES,
  listDependentsOf,
  listReplacements,
  readReplacement,
  recordReplacement,
  replacementAvailable,
  type ReplaceDeps,
} from "@rotaryphone/api/work-orders/replace-failed";
import path from "node:path";

/**
 * 替代工单：一张单停下了，工作交给另一张。
 *
 * 这组测试盯的是「替代」这件事本身能不能站得住：
 *
 *  1. 旧的失败单不动——它的状态、版本、失败证据都还是当时那一份；
 *  2. 替代必须有批准依据——不是调用方说「这一张被批准了」，而是某一份
 *     发布修订把它纳入了范围，且那份修订比旧单当初的更新；
 *  3. 改写依赖是原子且全局的——下游该等的人变了，接手人的前置也继承了，
 *     环在任何一半落库之前就被拒掉。
 */
const MIGRATIONS_DIR = fileURLToPath(new URL("../../infra/migrations/", import.meta.url));

/**
 * Every migration, read off disk.
 *
 * A hand-written list is a list of the migrations that existed when the test
 * was drafted; 073–076 arrived later and a stale list fails as
 * "relation does not exist" somewhere in the middle of an unrelated assertion.
 * `migrate` orders by each file's `-- depends-on:` header.
 */
async function readMigrationFiles(): Promise<MigrationFile[]> {
  const names = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith(".sql")).sort();
  const files: MigrationFile[] = [];
  for (const name of names) {
    files.push({
      id: name.replace(/\.sql$/, ""),
      sql: await readFile(path.join(MIGRATIONS_DIR, name), "utf8"),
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
      `RP-W13 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool }> {
  const schema = `rp_w13_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max });
  await migrate(pool, await readMigrationFiles());
  return { pool };
}

const alice: Principal = { kind: "human", id: "alice@example.test" };
const bob: Principal = { kind: "human", id: "bob@example.test" };
const carol: Principal = { kind: "human", id: "carol@example.test" };

const NOW = new Date("2026-11-30T02:00:00.000Z");

let keystore = 0;

interface Seeded {
  pool: Pool;
  projectId: string;
  featureId: string;
  /** Fails: the order whose work moves elsewhere. Published under revision 1. */
  failed: WorkOrder;
  /** Ready under revision 2: the approved replacement. */
  ready: WorkOrder;
  /** Waits on `failed`; the dependent that has to be rewired. */
  dependent: WorkOrder;
  /** The first delivery package approved `failed` + `dependent`; the second,
   *  published later, adds `ready`. Both start at revision 1. */
  revisions: { first: number; second: number };
  /** `failed` after publication bumped it (the number the caller must send). */
  failedVersion: number;
}

/**
 * The shape every test starts from.
 *
 * Note the *order of publication*: `ready` has to enter through a second
 * revision of the same delivery package. A replacement that reuses the old
 * revision would mean the plan never changed, and the command refuses exactly
 * that — so the fixture has to be a real amendment.
 */
async function seed(): Promise<Seeded> {
  const { pool } = await freshSchema();
  const project = await createProject(alice, { slug: "alpha", name: "Alpha", timeZone: "Asia/Shanghai" }, { pool });
  await pool.query(
    `INSERT INTO project_members (project_id, member_id, role, granted_by)
     VALUES ($1,$2,'author',$3), ($1,$4,'viewer',$3)`,
    [project.id, bob.id, alice.id, carol.id],
  );

  const feature = await createFeature({ pool }, alice, project.id, {
    title: "替代关系",
    ownerId: alice.id,
    summary: "",
  });

  const make = async (title: string): Promise<WorkOrder> =>
    createWorkOrder({ pool }, alice, project.id, {
      type: "development",
      title,
      goal: `${title} 目标`,
      scope: `${title} 范围`,
      deliverables: [`${title} 交付物`],
      criteria: ["AC-01 满足"],
      featureId: feature.id,
      commandKey: `wo-${keystore++}`,
    });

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

  const failed = await make("会失败的开发单");
  const dependent = await make("下游开发单");
  const ready = await make("接手的开发单");

  // --- revision 1: failed + dependent ------------------------------------
  const firstPkg = await createPackage({ pool }, alice, project.id, {
    featureId: feature.id,
    kind: "delivery",
    workOrderIds: [failed.id, dependent.id],
    commandKey: `pkg-${keystore++}`,
  });
  const first = await publishPackage({ pool }, alice, project.id, firstPkg.id, {
    commandKey: `pub-${keystore++}`,
  });

  await pool.query(
    `INSERT INTO work_order_dependencies (project_id, work_order_id, depends_on_id, required_artifacts, created_by)
     VALUES ($1,$2,$3,'[]'::jsonb,$4)`,
    [project.id, dependent.id, failed.id, alice.id],
  );

  // The failure happens after publication, which is the only way a published
  // order can reach a terminal-but-not-done state.
  await pool.query("UPDATE work_orders SET state = 'failed' WHERE id = $1", [failed.id]);

  // --- the amendment that adds the replacement ----------------------------
  //
  // A published package's draft is frozen, so the amendment is a *second*
  // delivery package in the same feature rather than an edit of the first one.
  // That is also the interesting shape for the command under test: the two
  // publications carry the same revision number (each package numbers its own
  // revisions from 1), so 「which one is newer」 can only be answered by the
  // publication time — comparing revision numbers would call them equal.
  const secondPkg = await createPackage({ pool }, alice, project.id, {
    featureId: feature.id,
    kind: "delivery",
    workOrderIds: [ready.id],
    commandKey: `pkg-${keystore++}`,
  });
  const second = await publishPackage({ pool }, alice, project.id, secondPkg.id, {
    commandKey: `pub-${keystore++}`,
  });

  const versioned = await pool.query<{ version: number }>(
    "SELECT version FROM work_orders WHERE project_id = $1 AND id = $2",
    [project.id, failed.id],
  );

  return {
    pool,
    projectId: project.id,
    featureId: feature.id,
    failed,
    ready,
    dependent,
    revisions: { first: first.revision, second: second.revision },
    failedVersion: versioned.rows[0]!.version,
  };
}

/** One test, one world: these commands move rows, and a shared fixture would
 *  make every test depend on the ones before it. */
async function within<T>(body: (seeded: Seeded) => Promise<T>): Promise<T> {
  const seeded = await seed();
  try {
    return await body(seeded);
  } finally {
    await seeded.pool.end();
  }
}

function deps(seeded: Seeded, overrides: Partial<ReplaceDeps> = {}): ReplaceDeps {
  return { pool: seeded.pool, now: () => NOW, ...overrides };
}

async function orderState(pool: Pool, workOrderId: string): Promise<{ state: string; version: number }> {
  const { rows } = await pool.query<{ state: string; version: number }>(
    "SELECT state, version FROM work_orders WHERE id = $1",
    [workOrderId],
  );
  const row = rows[0];
  if (row === undefined) throw new Error("work order vanished");
  return row;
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

/** The reason field of a refusal body, when the command attached one. */
function failureReason(error: ApiError): string | undefined {
  const details = error.details as { reason?: unknown } | undefined;
  return typeof details?.reason === "string" ? details.reason : undefined;
}

function replacementInput(seeded: Seeded, overrides: Record<string, unknown> = {}): never {
  return {
    reason: "开发单失败：依赖解析写错，修复版已重新发布",
    replacementId: seeded.ready.id,
    packageRevision: seeded.revisions.second,
    expectedVersion: seeded.failedVersion,
    ...overrides,
  } as never;
}

/* ------------------------------------------------------------------ */
/* 词汇                                                                */
/* ------------------------------------------------------------------ */

describe("RP-W13 vocabulary", () => {
  it("treats a finished or stopped order as replaceable, a busy one as not", () => {
    expect(REPLACEABLE_STATES).toEqual(["failed", "blocked", "done", "canceled"]);
    expect(ACTIVE_STATES).toContain("running");
    expect(ACTIVE_STATES).toContain("canceling");
    // The two sets are disjoint: an order is either still working or finished,
    // never both, and the command branches on exactly that.
    for (const state of ACTIVE_STATES) {
      expect(REPLACEABLE_STATES).not.toContain(state);
    }
  });

  it("requires the permission that edits the plan", () => {
    // `workOrder.human` would let the person whose order failed re-point the
    // plan; rewiring prerequisites is plan editing.
    expect(REPLACEMENT_PERMISSION).toBe("workOrder.write");
  });

  it("names one event type the timeline accepts", () => {
    expect(REPLACEMENT_EVENT).toBe("work_order.replaced");
    expect(REPLACEMENT_EVENT).toMatch(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
  });

  it("keeps every refusal a separate value", () => {
    expect(new Set(REPLACE_FAILURES).size).toBe(REPLACE_FAILURES.length);
    for (const reason of ["original-still-active", "already-replaced", "revision-not-newer", "cycle"]) {
      expect(REPLACE_FAILURES).toContain(reason);
    }
  });

  it("caps the reason at a length the timeline can carry", () => {
    expect(MAX_REASON_LENGTH).toBe(500);
  });
});

/* ------------------------------------------------------------------ */
/* 记录替代                                                            */
/* ------------------------------------------------------------------ */

describe("RP-W13 replacement", () => {
  it("records the relation and leaves the failed order exactly as it was", async () => {
    await within(async (seeded) => {
      const before = await orderState(seeded.pool, seeded.failed.id);

      // `workOrder.write`, not `workOrder.human`: rewiring the plan's
      // prerequisites is plan editing, and the person whose order failed is an
      // author, so they cannot do it to themselves.
      const result = await recordReplacement(
        deps(seeded),
        alice,
        seeded.projectId,
        seeded.failed.id,
        replacementInput(seeded),
      );

      expect(result.duplicate).toBe(false);
      expect(result.replacement.originalId).toBe(seeded.failed.id);
      expect(result.replacement.replacementId).toBe(seeded.ready.id);
      expect(result.replacement.packageRevision).toBe(seeded.revisions.second);
      expect(result.replacement.recordedBy).toBe(alice.id);
      expect(result.replacement.originalVersion).toBe(before.version);

      // The whole point: A is untouched. Not reopened, not renamed, not
      // version-bumped — its failure evidence still describes a failed order.
      const after = await orderState(seeded.pool, seeded.failed.id);
      expect(after).toEqual(before);
    });
  });

  it("carries the approving publication, not just a revision number", async () => {
    await within(async (seeded) => {
      const result = await recordReplacement(
        deps(seeded),
        alice,
        seeded.projectId,
        seeded.failed.id,
        replacementInput(seeded),
      );

      const { rows } = await seeded.pool.query<{ snapshot: unknown; revision: number }>(
        "SELECT snapshot, revision FROM package_publications WHERE id = $1",
        [result.replacement.publicationId],
      );
      const publication = rows[0];
      expect(publication).toBeDefined();
      expect(publication!.revision).toBe(seeded.revisions.second);
      const snapshot = publication!.snapshot as { orders?: { workOrderId?: string }[] };
      expect(snapshot.orders?.map((order) => order.workOrderId)).toContain(seeded.ready.id);
    });
  });

  it("moves every dependent edge from the original to the replacement", async () => {
    await within(async (seeded) => {
      const result = await recordReplacement(
        deps(seeded),
        alice,
        seeded.projectId,
        seeded.failed.id,
        replacementInput(seeded),
      );
      expect(result.movedDependents).toEqual([seeded.dependent.id]);

      const view = await readDependencies(deps(seeded), alice, seeded.projectId, seeded.dependent.id);
      expect(view.dependencies.map((edge) => edge.dependsOnId)).toEqual([seeded.ready.id]);

      // And nothing waits on the failed order any more.
      const stillWaiting = await seeded.pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM work_order_dependencies WHERE depends_on_id = $1",
        [seeded.failed.id],
      );
      expect(stillWaiting.rows[0]?.count).toBe("0");
    });
  });

  it("gives the replacement the original's prerequisites", async () => {
    await within(async (seeded) => {
      // A second prerequisite on the failed order that the replacement must
      // inherit — otherwise the successor starts before the thing the
      // predecessor was waiting for, a silent weakening of the plan.
      const upstream = await createWorkOrder({ pool: seeded.pool }, alice, seeded.projectId, {
        type: "development",
        title: "上游开发单",
        goal: "上游目标",
        scope: "上游范围",
        deliverables: ["上游交付"],
        criteria: ["AC-01 满足"],
        featureId: seeded.featureId,
        commandKey: `wo-up-${keystore++}`,
      });
      await seeded.pool.query(
        `INSERT INTO work_order_dependencies (project_id, work_order_id, depends_on_id, required_artifacts, created_by)
         VALUES ($1,$2,$3,'["spec.md"]'::jsonb,$4)`,
        [seeded.projectId, seeded.failed.id, upstream.id, alice.id],
      );

      const result = await recordReplacement(
        deps(seeded),
        alice,
        seeded.projectId,
        seeded.failed.id,
        replacementInput(seeded),
      );
      expect(result.inheritedDependencies).toEqual([upstream.id]);

      const view = await readDependencies(deps(seeded), alice, seeded.projectId, seeded.ready.id);
      const inherited = view.dependencies.find((edge) => edge.dependsOnId === upstream.id);
      expect(inherited?.requiredArtifacts).toEqual(["spec.md"]);
    });
  });

  it("does not overwrite a prerequisite the replacement already declared", async () => {
    await within(async (seeded) => {
      const upstream = await createWorkOrder({ pool: seeded.pool }, alice, seeded.projectId, {
        type: "development",
        title: "上游开发单",
        goal: "上游目标",
        scope: "上游范围",
        deliverables: ["上游交付"],
        criteria: ["AC-01 满足"],
        featureId: seeded.featureId,
        commandKey: `wo-up-${keystore++}`,
      });
      // The failed order waits on upstream with one artefact...
      await seeded.pool.query(
        `INSERT INTO work_order_dependencies (project_id, work_order_id, depends_on_id, required_artifacts, created_by)
         VALUES ($1,$2,$3,'["old.md"]'::jsonb,$4)`,
        [seeded.projectId, seeded.failed.id, upstream.id, alice.id],
      );
      // ...and the replacement already declared its own, stricter, requirement.
      await seeded.pool.query(
        `INSERT INTO work_order_dependencies (project_id, work_order_id, depends_on_id, required_artifacts, created_by)
         VALUES ($1,$2,$3,'["new.md"]'::jsonb,$4)`,
        [seeded.projectId, seeded.ready.id, upstream.id, alice.id],
      );

      const result = await recordReplacement(
        deps(seeded),
        alice,
        seeded.projectId,
        seeded.failed.id,
        replacementInput(seeded),
      );
      expect(result.inheritedDependencies).toEqual([]);

      const view = await readDependencies(deps(seeded), alice, seeded.projectId, seeded.ready.id);
      const edge = view.dependencies.find((item) => item.dependsOnId === upstream.id);
      // The declared requirement wins: an inherited edge must not relax a
      // requirement somebody wrote down on purpose.
      expect(edge?.requiredArtifacts).toEqual(["new.md"]);
    });
  });

  it("writes one timeline event naming both orders and the reason", async () => {
    await within(async (seeded) => {
      await recordReplacement(deps(seeded), alice, seeded.projectId, seeded.failed.id, replacementInput(seeded));

      const { rows } = await seeded.pool.query<{ summary: Record<string, unknown> }>(
        "SELECT summary FROM project_events WHERE project_id = $1 AND resource_id = $2 AND type = $3",
        [seeded.projectId, seeded.failed.id, REPLACEMENT_EVENT],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.summary["replacementId"]).toBe(seeded.ready.id);
      expect(rows[0]!.summary["packageRevision"]).toBe(seeded.revisions.second);
    });
  });

  it("answers a repeated request with the record it already has", async () => {
    await within(async (seeded) => {
      const first = await recordReplacement(
        deps(seeded),
        alice,
        seeded.projectId,
        seeded.failed.id,
        replacementInput(seeded),
      );
      const again = await recordReplacement(
        deps(seeded),
        alice,
        seeded.projectId,
        seeded.failed.id,
        replacementInput(seeded),
      );
      expect(again.duplicate).toBe(true);
      expect(again.replacement.id).toBe(first.replacement.id);

      // One row, one event: a retry is not a second replacement.
      const { rows } = await seeded.pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM work_order_replacements WHERE original_id = $1",
        [seeded.failed.id],
      );
      expect(rows[0]?.count).toBe("1");
    });
  });

  it("refuses a second replacement for the same original", async () => {
    await within(async (seeded) => {
      await recordReplacement(deps(seeded), alice, seeded.projectId, seeded.failed.id, replacementInput(seeded));

      const other = await createWorkOrder({ pool: seeded.pool }, alice, seeded.projectId, {
        type: "development",
        title: "另一个候选",
        goal: "目标",
        scope: "范围",
        deliverables: ["交付"],
        criteria: ["AC-01 满足"],
        featureId: seeded.featureId,
        commandKey: `wo-other-${keystore++}`,
      });
      await seeded.pool.query("UPDATE work_orders SET state = 'ready', published_revision = $2 WHERE id = $1", [
        other.id,
        seeded.revisions.second,
      ]);

      const error = await expectApiError(
        recordReplacement(deps(seeded), alice, seeded.projectId, seeded.failed.id, replacementInput(seeded, {
          replacementId: other.id,
        })),
        "CONFLICT",
      );
      expect(failureReason(error)).toBe("already-replaced");
    });
  });

  it("replays a command key without writing a second row", async () => {
    await within(async (seeded) => {
      const input = replacementInput(seeded, { commandKey: "replace-1" });
      const first = await recordReplacement(deps(seeded), alice, seeded.projectId, seeded.failed.id, input);
      const replayed = await recordReplacement(deps(seeded), alice, seeded.projectId, seeded.failed.id, input);

      expect(replayed.replayed).toBe(true);
      expect(replayed.replacement.id).toBe(first.replacement.id);
      const { rows } = await seeded.pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM work_order_replacements",
      );
      expect(rows[0]?.count).toBe("1");
    });
  });
});

/* ------------------------------------------------------------------ */
/* 拒绝                                                                */
/* ------------------------------------------------------------------ */

describe("RP-W13 refusals", () => {
  it("refuses while the original is still working", async () => {
    await within(async (seeded) => {
      await seeded.pool.query("UPDATE work_orders SET state = 'running' WHERE id = $1", [seeded.failed.id]);
      const error = await expectApiError(
        recordReplacement(deps(seeded), alice, seeded.projectId, seeded.failed.id, replacementInput(seeded)),
        "CONFLICT",
      );
      expect(failureReason(error)).toBe("original-still-active");
    });
  });

  it("refuses an original that is not in a replaceable state", async () => {
    await within(async (seeded) => {
      // `draft` is not failed/blocked/done/canceled — and it is not active
      // either, so it has to be refused by the second branch with its own reason.
      await seeded.pool.query("UPDATE work_orders SET state = 'draft' WHERE id = $1", [seeded.failed.id]);
      const error = await expectApiError(
        recordReplacement(deps(seeded), alice, seeded.projectId, seeded.failed.id, replacementInput(seeded)),
        "VALIDATION_FAILED",
      );
      expect(failureReason(error)).toBe("not-replaceable");
    });
  });

  it("refuses a replacement that is not ready to take work", async () => {
    await within(async (seeded) => {
      await seeded.pool.query("UPDATE work_orders SET state = 'draft' WHERE id = $1", [seeded.ready.id]);
      const error = await expectApiError(
        recordReplacement(deps(seeded), alice, seeded.projectId, seeded.failed.id, replacementInput(seeded)),
        "VALIDATION_FAILED",
      );
      expect(failureReason(error)).toBe("replacement-not-ready");
    });
  });

  it("refuses a revision that does not match what the replacement was published under", async () => {
    await within(async (seeded) => {
      const error = await expectApiError(
        recordReplacement(deps(seeded), alice, seeded.projectId, seeded.failed.id, replacementInput(seeded, {
          packageRevision: seeded.revisions.second + 3,
        })),
        "VALIDATION_FAILED",
      );
      // The order records the revision it is published under; a number that is
      // not that one is stale, and saying so is more useful than "not found".
      expect(failureReason(error)).toBe("revision-mismatch");
    });
  });

  it("refuses a replacement approved by a publication older than the original's", async () => {
    await within(async (seeded) => {
      // Both packages number their revisions from 1, so "revision 2 beats
      // revision 1" is not a comparison that exists here. What does exist is
      // publication order: approve the failed order afterwards and the
      // replacement — approved earlier — stops being an amendment of it.
      const later = new Date(Date.now() + 10 * 60_000);
      const pkgId = crypto.randomUUID();
      await seeded.pool.query(
        `INSERT INTO task_packages (id, project_id, feature_id, kind, state, revision, version, created_by)
         VALUES ($1,$2,$3,'delivery','published',1,1,$4)`,
        [pkgId, seeded.projectId, seeded.featureId, alice.id],
      );
      await seeded.pool.query(
        `INSERT INTO package_publications
           (id, project_id, package_id, feature_id, kind, revision, sha256, snapshot,
            policy_version, published_by, published_at)
         VALUES ($1,$2,$3,$4,'delivery',1,$5,$6::jsonb,1,$7,$8)`,
        [
          crypto.randomUUID(),
          seeded.projectId,
          pkgId,
          seeded.featureId,
          "0".repeat(64),
          JSON.stringify({ orders: [{ workOrderId: seeded.failed.id }] }),
          alice.id,
          later,
        ],
      );
      await seeded.pool.query("UPDATE work_orders SET published_revision = 1 WHERE id = $1", [seeded.failed.id]);

      const error = await expectApiError(
        recordReplacement(deps(seeded), alice, seeded.projectId, seeded.failed.id, replacementInput(seeded)),
        "VALIDATION_FAILED",
      );
      expect(failureReason(error)).toBe("revision-not-newer");
    });
  });

  it("refuses a revision borrowed from another feature", async () => {
    await within(async (seeded) => {
      // Same revision *number*, different package. Without the feature scoping
      // this would look like an approval.
      const otherFeature = await createFeature({ pool: seeded.pool }, alice, seeded.projectId, {
        title: "另一个功能",
        ownerId: alice.id,
        summary: "",
      });
      const stray = await createWorkOrder({ pool: seeded.pool }, alice, seeded.projectId, {
        type: "development",
        title: "别处的单",
        goal: "目标",
        scope: "范围",
        deliverables: ["交付"],
        criteria: ["AC-01 满足"],
        featureId: otherFeature.id,
        commandKey: `wo-stray-${keystore++}`,
      });
      // Same revision *number*, different feature, and nothing published over
      // there. Without feature scoping this would look like an approval.
      await seeded.pool.query(
        "UPDATE work_orders SET state = 'ready', published_revision = $2 WHERE id = $1",
        [stray.id, seeded.revisions.second],
      );

      const error = await expectApiError(
        recordReplacement(deps(seeded), alice, seeded.projectId, seeded.failed.id, replacementInput(seeded, {
          replacementId: stray.id,
          packageRevision: seeded.revisions.second,
        })),
        "VALIDATION_FAILED",
      );
      expect(failureReason(error)).toBe("package-mismatch");
    });
  });

  it("refuses a replacement order from another project as missing", async () => {
    await within(async (seeded) => {
      const other = await createProject(alice, { slug: "beta", name: "Beta", timeZone: "Asia/Shanghai" }, {
        pool: seeded.pool,
      });
      const otherFeature = await createFeature({ pool: seeded.pool }, alice, other.id, {
        title: "别项目的功能",
        ownerId: alice.id,
        summary: "",
      });
      const stranger = await createWorkOrder({ pool: seeded.pool }, alice, other.id, {
        type: "development",
        title: "别项目的单",
        goal: "目标",
        scope: "范围",
        deliverables: ["交付"],
        criteria: ["AC-01 满足"],
        featureId: otherFeature.id,
        commandKey: `wo-x-${keystore++}`,
      });
      // NOT_FOUND rather than a cross-project validation error: the caller may
      // not learn which project an id belongs to.
      await expectApiError(
        recordReplacement(deps(seeded), alice, seeded.projectId, seeded.failed.id, replacementInput(seeded, {
          replacementId: stranger.id,
        })),
        "NOT_FOUND",
      );
    });
  });

  it("refuses an order replacing itself", async () => {
    await within(async (seeded) => {
      await expectApiError(
        recordReplacement(deps(seeded), alice, seeded.projectId, seeded.failed.id, replacementInput(seeded, {
          replacementId: seeded.failed.id,
        })),
        "VALIDATION_FAILED",
      );
    });
  });

  it("refuses a stale expected version", async () => {
    await within(async (seeded) => {
      const current = await orderState(seeded.pool, seeded.failed.id);
      const error = await expectApiError(
        recordReplacement(deps(seeded), alice, seeded.projectId, seeded.failed.id, replacementInput(seeded, {
          expectedVersion: current.version + 4,
        })),
        "STALE_VERSION",
      );
      const details = error.details as { currentVersion?: number };
      expect(details.currentVersion).toBe(current.version);
    });
  });

  it("refuses a move that would close a cycle", async () => {
    await within(async (seeded) => {
      // The replacement waits on the dependent; moving the dependent's edge from
      // the failed order onto the replacement closes failed→…→replacement→dependent.
      await seeded.pool.query(
        `INSERT INTO work_order_dependencies (project_id, work_order_id, depends_on_id, required_artifacts, created_by)
         VALUES ($1,$2,$3,'[]'::jsonb,$4)`,
        [seeded.projectId, seeded.ready.id, seeded.dependent.id, alice.id],
      );

      const error = await expectApiError(
        recordReplacement(deps(seeded), alice, seeded.projectId, seeded.failed.id, replacementInput(seeded)),
        "VALIDATION_FAILED",
      );
      expect(failureReason(error)).toBe("cycle");

      // And nothing was half-written: the edge is still on the failed order.
      const view = await readDependencies(deps(seeded), alice, seeded.projectId, seeded.dependent.id);
      expect(view.dependencies.map((edge) => edge.dependsOnId)).toEqual([seeded.failed.id]);
    });
  });

  it("refuses an empty reason", async () => {
    await within(async (seeded) => {
      await expectApiError(
        recordReplacement(deps(seeded), alice, seeded.projectId, seeded.failed.id, replacementInput(seeded, {
          reason: "   ",
        })),
        "VALIDATION_FAILED",
      );
    });
  });

  it("refuses a viewer who may read but not edit the plan", async () => {
    await within(async (seeded) => {
      await expectApiError(
        recordReplacement(deps(seeded), carol, seeded.projectId, seeded.failed.id, replacementInput(seeded)),
        "FORBIDDEN",
      );
    });
  });

  it("keeps the table append-only", async () => {
    await within(async (seeded) => {
      const result = await recordReplacement(
        deps(seeded),
        alice,
        seeded.projectId,
        seeded.failed.id,
        replacementInput(seeded),
      );
      // Evidence that can be rewritten cannot prove who took over.
      await expect(
        seeded.pool.query("UPDATE work_order_replacements SET reason = '改过' WHERE id = $1", [
          result.replacement.id,
        ]),
      ).rejects.toBeInstanceOf(Error);
      await expect(
        seeded.pool.query("DELETE FROM work_order_replacements WHERE id = $1", [result.replacement.id]),
      ).rejects.toBeInstanceOf(Error);
    });
  });
});

/* ------------------------------------------------------------------ */
/* 读                                                                  */
/* ------------------------------------------------------------------ */

describe("RP-W13 reading", () => {
  it("reads the replacement for one order, and null when there is none", async () => {
    await within(async (seeded) => {
      expect(await readReplacement(deps(seeded), alice, seeded.projectId, seeded.failed.id)).toBeNull();

      await recordReplacement(deps(seeded), alice, seeded.projectId, seeded.failed.id, replacementInput(seeded));
      const found = await readReplacement(deps(seeded), alice, seeded.projectId, seeded.failed.id);
      expect(found?.replacementId).toBe(seeded.ready.id);
    });
  });

  it("lists replacements by replacement order as well as by project", async () => {
    await within(async (seeded) => {
      await recordReplacement(deps(seeded), alice, seeded.projectId, seeded.failed.id, replacementInput(seeded));

      expect(await listReplacements(deps(seeded), alice, seeded.projectId)).toHaveLength(1);
      const byReplacement = await listReplacements(deps(seeded), alice, seeded.projectId, {
        replacementId: seeded.ready.id,
      });
      expect(byReplacement).toHaveLength(1);
      const unrelated = await listReplacements(deps(seeded), alice, seeded.projectId, {
        replacementId: seeded.dependent.id,
      });
      expect(unrelated).toHaveLength(0);
    });
  });

  it("previews the dependents that would move", async () => {
    await within(async (seeded) => {
      const dependents = await listDependentsOf(deps(seeded), alice, seeded.projectId, seeded.failed.id);
      expect(dependents).toEqual([{ workOrderId: seeded.dependent.id, state: "ready" }]);
    });
  });

  it("says why an order cannot be replaced yet", async () => {
    await within(async (seeded) => {
      const open = await replacementAvailable(deps(seeded), alice, seeded.projectId, seeded.failed.id);
      expect(open.available).toBe(true);
      expect(open.blockers).toEqual([]);

      await recordReplacement(deps(seeded), alice, seeded.projectId, seeded.failed.id, replacementInput(seeded));
      const after = await replacementAvailable(deps(seeded), alice, seeded.projectId, seeded.failed.id);
      expect(after.available).toBe(false);
      expect(after.blockers.map((blocker) => blocker.code)).toContain("already-replaced");
    });
  });

  it("does not let a viewer record a replacement", async () => {
    await within(async (seeded) => {
      // Reading is allowed for a viewer; the availability preview is a read.
      const preview = await replacementAvailable(deps(seeded), carol, seeded.projectId, seeded.failed.id);
      expect(preview.available).toBe(true);
      // But the command is not.
      await expectApiError(
        recordReplacement(deps(seeded), carol, seeded.projectId, seeded.failed.id, replacementInput(seeded)),
        "FORBIDDEN",
      );
    });
  });
});
