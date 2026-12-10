import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";
import { ApiError } from "@rotaryphone/api/http/errors";
import type { Principal } from "@rotaryphone/api/auth/principal";
import { createProject } from "@rotaryphone/api/projects/create";
import { updateMember } from "@rotaryphone/api/projects/membership";
import { createFeature } from "@rotaryphone/api/features/mutations";
import { createDocument, saveRevision, type DocumentDeps } from "@rotaryphone/api/documents/revision";
import {
  criteriaByRevision,
  criteriaForRevisions,
  criteriaHistory,
  currentCriteria,
  diffCriteria,
  resolveCitedCriterion,
} from "@rotaryphone/api/documents/criteria";

/**
 * The mirror table is filled by a trigger, so the interesting cases are the ones
 * where a *stored* revision would be ambiguous: two criteria with the same id,
 * a criterion with no id, a bare string. Those must fail at write time, not when
 * someone tries to cite the id later.
 */
const MIGRATIONS: ReadonlyArray<[string, string]> = [
  ["010-projects", "010-projects.sql"],
  ["011-command-receipts", "011-command-receipts.sql"],
  ["012-project-events", "012-project-events.sql"],
  ["020-milestones", "020-milestones.sql"],
  ["021-features", "021-features.sql"],
  ["022-document-revisions", "022-document-revisions.sql"],
  ["024-acceptance-criteria", "024-acceptance-criteria.sql"],
  ["078-command-receipt-scope", "078-command-receipt-scope.sql"],
];

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-D05 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool; schema: string }> {
  const schema = `rp_d05_${process.pid}_${schemaCounter++}`;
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
  return { pool, schema };
}

const alice: Principal = { kind: "human", id: "alice@example.test" };
const bob: Principal = { kind: "human", id: "bob@example.test" };
const reader: Principal = { kind: "human", id: "reader@example.test" };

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

interface Ctx {
  pool: Pool;
  deps: DocumentDeps;
  projectId: string;
  documentId: string;
}

async function seed(): Promise<Ctx> {
  const { pool } = await freshSchema();
  const deps: DocumentDeps = { pool };
  const project = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
  await updateMember(deps, alice, project.id, bob.id, { role: "author", expectedVersion: 1 });
  await updateMember(deps, alice, project.id, reader.id, { role: "viewer", expectedVersion: 2 });
  const feature = await createFeature(deps, alice, project.id, { title: "排期展示", ownerId: alice.id });
  const document = await createDocument(deps, alice, project.id, {
    scope: "feature",
    kind: "requirement",
    featureId: feature.id,
    title: "功能页显示未开发项的排期",
    body: "# 需求\n\n展示预计开始时间。\n",
    commandKey: "doc-create",
  });
  return { pool, deps, projectId: project.id, documentId: document.id };
}

const AC1 = { stableId: "AC-042-01", description: "待排期标识", required: true };
const AC2 = { stableId: "AC-042-02", description: "有日期时展示依赖", required: true };

async function saveCriteria(ctx: Ctx, expectedVersion: number, criteria: unknown[], key: string) {
  return saveRevision(ctx.deps, alice, ctx.projectId, ctx.documentId, {
    expectedVersion,
    body: `# 需求 v${expectedVersion + 1}\n`,
    structured: { criteria },
    commandKey: key,
  });
}

describe("RP-D05 write validation", () => {
  it("stores criteria with the revision and indexes them", async () => {
    const ctx = await seed();
    await saveCriteria(ctx, 1, [AC1, AC2], "r2");
    const page = await criteriaByRevision(ctx.deps, alice, ctx.projectId, ctx.documentId, 2);
    expect(page.criteria.map((criterion) => criterion.stableId)).toEqual(["AC-042-01", "AC-042-02"]);
    expect(page.criteria[0]?.description).toBe("待排期标识");
    expect(page.criteria[0]?.required).toBe(true);
    expect(page.criteria.map((criterion) => criterion.ordinal)).toEqual([0, 1]);
    await ctx.pool.end();
  });

  it("refuses two criteria with the same id in one revision", async () => {
    const ctx = await seed();
    const error = await expectApiError(
      saveCriteria(ctx, 1, [AC1, { ...AC2, stableId: "AC-042-01" }], "dup"),
      "VALIDATION_FAILED",
    );
    expect(error.message).toContain("AC-042-01");
    expect(error.message).toContain("重复");
    await ctx.pool.end();
  });

  it("refuses an empty description", async () => {
    const ctx = await seed();
    const error = await expectApiError(
      saveCriteria(ctx, 1, [{ ...AC1, description: "   " }], "blank"),
      "VALIDATION_FAILED",
    );
    expect((error.details as { field?: string }).field).toContain("description");
    await ctx.pool.end();
  });

  it("refuses a criterion without an id", async () => {
    const ctx = await seed();
    await expectApiError(
      saveCriteria(ctx, 1, [{ description: "没有标识" }], "no-id"),
      "VALIDATION_FAILED",
    );
    await ctx.pool.end();
  });

  it("refuses a bare string: it cannot keep its identity", async () => {
    const ctx = await seed();
    const error = await expectApiError(saveCriteria(ctx, 1, ["待排期标识"], "bare"), "VALIDATION_FAILED");
    expect(error.message).toContain("stableId");
    await ctx.pool.end();
  });

  it("refuses an id that does not look like AC-042-01", async () => {
    const ctx = await seed();
    await expectApiError(
      saveCriteria(ctx, 1, [{ stableId: "criterion one", description: "x" }], "shape"),
      "VALIDATION_FAILED",
    );
    await ctx.pool.end();
  });

  it("refuses a non-boolean required", async () => {
    const ctx = await seed();
    await expectApiError(
      saveCriteria(ctx, 1, [{ ...AC1, required: "yes" }], "required-type"),
      "VALIDATION_FAILED",
    );
    await ctx.pool.end();
  });

  it("keeps the database trigger as a backstop for direct inserts", async () => {
    const ctx = await seed();
    await expect(
      ctx.pool.query(
        `INSERT INTO document_revisions
           (document_id, project_id, rev, sha256, body, structured, byte_size, review_status, author)
         VALUES ($1, $2, 9, repeat('a',64), 'b',
                 '{"criteria":[{"stableId":"AC-042-01","description":"x"},{"stableId":"AC-042-01","description":"y"}]}'::jsonb,
                 1, 'draft', 'x')`,
        [ctx.documentId, ctx.projectId],
      ),
    ).rejects.toThrow(/appears twice/);
    await ctx.pool.end();
  });
});

