import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";
import { createProject, normalizeSlug, translateSlugConflict } from "@rotaryphone/api/projects/create";
import { ApiError } from "@rotaryphone/api/http/errors";
import type { Principal } from "@rotaryphone/api/auth/principal";

/**
 * These tests run against a real PostgreSQL. A project creation path that has
 * never touched a database cannot show that the project and its owner are
 * written in one transaction, nor that the unique index — not the application —
 * is what stops a racing duplicate. Each test gets its own schema.
 */
const MIGRATION_PATH = fileURLToPath(new URL("../../infra/migrations/010-projects.sql", import.meta.url));

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-F05 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(): Promise<{ pool: Pool; schema: string }> {
  const schema = `rp_f05_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max: 4 });
  const sql = await readFile(MIGRATION_PATH, "utf8");
  const files: MigrationFile[] = [{ id: "010-projects", sql }];
  await migrate(pool, files);
  return { pool, schema };
}

const alice: Principal = { kind: "human", id: "alice@example.test" };
const bob: Principal = { kind: "human", id: "bob@example.test" };
const runner: Principal = { kind: "runner", id: "runner-1" };

function fixedIds() {
  let n = 0;
  return () => `00000000-0000-4000-8000-${String(n++).padStart(12, "0")}`;
}

async function countRows(pool: Pool, table: string): Promise<number> {
  const { rows } = await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table}`);
  return Number(rows[0]?.n ?? "0");
}

describe("RP-F05 migration shape", () => {
  it("is a migration root: it declares an empty dependency list", async () => {
    const sql = await readFile(MIGRATION_PATH, "utf8");
    expect(sql).toMatch(/^-- depends-on:\s*$/m);
  });

  it("creates both tables with the documented uniques", async () => {
    const { pool, schema } = await freshSchema();
    const { rows } = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = $1 AND table_name <> 'schema_migrations'
        ORDER BY table_name`,
      [schema],
    );
    expect(rows.map((r) => r.table_name)).toEqual(["project_members", "projects"]);

    const unique = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = $1 AND tablename = 'projects'`,
      [schema],
    );
    expect(unique.rows.map((r) => r.indexname)).toContain("projects_slug_key");
    await pool.end();
  });

  it("rejects a malformed slug in the database, not only in the route", async () => {
    const { pool } = await freshSchema();
    await expect(
      pool.query(`INSERT INTO projects (id, slug, name, time_zone, created_by) VALUES (gen_random_uuid(), 'Bad Slug', 'n', 'Asia/Shanghai', 'x')`),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      pool.query(`INSERT INTO projects (id, slug, name, time_zone, created_by) VALUES (gen_random_uuid(), 'a--b', 'n', 'Asia/Shanghai', 'x')`),
    ).rejects.toMatchObject({ code: "23514" });
    await pool.end();
  });

  it("allows at most one owner per project", async () => {
    const { pool } = await freshSchema();
    await createProject(alice, { slug: "single-owner", name: "单一负责人" }, { pool });
    const { rows } = await pool.query<{ id: string }>("SELECT id FROM projects");
    const projectId = rows[0]?.id;
    await pool.query(
      `INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1, 'bob@example.test', 'admin', 'alice@example.test')`,
      [projectId],
    );
    await expect(
      pool.query(
        `INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1, 'carol@example.test', 'owner', 'alice@example.test')`,
        [projectId],
      ),
    ).rejects.toMatchObject({ code: "23505" });
    await pool.end();
  });
});

