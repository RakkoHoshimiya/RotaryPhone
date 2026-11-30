import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import {
  checksum,
  migrate,
  MigrationError,
  orderMigrations,
  parseDependsOn,
  readMigrations,
  type MigrationFile,
} from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";

/**
 * These tests run against a real PostgreSQL: a migration runner that has never
 * touched a real database proves nothing about transactions, advisory locks or
 * checksums. Each test gets its own schema so cases cannot see each other's
 * ledgers, and the schema is dropped afterwards.
 */
const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-F02 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

/** A pool whose connections see only one throwaway schema. */
async function isolatedPool(): Promise<{ pool: Pool; schema: string }> {
  const schema = `rp_f02_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max: 4 });
  return { pool, schema };
}

function file(id: string, sql: string): MigrationFile {
  return { id, sql };
}

async function appliedRows(pool: Pool) {
  const { rows } = await pool.query<{ id: string; checksum: string; applied_at: Date }>(
    "SELECT id, checksum, applied_at FROM schema_migrations ORDER BY id",
  );
  return rows;
}

describe("RP-F02 dependency header", () => {
  it("reads depends-on lists, whitespace and repeated ids", () => {
    const sql = `-- 010 initial\n-- depends-on: a, b ,c\n-- depends-on: b\nSELECT 1;`;
    expect(parseDependsOn(sql)).toEqual(["a", "b", "c"]);
  });

  it("returns no dependencies when the header is absent", () => {
    expect(parseDependsOn("CREATE TABLE t (id int);")).toEqual([]);
  });

  it("is case-insensitive about the directive", () => {
    expect(parseDependsOn("-- DEPENDS-ON: alpha")).toEqual(["alpha"]);
  });

  it("checksums are stable and content sensitive", () => {
    expect(checksum("SELECT 1;")).toBe(checksum("SELECT 1;"));
    expect(checksum("SELECT 1;")).not.toBe(checksum("SELECT 2;"));
  });
});

describe("RP-F02 ordering", () => {
  it("orders by declared dependencies, not by numeric prefix", () => {
    const ordered = orderMigrations([
      file("030-third", "-- depends-on: 020-second\nSELECT 1;"),
      file("010-first", "SELECT 1;"),
      file("020-second", "-- depends-on: 010-first\nSELECT 1;"),
    ]);
    expect(ordered.map((f) => f.id)).toEqual(["010-first", "020-second", "030-third"]);
  });

  it("orders a diamond without repeating a migration", () => {
    const ordered = orderMigrations([
      file("010-base", "SELECT 1;"),
      file("020-left", "-- depends-on: 010-base\nSELECT 1;"),
      file("021-right", "-- depends-on: 010-base\nSELECT 1;"),
      file("030-join", "-- depends-on: 020-left, 021-right\nSELECT 1;"),
    ]);
    expect(ordered.map((f) => f.id)).toEqual(["010-base", "020-left", "021-right", "030-join"]);
  });

  it("sorts same-level files by id so branches merging in either order agree", () => {
    const a = orderMigrations([
      file("010-base", "SELECT 1;"),
      file("020-branch-b", "-- depends-on: 010-base\nSELECT 1;"),
      file("019-branch-a", "-- depends-on: 010-base\nSELECT 1;"),
    ]);
    expect(a.map((f) => f.id)).toEqual(["010-base", "019-branch-a", "020-branch-b"]);
  });

  it("names the migration whose dependency is missing", () => {
    expect(() => orderMigrations([file("020-orphan", "-- depends-on: 010-gone\nSELECT 1;")]))
      .toThrow(/migration 020-orphan depends on unknown migration 010-gone/);
  });

  it("names the cycle instead of applying a partial order", () => {
    const run = () =>
      orderMigrations([
        file("010-a", "-- depends-on: 020-b\nSELECT 1;"),
        file("020-b", "-- depends-on: 010-a\nSELECT 1;"),
      ]);
    expect(run).toThrow(MigrationError);
    expect(run).toThrow(/cycle/);
    expect(run).toThrow(/010-a -> 020-b -> 010-a/);
  });
});

describe("RP-F02 reading a directory", () => {
  it("reads .sql files and ignores everything else", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rp-f02-"));
    try {
      await writeFile(join(dir, "010-a.sql"), "-- depends-on: 000-b\nSELECT 1;");
      await writeFile(join(dir, "000-b.sql"), "SELECT 1;");
      await writeFile(join(dir, "notes.txt"), "not a migration");
      const files = await readMigrations(dir);
      expect(files.map((f) => f.id)).toEqual(["000-b", "010-a"]);
      expect(parseDependsOn(files[1]?.sql ?? "")).toEqual(["000-b"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("RP-F02 applying migrations", () => {
  it("applies to an empty database and records id, checksum and time", async () => {
    const { pool, schema } = await isolatedPool();
    try {
      const files = [file("010-projects", "CREATE TABLE projects (id text PRIMARY KEY);")];
      const result = await migrate(pool, files);

      expect(result).toEqual({ applied: ["010-projects"], skipped: [] });
      const rows = await appliedRows(pool);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.id).toBe("010-projects");
      expect(rows[0]?.checksum).toBe(checksum(files[0]!.sql));
      expect(rows[0]?.applied_at).toBeInstanceOf(Date);

      const table = await pool.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = $1",
        [schema],
      );
      expect(table.rows.map((r) => r.table_name)).toContain("projects");
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    }
  });

  it("running twice on the same database produces the same result", async () => {
    const { pool, schema } = await isolatedPool();
    try {
      const files = [
        file("010-projects", "CREATE TABLE projects (id text PRIMARY KEY);"),
        file(
          "011-command-receipts",
          "-- depends-on: 010-projects\nCREATE TABLE receipts (id text PRIMARY KEY);",
        ),
      ];
      const first = await migrate(pool, files);
      const second = await migrate(pool, files);

      expect(first).toEqual({
        applied: ["010-projects", "011-command-receipts"],
        skipped: [],
      });
      expect(second).toEqual({
        applied: [],
        skipped: ["010-projects", "011-command-receipts"],
      });
      expect((await appliedRows(pool)).map((r) => r.id)).toEqual([
        "010-projects",
        "011-command-receipts",
      ]);
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    }
  });

  it("appends a branch migration that depends on an already applied file", async () => {
    const { pool, schema } = await isolatedPool();
    try {
      const base = [file("010-projects", "CREATE TABLE projects (id text PRIMARY KEY);")];
      await migrate(pool, base);

      // The other branch merged first and declared its own follow-up; both now
      // sit in the directory together.
      const merged = [
        ...base,
        file("020-left", "-- depends-on: 010-projects\nCREATE TABLE left_t (id int);"),
        file("021-right", "-- depends-on: 010-projects\nCREATE TABLE right_t (id int);"),
      ];
      const result = await migrate(pool, merged);
      expect(result.applied).toEqual(["020-left", "021-right"]);

      const tables = await pool.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = $1",
        [schema],
      );
      expect(tables.rows.map((r) => r.table_name).sort()).toEqual(
        ["left_t", "projects", "right_t", "schema_migrations"].sort(),
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    }
  });

  it("refuses to run when an applied migration was edited", async () => {
    const { pool, schema } = await isolatedPool();
    try {
      await migrate(pool, [file("010-projects", "CREATE TABLE projects (id text);")]);
      const edited = [file("010-projects", "CREATE TABLE projects (id text, name text);")];

      await expect(migrate(pool, edited)).rejects.toThrow(
        /migration 010-projects changed after it was applied \(checksum mismatch\)/,
      );
      // Nothing else ran: the ledger is untouched.
      expect((await appliedRows(pool)).map((r) => r.checksum)).toEqual([
        checksum("CREATE TABLE projects (id text);"),
      ]);
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    }
  });

  it("refuses to run when the database has a migration the directory lost", async () => {
    const { pool, schema } = await isolatedPool();
    try {
      await migrate(pool, [
        file("010-projects", "CREATE TABLE projects (id text);"),
        file("011-receipts", "-- depends-on: 010-projects\nCREATE TABLE receipts (id text);"),
      ]);
      await expect(migrate(pool, [file("010-projects", "CREATE TABLE projects (id text);")]))
        .rejects.toThrow(/applied migration 011-receipts is missing from the migration set/);
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    }
  });

  it("rolls back the failing file only and stops the run", async () => {
    const { pool, schema } = await isolatedPool();
    try {
      const files = [
        file("010-projects", "CREATE TABLE projects (id text);"),
        file(
          "020-broken",
          "-- depends-on: 010-projects\nCREATE TABLE broken (id int);\nSELECT 1 / 0;",
        ),
        file("030-after", "-- depends-on: 020-broken\nCREATE TABLE after_t (id int);"),
      ];

      await expect(migrate(pool, files)).rejects.toThrow(/migration 020-broken failed: /);

      const { rows } = await pool.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = $1",
        [schema],
      );
      const names = rows.map((r) => r.table_name).sort();
      expect(names).toEqual(["projects", "schema_migrations"]);
      expect((await appliedRows(pool)).map((r) => r.id)).toEqual(["010-projects"]);

      // Fixing the file and rerunning picks up exactly where it stopped.
      const fixed = [
        file("010-projects", "CREATE TABLE projects (id text);"),
        file("020-broken", "-- depends-on: 010-projects\nCREATE TABLE broken (id int);"),
        file("030-after", "-- depends-on: 020-broken\nCREATE TABLE after_t (id int);"),
      ];
      expect(await migrate(pool, fixed)).toEqual({
        applied: ["020-broken", "030-after"],
        skipped: ["010-projects"],
      });
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    }
  });

  it("does not apply a file whose dependency is missing from the set", async () => {
    const { pool, schema } = await isolatedPool();
    try {
      await expect(
        migrate(pool, [
          file("010-projects", "CREATE TABLE projects (id text);"),
          file("020-orphan", "-- depends-on: 015-vanished\nCREATE TABLE orphan (id int);"),
        ]),
      ).rejects.toThrow(/migration 020-orphan depends on unknown migration 015-vanished/);

      const { rows } = await pool.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = $1",
        [schema],
      );
      expect(rows).toHaveLength(0);
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    }
  });

  it("serialises two concurrent runs so each migration applies once", async () => {
    const { pool, schema } = await isolatedPool();
    try {
      const files = [
        file("010-projects", "CREATE TABLE projects (id text);"),
        file("011-receipts", "-- depends-on: 010-projects\nCREATE TABLE receipts (id text);"),
      ];
      const [a, b] = await Promise.all([migrate(pool, files), migrate(pool, files)]);

      const applied = [...a.applied, ...b.applied];
      expect(applied.sort()).toEqual(["010-projects", "011-receipts"]);
      expect((await appliedRows(pool)).map((r) => r.id)).toEqual([
        "010-projects",
        "011-receipts",
      ]);
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    }
  });

  it("keeps migrations outside the search path untouched", async () => {
    const { pool, schema } = await isolatedPool();
    try {
      await migrate(pool, [file("010-projects", "CREATE TABLE projects (id text);")]);
      const { rows } = await admin.query<{ n: string }>(
        "SELECT count(*)::text AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'projects'",
      );
      expect(rows[0]?.n).toBe("0");
      expect(schema).toMatch(/^rp_f02_/);
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    }
  });
});