describe("RP-D05 evolution across revisions", () => {
  it("supports the same id across revisions with changed wording", async () => {
    const ctx = await seed();
    await saveCriteria(ctx, 1, [AC1, AC2], "r2");
    await saveCriteria(ctx, 2, [
      { ...AC1, description: "未排期时显示「待排期」标识" },
      AC2,
      { stableId: "AC-042-03", description: "逾期依赖高亮", required: false },
    ], "r3");

    const history = await criteriaHistory(ctx.deps, alice, ctx.projectId, ctx.documentId, "AC-042-01");
    expect(history.map((criterion) => criterion.rev)).toEqual([2, 3]);
    expect(history[0]?.description).toBe("待排期标识");
    expect(history[1]?.description).toBe("未排期时显示「待排期」标识");
    await ctx.pool.end();
  });

  it("diffs add, remove and reword separately", async () => {
    const ctx = await seed();
    await saveCriteria(ctx, 1, [AC1, AC2], "r2");
    await saveCriteria(ctx, 2, [
      { ...AC1, required: false },
      { stableId: "AC-042-03", description: "新增标准" },
    ], "r3");

    const diff = await diffCriteria(ctx.deps, alice, ctx.projectId, ctx.documentId, 2, 3);
    expect(diff.added.map((criterion) => criterion.stableId)).toEqual(["AC-042-03"]);
    expect(diff.removed.map((criterion) => criterion.stableId)).toEqual(["AC-042-02"]);
    expect(diff.changed.map((entry) => entry.stableId)).toEqual(["AC-042-01"]);
    expect(diff.changed[0]?.before.required).toBe(true);
    expect(diff.changed[0]?.after.required).toBe(false);
    expect(diff.unchanged).toEqual([]);
    await ctx.pool.end();
  });

  it("reads several revisions in one query", async () => {
    const ctx = await seed();
    await saveCriteria(ctx, 1, [AC1], "r2");
    await saveCriteria(ctx, 2, [AC1, AC2], "r3");
    const grouped = await criteriaForRevisions(ctx.deps, alice, ctx.projectId, ctx.documentId, [2, 3]);
    expect([...grouped.keys()]).toEqual([2, 3]);
    expect(grouped.get(3)?.map((criterion) => criterion.stableId)).toEqual(["AC-042-01", "AC-042-02"]);
    await ctx.pool.end();
  });

  it("returns an empty list for a revision with no criteria", async () => {
    const ctx = await seed();
    const page = await criteriaByRevision(ctx.deps, alice, ctx.projectId, ctx.documentId, 1);
    expect(page.criteria).toEqual([]);
    await ctx.pool.end();
  });
});

