import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";
import { ApiError } from "@rotaryphone/api/http/errors";
import type { Principal } from "@rotaryphone/api/auth/principal";
import { createProject } from "@rotaryphone/api/projects/create";
import { readEvents } from "@rotaryphone/api/events/project-log";
import {
  assertCalendarDate,
  createMilestone,
  deriveSlug,
  getMilestone,
  listMilestones,
  updateMilestone,
} from "@rotaryphone/api/milestones/mutations";

/**
 * Milestones are the one place where a calendar day and an instant meet, so the
 * suite runs against a real PostgreSQL: the `date` round trip, the composite
 * foreign key onto `project_members`, and the compare-and-set on `version` are
 * all decided by the database, and a stub would let every one of them pass
 * regardless of whether the migration says what the code assumes.
 */
const PROJECTS_SQL = fileURLToPath(new URL("../../infra/migrations/010-projects.sql", import.meta.url));
const EVENTS_SQL = fileURLToPath(
  new URL("../../infra/migrations/012-project-events.sql", import.meta.url),
);
// 020 declares all three ancestors, so the harness has to supply all three.
const RECEIPTS_SQL = fileURLToPath(
  new URL("../../infra/migrations/011-command-receipts.sql", import.meta.url),
);
const MILESTONES_SQL = fileURLToPath(
  new URL("../../infra/migrations/020-milestones.sql", import.meta.url),
);

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-D01 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(): Promise<{ pool: Pool; schema: string }> {
  const schema = `rp_d01_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max: 4 });
  const files: MigrationFile[] = [
    { id: "010-projects", sql: await readFile(PROJECTS_SQL, "utf8") },
    { id: "011-command-receipts", sql: await readFile(RECEIPTS_SQL, "utf8") },
    { id: "012-project-events", sql: await readFile(EVENTS_SQL, "utf8") },
    { id: "020-milestones", sql: await readFile(MILESTONES_SQL, "utf8") },
  ];
  await migrate(pool, files);
  return { pool, schema };
}

const alice: Principal = { kind: "human", id: "alice@example.test" };
const bob: Principal = { kind: "human", id: "bob@example.test" };
const dave: Principal = { kind: "human", id: "dave@example.test" };
const carol: Principal = { kind: "human", id: "carol@example.test" };

interface Seeded {
  pool: Pool;
  /** alice is owner, bob is an author. */
  alpha: { id: string };
  /** carol is owner; nobody from alpha belongs to it. */
  beta: { id: string };
}

/** Two projects so "the owner is not a member of *this* project" is testable. */
async function seed(): Promise<Seeded> {
  const { pool } = await freshSchema();
  const alpha = await createProject(alice, { slug: "alpha", name: "Alpha", timeZone: "Asia/Shanghai" }, { pool });
  const beta = await createProject(carol, { slug: "beta", name: "Beta", timeZone: "America/New_York" }, { pool });
  await pool.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1, $2, 'author', $3)",
    [alpha.id, bob.id, alice.id],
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

describe("RP-D01 milestone dates", () => {
  it("accepts a real calendar day and returns it verbatim", () => {
    expect(assertCalendarDate("2026-03-31")).toBe("2026-03-31");
    expect(assertCalendarDate("2028-02-29")).toBe("2028-02-29");
    expect(assertCalendarDate("  2026-01-01  ")).toBe("2026-01-01");
  });

  it("refuses a day that does not exist instead of rolling it forward", () => {
    // 2026 is not a leap year, so Feb 29 is a typo, not a date.
    expect(() => assertCalendarDate("2026-02-29")).toThrow(/不是有效的日历日期/);
    expect(() => assertCalendarDate("2026-02-30")).toThrow(/不是有效的日历日期/);
    expect(() => assertCalendarDate("2026-04-31")).toThrow(/不是有效的日历日期/);
    expect(() => assertCalendarDate("2026-13-01")).toThrow(/不是有效的日历日期/);
  });

  it("refuses anything that is not exactly YYYY-MM-DD", () => {
    expect(() => assertCalendarDate("2026-3-1")).toThrow(/YYYY-MM-DD/);
    expect(() => assertCalendarDate("31/03/2026")).toThrow(/YYYY-MM-DD/);
    expect(() => assertCalendarDate("2026-03-31T00:00:00Z")).toThrow(/YYYY-MM-DD/);
    expect(() => assertCalendarDate("")).toThrow(/YYYY-MM-DD/);
    expect(() => assertCalendarDate(20260331)).toThrow(/YYYY-MM-DD/);
    expect(() => assertCalendarDate(null)).toThrow(/不能为空/);
  });
});

describe("RP-D01 slug derivation", () => {
  it("slugs an ASCII title", () => {
    expect(deriveSlug("Q1 Launch Plan")).toBe("q1-launch-plan");
    expect(deriveSlug("  Release   2.0  ")).toBe("release-2-0");
  });

  it("admits defeat on a title with no usable ASCII", () => {
    // A slugifier that invented something here would produce colliding handles.
    expect(deriveSlug("发布计划")).toBe("");
    expect(deriveSlug("a")).toBe("");
    expect(deriveSlug("?!?!")).toBe("");
  });
});

describe("RP-D01 create", () => {
  it("saves a milestone with a target date", async () => {
    const { pool, alpha } = await seed();
    const milestone = await createMilestone(
      { pool },
      alice,
      alpha.id,
      { title: "Q1 发布", targetDate: "2026-03-31", ownerId: alice.id },
    );
    expect(milestone.targetDate).toBe("2026-03-31");
    expect(milestone.title).toBe("Q1 发布");
    expect(milestone.ownerId).toBe(alice.id);
    expect(milestone.version).toBe(1);
    // "Q1 发布" keeps the ASCII "Q1"; the Chinese part contributes nothing, which
    // is why the derived handle stays readable rather than falling back wholesale.
    expect(milestone.slug).toBe("q1");
    await pool.end();
  });

  it("saves a milestone without a target date", async () => {
    const { pool, alpha } = await seed();
    const milestone = await createMilestone(
      { pool },
      alice,
      alpha.id,
      { title: "Backlog", ownerId: bob.id },
    );
    expect(milestone.targetDate).toBeNull();
    await pool.end();
  });

  it("returns the stored calendar day as a string, not a timestamp", async () => {
    // The project is Asia/Shanghai but the API process runs in whatever zone CI
    // has. Reading `date` through a JS Date would shift the day in some zones.
    const { pool, alpha } = await seed();
    await createMilestone({ pool }, alice, alpha.id, {
      title: "New Year",
      targetDate: "2026-01-01",
      ownerId: alice.id,
    });
    const listed = await listMilestones({ pool }, alice, alpha.id);
    const entry = listed.milestones[0];
    expect(entry?.targetDate).toBe("2026-01-01");
    expect(typeof entry?.targetDate).toBe("string");
    await pool.end();
  });

  it("derives a slug and disambiguates a collision", async () => {
    const { pool, alpha } = await seed();
    const first = await createMilestone({ pool }, alice, alpha.id, {
      title: "Launch",
      ownerId: alice.id,
    });
    const second = await createMilestone({ pool }, alice, alpha.id, {
      title: "Launch",
      ownerId: alice.id,
    });
    expect(first.slug).toBe("launch");
    expect(second.slug).not.toBe(first.slug);
    expect(second.slug).toMatch(/^launch-\d+$/);
    await pool.end();
  });

  it("honours an explicit slug", async () => {
    const { pool, alpha } = await seed();
    const milestone = await createMilestone({ pool }, alice, alpha.id, {
      title: "Whatever",
      slug: "v1-ga",
      ownerId: alice.id,
    });
    expect(milestone.slug).toBe("v1-ga");
    await pool.end();
  });

  it("refuses an owner who is not a member of this project", async () => {
    const { pool, alpha } = await seed();
    // dave exists nowhere; carol exists but is only in beta.
    await expectApiError(
      createMilestone({ pool }, alice, alpha.id, { title: "X", ownerId: dave.id }),
      "VALIDATION_FAILED",
    );
    const crossProject = await expectApiError(
      createMilestone({ pool }, alice, alpha.id, { title: "X", ownerId: carol.id }),
      "VALIDATION_FAILED",
    );
    expect(crossProject.details).toMatchObject({ field: "ownerId" });
    await pool.end();
  });

  it("refuses a blank title and an impossible date", async () => {
    const { pool, alpha } = await seed();
    await expectApiError(
      createMilestone({ pool }, alice, alpha.id, { title: "   ", ownerId: alice.id }),
      "VALIDATION_FAILED",
    );
    await expectApiError(
      createMilestone({ pool }, alice, alpha.id, {
        title: "X",
        targetDate: "2026-02-30",
        ownerId: alice.id,
      }),
      "VALIDATION_FAILED",
    );
    await pool.end();
  });

  it("lets an author create a milestone but not a viewer", async () => {
    const { pool, alpha } = await seed();
    await pool.query(
      "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1, $2, 'viewer', $3)",
      [alpha.id, "viewer@example.test", alice.id],
    );
    const byAuthor = await createMilestone({ pool }, bob, alpha.id, {
      title: "Author's own",
      ownerId: bob.id,
    });
    expect(byAuthor.ownerId).toBe(bob.id);
    await expectApiError(
      createMilestone({ pool }, { kind: "human", id: "viewer@example.test" }, alpha.id, {
        title: "Nope",
        ownerId: alice.id,
      }),
      "FORBIDDEN",
    );
    await pool.end();
  });

  it("hides a milestone in another project behind 404", async () => {
    const { pool, alpha, beta } = await seed();
    const milestone = await createMilestone({ pool }, alice, alpha.id, {
      title: "Alpha only",
      ownerId: alice.id,
    });
    // carol owns beta; alice's milestone id must not resolve for her.
    await expectApiError(getMilestone({ pool }, carol, beta.id, milestone.id), "NOT_FOUND");
    await pool.end();
  });

  it("appends a project event for the milestone", async () => {
    const { pool, alpha } = await seed();
    const milestone = await createMilestone({ pool }, alice, alpha.id, {
      title: "Tracked",
      targetDate: "2026-05-01",
      ownerId: alice.id,
    });
    const page = await readEvents(pool, alpha.id);
    const created = page.events.find((event) => event.type === "milestone.created");
    expect(created).toBeDefined();
    expect(created?.resourceId).toBe(milestone.id);
    expect(created?.summary).toMatchObject({ targetDate: "2026-05-01", ownerId: alice.id });
    await pool.end();
  });
});

describe("RP-D01 list ordering", () => {
  it("puts dated milestones first in date order and undated ones last", async () => {
    const { pool, alpha } = await seed();
    await createMilestone({ pool }, alice, alpha.id, { title: "Later", targetDate: "2026-09-01", ownerId: alice.id });
    await createMilestone({ pool }, alice, alpha.id, { title: "Undated", ownerId: alice.id });
    await createMilestone({ pool }, alice, alpha.id, { title: "Sooner", targetDate: "2026-02-15", ownerId: alice.id });
    const listed = await listMilestones({ pool }, alice, alpha.id);
    expect(listed.milestones.map((entry) => entry.title)).toEqual(["Sooner", "Later", "Undated"]);
    await pool.end();
  });
});

describe("RP-D01 update", () => {
  it("updates a dated milestone and bumps the version", async () => {
    const { pool, alpha } = await seed();
    const created = await createMilestone({ pool }, alice, alpha.id, {
      title: "Slip me",
      targetDate: "2026-03-01",
      ownerId: alice.id,
    });
    const updated = await updateMilestone({ pool }, alice, alpha.id, created.id, {
      title: "Slipped",
      targetDate: null,
      expectedVersion: 1,
    });
    expect(updated.title).toBe("Slipped");
    expect(updated.targetDate).toBeNull();
    expect(updated.version).toBe(2);
    await pool.end();
  });

  it("leaves fields alone that the caller did not send", async () => {
    const { pool, alpha } = await seed();
    const created = await createMilestone({ pool }, alice, alpha.id, {
      title: "Keep date",
      targetDate: "2026-06-01",
      ownerId: alice.id,
    });
    const updated = await updateMilestone({ pool }, alice, alpha.id, created.id, {
      title: "New title",
      expectedVersion: 1,
    });
    expect(updated.targetDate).toBe("2026-06-01");
    expect(updated.ownerId).toBe(alice.id);
    await pool.end();
  });

  it("rejects a stale expectedVersion", async () => {
    const { pool, alpha } = await seed();
    const created = await createMilestone({ pool }, alice, alpha.id, { title: "Once", ownerId: alice.id });
    await updateMilestone({ pool }, alice, alpha.id, created.id, { title: "Twice", expectedVersion: 1 });
    // The second editor still holds version 1.
    const stale = await expectApiError(
      updateMilestone({ pool }, alice, alpha.id, created.id, { title: "Third", expectedVersion: 1 }),
      "STALE_VERSION",
    );
    expect(stale.details).toMatchObject({ currentVersion: 2 });
    await pool.end();
  });

  it("rejects moving the owner to a non-member", async () => {
    const { pool, alpha } = await seed();
    const created = await createMilestone({ pool }, alice, alpha.id, { title: "Mine", ownerId: alice.id });
    await expectApiError(
      updateMilestone({ pool }, alice, alpha.id, created.id, { ownerId: carol.id, expectedVersion: 1 }),
      "VALIDATION_FAILED",
    );
    await pool.end();
  });

  it("refuses an update that changes nothing", async () => {
    const { pool, alpha } = await seed();
    const created = await createMilestone({ pool }, alice, alpha.id, { title: "Same", ownerId: alice.id });
    await expectApiError(
      updateMilestone({ pool }, alice, alpha.id, created.id, { expectedVersion: 1 }),
      "VALIDATION_FAILED",
    );
    await pool.end();
  });

  it("records the update as an event", async () => {
    const { pool, alpha } = await seed();
    const created = await createMilestone({ pool }, alice, alpha.id, { title: "Ev", ownerId: alice.id });
    await updateMilestone({ pool }, alice, alpha.id, created.id, {
      targetDate: "2026-07-01",
      expectedVersion: 1,
    });
    const page = await readEvents(pool, alpha.id);
    const updated = page.events.find((event) => event.type === "milestone.updated");
    expect(updated?.resourceId).toBe(created.id);
    expect(updated?.summary).toMatchObject({ targetDate: "2026-07-01" });
    await pool.end();
  });
});

describe("RP-D01 migration shape", () => {
  it("declares the calendar column and the member foreign key", async () => {
    const { pool } = await seed();
    const columns = await pool.query<{ column_name: string; data_type: string; is_nullable: string }>(
      `SELECT column_name, data_type, is_nullable
         FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'milestones'
        ORDER BY ordinal_position`,
    );
    const byName = new Map(columns.rows.map((row) => [row.column_name, row]));
    // `date`, not `timestamptz`: a target date is a calendar day, and the plan
    // says so explicitly ("日期为项目日历日期，时刻字段仍存 UTC").
    expect(byName.get("target_date")?.data_type).toBe("date");
    expect(byName.get("target_date")?.is_nullable).toBe("YES");
    expect(byName.get("created_at")?.data_type).toBe("timestamp with time zone");

    const constraints = await pool.query<{ constraint_name: string; constraint_type: string }>(
      `SELECT constraint_name, constraint_type
         FROM information_schema.table_constraints
        WHERE table_schema = current_schema() AND table_name = 'milestones'`,
    );
    const names = constraints.rows.map((row) => row.constraint_name);
    expect(names).toContain("milestones_project_slug_key");
    expect(names).toContain("milestones_owner_is_member");
    await pool.end();
  });

  it("keeps a member from being deleted while they own a milestone", async () => {
    const { pool, alpha } = await seed();
    await createMilestone({ pool }, alice, alpha.id, { title: "Owned", ownerId: bob.id });
    // The composite foreign key has no cascade: dropping bob would orphan the
    // promise, so the database refuses instead.
    await expect(
      pool.query("DELETE FROM project_members WHERE project_id = $1 AND member_id = $2", [
        alpha.id,
        bob.id,
      ]),
    ).rejects.toThrow(/foreign key|violates/i);
    await pool.end();
  });
});
