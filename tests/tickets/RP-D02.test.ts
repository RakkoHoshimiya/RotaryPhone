import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Pool, QueryResult } from "pg";
import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";
import { ApiError } from "@rotaryphone/api/http/errors";
import type { Principal } from "@rotaryphone/api/auth/principal";
import { createProject } from "@rotaryphone/api/projects/create";
import { createMilestone } from "@rotaryphone/api/milestones/mutations";
import { readEvents } from "@rotaryphone/api/events/project-log";
import {
  assertFeatureTitle,
  assertFeatureSummary,
  createFeature,
  formatFeatureKey,
  updateFeature,
} from "@rotaryphone/api/features/mutations";

/**
 * Feature numbering is decided by the database, so this suite runs against a real
 * PostgreSQL. Three of the acceptance criteria are impossible to test on a stub:
 * concurrent allocation, the composite foreign keys onto `milestones` and
 * `project_members`, and the compare-and-set on `version`.
 */
const PROJECTS_SQL = fileURLToPath(new URL("../../infra/migrations/010-projects.sql", import.meta.url));
const RECEIPTS_SQL = fileURLToPath(
  new URL("../../infra/migrations/011-command-receipts.sql", import.meta.url),
);
const EVENTS_SQL = fileURLToPath(
  new URL("../../infra/migrations/012-project-events.sql", import.meta.url),
);
const MILESTONES_SQL = fileURLToPath(
  new URL("../../infra/migrations/020-milestones.sql", import.meta.url),
);
const FEATURES_SQL = fileURLToPath(new URL("../../infra/migrations/021-features.sql", import.meta.url));

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-D02 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<{ pool: Pool; schema: string }> {
  const schema = `rp_d02_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max });
  const files: MigrationFile[] = [
    { id: "010-projects", sql: await readFile(PROJECTS_SQL, "utf8") },
    { id: "011-command-receipts", sql: await readFile(RECEIPTS_SQL, "utf8") },
    { id: "012-project-events", sql: await readFile(EVENTS_SQL, "utf8") },
    { id: "020-milestones", sql: await readFile(MILESTONES_SQL, "utf8") },
    { id: "021-features", sql: await readFile(FEATURES_SQL, "utf8") },
  ];
  await migrate(pool, files);
  return { pool, schema };
}

const alice: Principal = { kind: "human", id: "alice@example.test" };
const bob: Principal = { kind: "human", id: "bob@example.test" };
const carol: Principal = { kind: "human", id: "carol@example.test" };
const dave: Principal = { kind: "human", id: "dave@example.test" };
const coordinator: Principal = { kind: "coordinator", id: "coord-1" };

interface Seeded {
  pool: Pool;
  /** alice owns it; bob is an author. */
  alpha: { id: string };
  /** carol owns it; nobody from alpha belongs to it. */
  beta: { id: string };
}

async function seed(max = 4): Promise<Seeded> {
  const { pool } = await freshSchema(max);
  const alpha = await createProject(alice, { slug: "alpha", name: "Alpha", timeZone: "Asia/Shanghai" }, { pool });
  const beta = await createProject(carol, { slug: "beta", name: "Beta", timeZone: "America/New_York" }, { pool });
  await pool.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1, $2, 'author', $3)",
    [alpha.id, bob.id, alice.id],
  );
  await pool.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1, $2, 'viewer', $3)",
    [alpha.id, dave.id, alice.id],
  );
  return { pool, alpha, beta };
}

async function expectApiError(promise: Promise<unknown>, code: string): Promise<ApiError> {
  await expect(promise).rejects.toBeInstanceOf(ApiError);
  try {
    await promise;
  } catch (error) {
    const typed = error as ApiError;
    expect(typed.code).toBe(code);
    return typed;
  }
  throw new Error("expected the call to be rejected");
}

describe("RP-D02 feature keys", () => {
  it("pads to three digits and keeps growing past them", () => {
    expect(formatFeatureKey(1)).toBe("FEAT-001");
    expect(formatFeatureKey(42)).toBe("FEAT-042");
    expect(formatFeatureKey(999)).toBe("FEAT-999");
    expect(formatFeatureKey(1000)).toBe("FEAT-1000");
    expect(formatFeatureKey(12345)).toBe("FEAT-12345");
  });

  it("refuses a number that cannot be a key", () => {
    expect(() => formatFeatureKey(0)).toThrow(/positive integer/);
    expect(() => formatFeatureKey(-3)).toThrow(/positive integer/);
    expect(() => formatFeatureKey(1.5)).toThrow(/positive integer/);
    expect(() => formatFeatureKey(Number.NaN)).toThrow(/positive integer/);
  });

  it("keeps the migration's key CHECK in step with the formatter", async () => {
    const { pool, alpha } = await seed();
    // The stored key must satisfy `^FEAT-[0-9]{3,}$`; inserting a rounded-down
    // key by hand proves the constraint actually rejects it.
    await expect(
      pool.query(
        `INSERT INTO features (id, project_id, number, feature_key, title, owner_id, created_by)
         VALUES (gen_random_uuid(), $1, 7, 'FEAT-7', 'Bad key', $2, $2)`,
        [alpha.id, alice.id],
      ),
    ).rejects.toThrow(/features_feature_key_format/);
    await pool.end();
  });
});

describe("RP-D02 input validation", () => {
  it("trims titles and refuses blank ones", () => {
    expect(assertFeatureTitle("  Schedule page  ")).toBe("Schedule page");
    expect(() => assertFeatureTitle("   ")).toThrow(/不能为空/);
    expect(() => assertFeatureTitle(42)).toThrow(/必须是字符串/);
    expect(() => assertFeatureTitle("x".repeat(201))).toThrow(/200/);
  });

  it("treats an absent summary as empty and bounds the present one", () => {
    expect(assertFeatureSummary(undefined)).toBe("");
    expect(assertFeatureSummary(null)).toBe("");
    expect(assertFeatureSummary("  short  ")).toBe("short");
    expect(() => assertFeatureSummary("x".repeat(2001))).toThrow(/2000/);
    expect(() => assertFeatureSummary(7)).toThrow(/必须是字符串/);
  });
});

describe("RP-D02 create", () => {
  it("allocates FEAT-001 for the first feature in a project", async () => {
    const { pool, alpha } = await seed();
    const feature = await createFeature({ pool }, alice, alpha.id, {
      title: "功能页显示未开发项的排期",
      ownerId: bob.id,
      summary: "缺少预计日期时显示待排期",
    });
    expect(feature.key).toBe("FEAT-001");
    expect(feature.number).toBe(1);
    expect(feature.version).toBe(1);
    expect(feature.title).toBe("功能页显示未开发项的排期");
    expect(feature.summary).toBe("缺少预计日期时显示待排期");
    expect(feature.milestoneId).toBeNull();
    expect(feature.parentId).toBeNull();
    await pool.end();
  });

  it("numbers per project rather than globally", async () => {
    const { pool, alpha, beta } = await seed();
    const first = await createFeature({ pool }, alice, alpha.id, { title: "Alpha one", ownerId: alice.id });
    const second = await createFeature({ pool }, carol, beta.id, { title: "Beta one", ownerId: carol.id });
    expect(first.key).toBe("FEAT-001");
    // Beta's first feature is also FEAT-001: the key is scoped to the project,
    // which is what makes it short enough to quote and stable enough to link.
    expect(second.key).toBe("FEAT-001");
    await pool.end();
  });

  it("refuses an owner who is not a member of this project", async () => {
    const { pool, alpha } = await seed();
    const error = await expectApiError(
      createFeature({ pool }, alice, alpha.id, { title: "Cross owner", ownerId: carol.id }),
      "VALIDATION_FAILED",
    );
    expect(error.details).toMatchObject({ field: "ownerId" });
    await pool.end();
  });

  it("refuses a milestone from another project", async () => {
    const { pool, alpha, beta } = await seed();
    const betaMilestone = await createMilestone(
      { pool },
      carol,
      beta.id,
      { title: "Beta release", ownerId: carol.id },
    );
    const error = await expectApiError(
      createFeature({ pool }, alice, alpha.id, {
        title: "Uses someone else's milestone",
        ownerId: alice.id,
        milestoneId: betaMilestone.id,
      }),
      "VALIDATION_FAILED",
    );
    expect(error.details).toMatchObject({ field: "milestoneId" });
    await pool.end();
  });

  it("refuses a parent from another project", async () => {
    const { pool, alpha, beta } = await seed();
    const betaFeature = await createFeature({ pool }, carol, beta.id, { title: "Beta parent", ownerId: carol.id });
    const error = await expectApiError(
      createFeature({ pool }, alice, alpha.id, {
        title: "Cross-project child",
        ownerId: alice.id,
        parentId: betaFeature.id,
      }),
      "VALIDATION_FAILED",
    );
    expect(error.details).toMatchObject({ field: "parentId" });
    await pool.end();
  });

  it("keeps the number sequence dense when a create fails", async () => {
    const { pool, alpha } = await seed();
    const first = await createFeature({ pool }, alice, alpha.id, { title: "One", ownerId: alice.id });
    await expectApiError(
      createFeature({ pool }, alice, alpha.id, { title: "Bad owner", ownerId: carol.id }),
      "VALIDATION_FAILED",
    );
    const second = await createFeature({ pool }, alice, alpha.id, { title: "Two", ownerId: alice.id });
    // The failed attempt never allocated a number, so nobody has to explain a
    // gap in the sequence later.
    expect(first.key).toBe("FEAT-001");
    expect(second.key).toBe("FEAT-002");
    await pool.end();
  });

  it("allocates unique numbers under concurrent creates", async () => {
    const { pool, alpha } = await seed(8);
    const created = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        createFeature({ pool }, alice, alpha.id, { title: `Concurrent ${index}`, ownerId: alice.id }),
      ),
    );
    const numbers = created.map((feature) => feature.number).sort((a, b) => a - b);
    expect(numbers).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    const keys = new Set(created.map((feature) => feature.key));
    expect(keys.size).toBe(8);
    const stored = await pool.query<{ count: string }>("SELECT count(*)::text AS count FROM features");
    expect(stored.rows[0]?.count).toBe("8");
    await pool.end();
  });
});

describe("RP-D02 parent chain", () => {
  it("accepts a two-level chain", async () => {
    const { pool, alpha } = await seed();
    const parent = await createFeature({ pool }, alice, alpha.id, { title: "Parent", ownerId: alice.id });
    const child = await createFeature({ pool }, alice, alpha.id, {
      title: "Child",
      ownerId: alice.id,
      parentId: parent.id,
    });
    expect(child.parentId).toBe(parent.id);
    await pool.end();
  });

  it("refuses to make a feature its own parent", async () => {
    const { pool, alpha } = await seed();
    const feature = await createFeature({ pool }, alice, alpha.id, { title: "Self", ownerId: alice.id });
    const error = await expectApiError(
      updateFeature({ pool }, alice, alpha.id, feature.id, {
        expectedVersion: 1,
        parentId: feature.id,
      }),
      "VALIDATION_FAILED",
    );
    expect(error.details).toMatchObject({ field: "parentId" });
    await pool.end();
  });

  it("refuses a re-parent that would point back at the feature itself", async () => {
    const { pool, alpha } = await seed();
    const root = await createFeature({ pool }, alice, alpha.id, { title: "Root", ownerId: alice.id });
    const middle = await createFeature({ pool }, alice, alpha.id, {
      title: "Middle",
      ownerId: alice.id,
      parentId: root.id,
    });
    const leaf = await createFeature({ pool }, alice, alpha.id, {
      title: "Leaf",
      ownerId: alice.id,
      parentId: middle.id,
    });
    // Root → Middle → Leaf, and now Leaf is asked to become Root's parent.
    const error = await expectApiError(
      updateFeature({ pool }, alice, alpha.id, root.id, {
        expectedVersion: 1,
        parentId: leaf.id,
      }),
      "VALIDATION_FAILED",
    );
    expect(error.details).toMatchObject({ field: "parentId" });
    // The refusal left the tree exactly as it was.
    const row = await pool.query<{ parent_id: string | null }>(
      "SELECT parent_id FROM features WHERE id = $1",
      [root.id],
    );
    expect(row.rows[0]?.parent_id).toBeNull();
    await pool.end();
  });

  it("refuses a chain that already loops without the edited feature", async () => {
    const { pool, alpha } = await seed();
    const a = await createFeature({ pool }, alice, alpha.id, { title: "A", ownerId: alice.id });
    const b = await createFeature({ pool }, alice, alpha.id, { title: "B", ownerId: alice.id, parentId: a.id });
    // Forge the loop directly: the API would refuse it, but bad data can predate
    // a rule, and a later re-parent must not be the thing that locks the walker up.
    await pool.query("UPDATE features SET parent_id = $2 WHERE id = $1", [a.id, b.id]);
    const c = await createFeature({ pool }, alice, alpha.id, { title: "C", ownerId: alice.id });
    const error = await expectApiError(
      updateFeature({ pool }, alice, alpha.id, c.id, { expectedVersion: 1, parentId: a.id }),
      "VALIDATION_FAILED",
    );
    expect(error.details).toMatchObject({ field: "parentId" });
    await pool.end();
  });

  it("rejects a parent chain longer than the bound", async () => {
    const { pool, alpha } = await seed();
    let parentId: string | null = null;
    const ids: string[] = [];
    // Building 64 levels through the API would be one lock per level; insert
    // them directly and let the walker be the thing under test.
    for (let index = 0; index < 70; index += 1) {
      const inserted: QueryResult<{ id: string }> = await pool.query<{ id: string }>(
        `INSERT INTO features (id, project_id, number, feature_key, title, owner_id, parent_id, created_by)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6::uuid, $5)
         RETURNING id`,
        [alpha.id, index + 1, formatFeatureKey(index + 1), `Level ${index}`, alice.id, parentId],
      );
      parentId = inserted.rows[0]?.id ?? null;
      if (parentId !== null) ids.push(parentId);
    }
    const error = await expectApiError(
      updateFeature({ pool }, alice, alpha.id, ids[0]!, { expectedVersion: 1, parentId: ids.at(-1)! }),
      "VALIDATION_FAILED",
    );
    expect(error.message).toMatch(/64/);
    await pool.end();
  });
});

describe("RP-D02 update", () => {
  it("bumps the version and records the new fields", async () => {
    const { pool, alpha } = await seed();
    const milestone = await createMilestone({ pool }, alice, alpha.id, { title: "Q1", ownerId: alice.id });
    const feature = await createFeature({ pool }, alice, alpha.id, { title: "Before", ownerId: alice.id });
    const updated = await updateFeature({ pool }, alice, alpha.id, feature.id, {
      expectedVersion: 1,
      title: "After",
      summary: "Now documented",
      ownerId: bob.id,
      milestoneId: milestone.id,
    });
    expect(updated.version).toBe(2);
    expect(updated.title).toBe("After");
    expect(updated.summary).toBe("Now documented");
    expect(updated.ownerId).toBe(bob.id);
    expect(updated.milestoneId).toBe(milestone.id);
    // The key and number are not part of any update.
    expect(updated.key).toBe(feature.key);
    expect(updated.number).toBe(feature.number);
    await pool.end();
  });

  it("refuses a stale expectedVersion", async () => {
    const { pool, alpha } = await seed();
    const feature = await createFeature({ pool }, alice, alpha.id, { title: "Feature", ownerId: alice.id });
    await updateFeature({ pool }, alice, alpha.id, feature.id, { expectedVersion: 1, title: "First edit" });
    const error = await expectApiError(
      updateFeature({ pool }, alice, alpha.id, feature.id, { expectedVersion: 1, title: "Second edit" }),
      "STALE_VERSION",
    );
    expect(error.details).toMatchObject({ currentVersion: 2, key: feature.key });
    await pool.end();
  });

  it("refuses an update that names no field", async () => {
    const { pool, alpha } = await seed();
    const feature = await createFeature({ pool }, alice, alpha.id, { title: "Feature", ownerId: alice.id });
    const error = await expectApiError(
      updateFeature({ pool }, alice, alpha.id, feature.id, { expectedVersion: 1 }),
      "VALIDATION_FAILED",
    );
    expect(error.details).toMatchObject({ field: "expectedVersion" });
    await pool.end();
  });

  it("clears the milestone when asked explicitly", async () => {
    const { pool, alpha } = await seed();
    const milestone = await createMilestone({ pool }, alice, alpha.id, { title: "Q1", ownerId: alice.id });
    const feature = await createFeature({ pool }, alice, alpha.id, {
      title: "Dated",
      ownerId: alice.id,
      milestoneId: milestone.id,
    });
    const cleared = await updateFeature({ pool }, alice, alpha.id, feature.id, {
      expectedVersion: 1,
      milestoneId: null,
    });
    // `null` means "no milestone"; leaving the field out means "unchanged". The
    // two must not collapse into each other or a feature can never be undated.
    expect(cleared.milestoneId).toBeNull();
    expect(cleared.version).toBe(2);
    await pool.end();
  });

  it("hides a feature from another project", async () => {
    const { pool, alpha, beta } = await seed();
    const feature = await createFeature({ pool }, alice, alpha.id, { title: "Alpha only", ownerId: alice.id });
    await expectApiError(
      updateFeature({ pool }, carol, beta.id, feature.id, { expectedVersion: 1, title: "Hijack" }),
      "NOT_FOUND",
    );
    await pool.end();
  });

  it("refuses a viewer's write", async () => {
    const { pool, alpha } = await seed();
    const feature = await createFeature({ pool }, alice, alpha.id, { title: "Feature", ownerId: alice.id });
    await expectApiError(
      updateFeature({ pool }, dave, alpha.id, feature.id, { expectedVersion: 1, title: "Viewer edit" }),
      "FORBIDDEN",
    );
    await pool.end();
  });

  it("refuses a coordinator identity outright", async () => {
    const { pool, alpha } = await seed();
    await expectApiError(
      createFeature({ pool }, coordinator, alpha.id, { title: "Agent feature", ownerId: alice.id }),
      "NOT_FOUND",
    );
    await pool.end();
  });
});

describe("RP-D02 events", () => {
  it("records creation and update on the project log", async () => {
    const { pool, alpha } = await seed();
    const feature = await createFeature({ pool }, alice, alpha.id, { title: "Logged", ownerId: alice.id });
    await updateFeature({ pool }, alice, alpha.id, feature.id, { expectedVersion: 1, title: "Logged again" });
    const page = await readEvents({ query: pool.query.bind(pool) } as never, alpha.id);
    const types = page.events.map((event) => event.type);
    expect(types).toContain("feature.created");
    expect(types).toContain("feature.updated");
    const created = page.events.find((event) => event.type === "feature.created");
    expect(created?.resourceId).toBe(feature.id);
    expect(created?.summary).toMatchObject({ key: feature.key, title: "Logged" });
    await pool.end();
  });
});

describe("RP-D02 migration shape", () => {
  it("declares every ancestor it needs", async () => {
    const sql = await readFile(FEATURES_SQL, "utf8");
    expect(sql.split("\n")[0]).toBe("-- depends-on: 011-command-receipts, 012-project-events, 020-milestones");
  });

  it("makes the cross-project milestone state unrepresentable", async () => {
    const { pool, alpha, beta } = await seed();
    const betaMilestone = await createMilestone({ pool }, carol, beta.id, { title: "Beta", ownerId: carol.id });
    // Bypass the API entirely: the composite foreign key must refuse the row.
    await expect(
      pool.query(
        `INSERT INTO features (id, project_id, number, feature_key, title, owner_id, milestone_id, created_by)
         VALUES (gen_random_uuid(), $1, 99, 'FEAT-099', 'Forced', $2, $3::uuid, $2)`,
        [alpha.id, alice.id, betaMilestone.id],
      ),
    ).rejects.toThrow(/features_milestone_same_project/);
    await pool.end();
  });

  it("refuses a self parent at the database too", async () => {
    const { pool, alpha } = await seed();
    const id = "11111111-1111-4111-8111-111111111111";
    await expect(
      pool.query(
        `INSERT INTO features (id, project_id, number, feature_key, title, owner_id, parent_id, created_by)
         VALUES ($1::uuid, $2, 98, 'FEAT-098', 'Self', $3, $1::uuid, $3)`,
        [id, alpha.id, alice.id],
      ),
    ).rejects.toThrow(/features_no_self_parent|features_parent_same_project/);
    await pool.end();
  });

  it("adds the composite index the milestone foreign key needs", async () => {
    const { pool } = await seed();
    const found = await pool.query<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'milestones' AND indexname = 'milestones_project_id_id_key'",
    );
    expect(found.rowCount).toBe(1);
    await pool.end();
  });
});