describe("RP-F05 slug and time zone validation", () => {
  it("normalizes case and surrounding whitespace instead of rejecting it", () => {
    expect(normalizeSlug("  Rotary-Phone  ")).toBe("rotary-phone");
    expect(normalizeSlug("rotaryphone")).toBe("rotaryphone");
  });

  it("rejects slugs that cannot survive a URL or a filename", () => {
    for (const bad of ["", "  ", "-lead", "trail-", "a--b", "has space", "sla/sh", "ünïcode", "x".repeat(64)]) {
      expect(() => normalizeSlug(bad), bad).toThrow(ApiError);
    }
  });

  it("rejects reserved slugs that would collide with infrastructure routes", () => {
    for (const bad of ["api", "health", "assets", "static"]) {
      expect(() => normalizeSlug(bad), bad).toThrow(ApiError);
    }
  });

  it("reports a field-level validation error the client can render", () => {
    try {
      normalizeSlug("bad slug");
      throw new Error("expected a throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      const api = error as ApiError;
      expect(api.code).toBe("VALIDATION_FAILED");
      expect(api.status).toBe(422);
      expect(api.details).toEqual({ field: "slug" });
    }
  });
});

describe("RP-F05 createProject", () => {
  it("writes the project and its owner in one transaction", async () => {
    const { pool } = await freshSchema();
    const project = await createProject(
      alice,
      { slug: "apollo", name: " 阿波罗计划 ", timeZone: "Europe/Berlin" },
      { pool, newId: fixedIds(), now: () => new Date("2026-11-30T06:00:00Z") },
    );

    expect(project).toEqual({
      id: "00000000-0000-4000-8000-000000000000",
      slug: "apollo",
      name: "阿波罗计划",
      timeZone: "Europe/Berlin",
      version: 1,
      createdAt: "2026-11-30T06:00:00.000Z",
    });

    const members = await pool.query<{ member_id: string; role: string; granted_by: string }>(
      "SELECT member_id, role, granted_by FROM project_members WHERE project_id = $1",
      [project.id],
    );
    expect(members.rows).toEqual([
      { member_id: "alice@example.test", role: "owner", granted_by: "alice@example.test" },
    ]);
    await pool.end();
  });

  it("defaults to Asia/Shanghai and accepts an IANA zone the runtime knows", async () => {
    const { pool } = await freshSchema();
    const first = await createProject(alice, { slug: "default-tz", name: "默认时区" }, { pool });
    expect(first.timeZone).toBe("Asia/Shanghai");

    const second = await createProject(
      alice,
      { slug: "explicit-tz", name: "显式时区", timeZone: "America/New_York" },
      { pool },
    );
    expect(second.timeZone).toBe("America/New_York");
    await pool.end();
  });

  it("rejects an unknown IANA zone before touching the database", async () => {
    const { pool } = await freshSchema();
    await expect(
      createProject(alice, { slug: "mars", name: "火星", timeZone: "Mars/Olympus" }, { pool }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(await countRows(pool, "projects")).toBe(0);
    await pool.end();
  });

  it("refuses service credentials as project creators", async () => {
    const { pool } = await freshSchema();
    await expect(
      createProject(runner, { slug: "by-runner", name: "机器人建的项目" }, { pool }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await countRows(pool, "projects")).toBe(0);
    await pool.end();
  });

  it("rolls the project back when the owner insert fails", async () => {
    const { pool } = await freshSchema();
    // Force the member insert to fail by making the project member table reject
    // every row: the project must not survive its owner.
    await pool.query("ALTER TABLE project_members ADD CONSTRAINT rp_f05_block CHECK (false) NOT VALID");
    await expect(
      createProject(alice, { slug: "no-owner", name: "无负责人" }, { pool }),
    ).rejects.toBeTruthy();
    expect(await countRows(pool, "projects")).toBe(0);
    expect(await countRows(pool, "project_members")).toBe(0);
    await pool.end();
  });

  it("reports a duplicate slug as 409 instead of leaking the constraint", async () => {
    const { pool } = await freshSchema();
    await createProject(alice, { slug: "dup", name: "第一个" }, { pool });
    const error = await createProject(bob, { slug: "dup", name: "第二个" }, { pool }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("CONFLICT");
    expect((error as ApiError).status).toBe(409);
    expect((error as ApiError).message).toContain("dup");
    await pool.end();
  });

  it("lets exactly one of two concurrent requests win the same slug", async () => {
    const { pool } = await freshSchema();
    const attempts = [alice, bob].map((who) =>
      createProject(who, { slug: "race", name: `${who.id} 的项目` }, { pool }).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
    );
    const results = await Promise.all(attempts);
    const winners = results.filter((r) => r.ok);
    const losers = results.filter((r) => !r.ok);

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect((losers[0] as { error: unknown }).error).toBeInstanceOf(ApiError);
    expect(((losers[0] as { error: ApiError }).error).code).toBe("CONFLICT");

    // One project, one owner — a losing insert must leave nothing behind.
    expect(await countRows(pool, "projects")).toBe(1);
    expect(await countRows(pool, "project_members")).toBe(1);
    await pool.end();
  });

  it("does not rewrite an unrelated unique violation as a slug conflict", () => {
    const foreign = Object.assign(new Error("boom"), {
      code: "23505",
      constraint: "project_members_pkey",
    });
    expect(translateSlugConflict(foreign, "x")).toBe(foreign);
    const real = Object.assign(new Error("boom"), {
      code: "23505",
      constraint: "projects_slug_key",
    });
    expect((translateSlugConflict(real, "x") as ApiError).code).toBe("CONFLICT");
  });
});
