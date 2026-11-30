import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Pool, PoolClient } from "pg";

/**
 * A migration is one SQL file plus the migrations it must run after. The id is
 * the file name without `.sql` — `010-projects` — and is what other files put in
 * their `depends-on` header. The numeric prefix is only for humans reading the
 * directory: *order comes from dependencies*, never from the number.
 */
export interface MigrationFile {
  id: string;
  sql: string;
}

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

/** Header directive, e.g. `-- depends-on: 010-projects, 011-command-receipts`. */
const DEPENDS_ON = /^\s*--\s*depends-on\s*:\s*(.*)$/i;
const LOCK_KEY = "rotaryphone:migrations";
/** Advisory lock key must be two int4s; this pair is arbitrary but stable. */
const LOCK_IDS = [0x726f_7461, 0x7279_7068] as const;

export class MigrationError extends Error {
  /** Plain field, not a parameter property: see ProgressError for why. */
  readonly migrationId: string | null;

  constructor(message: string, migrationId: string | null, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "MigrationError";
    this.migrationId = migrationId;
  }
}

/** Parse the dependencies declared in a migration's comment header. */
export function parseDependsOn(sql: string): string[] {
  const ids: string[] = [];
  for (const line of sql.split(/\r?\n/)) {
    const match = DEPENDS_ON.exec(line);
    if (!match) continue;
    const list = (match[1] ?? "").split(",");
    for (const raw of list) {
      const id = raw.trim();
      if (id !== "" && !ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

export function checksum(sql: string): string {
  return createHash("sha256").update(sql, "utf8").digest("hex");
}

/**
 * Order migrations so every file comes after everything it depends on.
 *
 * Siblings at the same level are ordered by id, which is what makes the order
 * stable across machines and across branches merging in either order: two
 * branches that both depend on `010-projects` produce the same sequence whether
 * their files were copied in first or last.
 *
 * Cycles and unknown dependencies raise instead of being applied blindly — a
 * cycle means the graph is wrong, and applying a partial order would leave the
 * database in a state no future run can explain.
 */
export function orderMigrations(files: MigrationFile[]): MigrationFile[] {
  const byId = new Map(files.map((file) => [file.id, file]));
  const deps = new Map<string, string[]>();
  for (const file of files) {
    const declared = parseDependsOn(file.sql);
    for (const dep of declared) {
      if (!byId.has(dep)) {
        throw new MigrationError(
          `migration ${file.id} depends on unknown migration ${dep}`,
          file.id,
        );
      }
    }
    deps.set(file.id, declared);
  }

  const sorted = [...byId.keys()].sort((a, b) => a.localeCompare(b));
  const ordered: MigrationFile[] = [];
  const state = new Map<string, "visiting" | "done">();
  const path: string[] = [];

  function visit(id: string): void {
    const mark = state.get(id);
    if (mark === "done") return;
    if (mark === "visiting") {
      const cycle = [...path.slice(path.indexOf(id)), id].join(" -> ");
      throw new MigrationError(`migration dependency cycle: ${cycle}`, id);
    }
    state.set(id, "visiting");
    path.push(id);
    for (const dep of [...(deps.get(id) ?? [])].sort((a, b) => a.localeCompare(b))) {
      visit(dep);
    }
    path.pop();
    state.set(id, "done");
    ordered.push(byId.get(id) as MigrationFile);
  }

  for (const id of sorted) visit(id);
  return ordered;
}

/** Read `NNN-name.sql` files from a directory and parse their dependencies. */
export async function readMigrations(dir: string): Promise<MigrationFile[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: MigrationFile[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith(".sql")) continue;
    files.push({
      id: entry.name.slice(0, -".sql".length),
      sql: await readFile(join(dir, entry.name), "utf8"),
    });
  }
  return files;
}

async function ensureLedger(client: PoolClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id          text        PRIMARY KEY,
      checksum    text        NOT NULL,
      applied_at  timestamptz NOT NULL DEFAULT now()
    )
  `);
}

interface AppliedRow {
  id: string;
  checksum: string;
}

/**
 * Apply every migration whose id is not yet in `schema_migrations`.
 *
 * Already-applied files are confirmed by checksum, not re-run: an edited
 * migration means the file no longer describes the database, so the run stops
 * and names the file instead of silently diverging.
 *
 * The whole run holds one advisory lock. Two API instances starting at once
 * therefore serialise, and the second one finds the ledger already filled.
 */
export async function migrate(
  pool: Pool,
  filesWithDependencies: MigrationFile[],
): Promise<MigrationResult> {
  const ordered = orderMigrations(filesWithDependencies);
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1, $2)", [...LOCK_IDS]);
    try {
      await ensureLedger(client);
      const { rows } = await client.query<AppliedRow>(
        "SELECT id, checksum FROM schema_migrations ORDER BY id",
      );
      const applied = new Map(rows.map((row) => [row.id, row.checksum]));

      const known = new Set(filesWithDependencies.map((file) => file.id));
      for (const id of applied.keys()) {
        if (!known.has(id)) {
          throw new MigrationError(
            `applied migration ${id} is missing from the migration set`,
            id,
          );
        }
      }

      const result: MigrationResult = { applied: [], skipped: [] };
      const satisfied = new Set<string>();

      for (const file of ordered) {
        const previous = applied.get(file.id);
        if (previous !== undefined) {
          if (previous !== checksum(file.sql)) {
            throw new MigrationError(
              `migration ${file.id} changed after it was applied (checksum mismatch)`,
              file.id,
            );
          }
          satisfied.add(file.id);
          result.skipped.push(file.id);
          continue;
        }

        for (const dep of parseDependsOn(file.sql)) {
          if (!satisfied.has(dep)) {
            throw new MigrationError(
              `migration ${file.id} requires ${dep}, which is not applied yet`,
              file.id,
            );
          }
        }

        // One transaction per file: a failing migration leaves neither its
        // statements nor its ledger row behind.
        await client.query("BEGIN");
        try {
          await client.query(file.sql);
          await client.query("INSERT INTO schema_migrations (id, checksum) VALUES ($1, $2)", [
            file.id,
            checksum(file.sql),
          ]);
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK").catch(() => undefined);
          throw new MigrationError(
            `migration ${file.id} failed: ${(error as Error).message}`,
            file.id,
            { cause: error },
          );
        }
        satisfied.add(file.id);
        result.applied.push(file.id);
      }
      return result;
    } finally {
      await client.query("SELECT pg_advisory_unlock($1, $2)", [...LOCK_IDS]).catch(() => undefined);
    }
  } finally {
    client.release();
  }
}