describe("RP-D05 visibility", () => {
  it("hides unsigned criteria from a reader", async () => {
    const ctx = await seed();
    await saveCriteria(ctx, 1, [AC1], "r2");
    await expectApiError(
      criteriaByRevision(ctx.deps, reader, ctx.projectId, ctx.documentId, 2),
      "NOT_FOUND",
    );
    expect(await criteriaHistory(ctx.deps, reader, ctx.projectId, ctx.documentId, "AC-042-01")).toEqual([]);
    await ctx.pool.end();
  });

  it("shows approved criteria to a reader", async () => {
    const ctx = await seed();
    await saveCriteria(ctx, 1, [AC1], "r2");
    await ctx.pool.query("UPDATE documents SET status = 'approved', approved_rev = 2 WHERE id = $1", [
      ctx.documentId,
    ]);
    const page = await criteriaByRevision(ctx.deps, reader, ctx.projectId, ctx.documentId, 2);
    expect(page.criteria.map((criterion) => criterion.stableId)).toEqual(["AC-042-01"]);
    await ctx.pool.end();
  });

  it("gives a reader the signed revision from currentCriteria, not the draft", async () => {
    const ctx = await seed();
    await saveCriteria(ctx, 1, [AC1], "r2");
    await ctx.pool.query("UPDATE documents SET status = 'approved', approved_rev = 2 WHERE id = $1", [
      ctx.documentId,
    ]);
    await saveCriteria(ctx, 2, [AC1, AC2], "r3");

    const forWriter = await currentCriteria(ctx.deps, alice, ctx.projectId, ctx.documentId);
    expect(forWriter.rev).toBe(3);
    expect(forWriter.criteria).toHaveLength(2);

    const forReader = await currentCriteria(ctx.deps, reader, ctx.projectId, ctx.documentId);
    expect(forReader.rev).toBe(2);
    expect(forReader.criteria).toHaveLength(1);
    await ctx.pool.end();
  });

  it("404s for a document in another project", async () => {
    const ctx = await seed();
    const other = await createProject(alice, { slug: "beta", name: "Beta" }, { pool: ctx.pool });
    await expectApiError(
      criteriaByRevision(ctx.deps, alice, other.id, ctx.documentId, 1),
      "NOT_FOUND",
    );
    await ctx.pool.end();
  });
});

describe("RP-D05 citations", () => {
  it("resolves a cited criterion to the revision that stated it", async () => {
    const ctx = await seed();
    const saved = await saveCriteria(ctx, 1, [AC1, AC2], "r2");
    const resolved = await resolveCitedCriterion(ctx.deps, alice, ctx.projectId, {
      documentId: ctx.documentId,
      revisionNo: 2,
      sha256: saved.sha256,
      stableId: "AC-042-02",
    });
    expect(resolved.criterion.description).toBe("有日期时展示依赖");
    expect(resolved.sha256).toBe(saved.sha256);
    await ctx.pool.end();
  });

  it("refuses a citation whose hash does not match", async () => {
    const ctx = await seed();
    await saveCriteria(ctx, 1, [AC1], "r2");
    const error = await expectApiError(
      resolveCitedCriterion(ctx.deps, alice, ctx.projectId, {
        documentId: ctx.documentId,
        revisionNo: 2,
        sha256: "0".repeat(64),
        stableId: "AC-042-01",
      }),
      "CONFLICT",
    );
    expect(error.message).toContain("哈希");
    await ctx.pool.end();
  });

  it("refuses a stable id the revision never stated", async () => {
    const ctx = await seed();
    await saveCriteria(ctx, 1, [AC1], "r2");
    await expectApiError(
      resolveCitedCriterion(ctx.deps, alice, ctx.projectId, {
        documentId: ctx.documentId,
        revisionNo: 2,
        stableId: "AC-042-99",
      }),
      "NOT_FOUND",
    );
    await ctx.pool.end();
  });

  it("resolves without a hash when the caller only has the id", async () => {
    const ctx = await seed();
    await saveCriteria(ctx, 1, [AC1], "r2");
    const resolved = await resolveCitedCriterion(ctx.deps, alice, ctx.projectId, {
      documentId: ctx.documentId,
      revisionNo: 2,
      stableId: "AC-042-01",
    });
    expect(resolved.criterion.rev).toBe(2);
    await ctx.pool.end();
  });
});

describe("RP-D05 migration shape", () => {
  it("declares the dependency it actually needs", async () => {
    const sql = await readFile(
      fileURLToPath(new URL("../../infra/migrations/024-acceptance-criteria.sql", import.meta.url)),
      "utf8",
    );
    expect(sql).toMatch(/^-- depends-on: 022-document-revisions$/m);
  });

  it("keeps the mirror keyed by revision and stable id", async () => {
    const ctx = await seed();
    const result = await ctx.pool.query<{ conname: string; def: string }>(
      `SELECT conname, pg_get_constraintdef(oid) AS def
         FROM pg_constraint
        WHERE conrelid = 'acceptance_criteria'::regclass`,
    );
    const primary = result.rows.find((row) => row.conname === "acceptance_criteria_pkey");
    expect(primary?.def).toContain("document_id");
    expect(primary?.def).toContain("rev");
    expect(primary?.def).toContain("stable_id");
    const revisionFk = result.rows.find((row) => row.conname === "acceptance_criteria_revision");
    expect(revisionFk?.def).toContain("document_revisions");
    await ctx.pool.end();
  });

  it("cascades when the revision goes away", async () => {
    const ctx = await seed();
    await saveCriteria(ctx, 1, [AC1], "r2");
    await ctx.pool.query("ALTER TABLE document_revisions DISABLE TRIGGER document_revisions_no_update");
    await ctx.pool.query("DELETE FROM document_revisions WHERE document_id = $1 AND rev = 2", [
      ctx.documentId,
    ]);
    const left = await ctx.pool.query("SELECT 1 FROM acceptance_criteria WHERE document_id = $1", [
      ctx.documentId,
    ]);
    expect(left.rowCount).toBe(0);
    await ctx.pool.end();
  });
});
