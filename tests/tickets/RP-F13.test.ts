import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import type { Pool } from "pg";
import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";
import { ApiError } from "@rotaryphone/api/http/errors";
import type { Principal } from "@rotaryphone/api/auth/principal";
import type { ServiceGrant } from "@rotaryphone/api/auth/project-guard";
import { createProject } from "@rotaryphone/api/projects/create";
import { readEvents } from "@rotaryphone/api/events/project-log";
import { registerRepository } from "@rotaryphone/api/repos/registry";
import {
  BASELINE_OBSERVER_KIND,
  assertBaselineRef,
  assertObservedAt,
  assertSha,
  baselineHistory,
  currentBaseline,
  registerBaseline,
  resolveBaselineForDispatch,
} from "@rotaryphone/api/repos/baseline";

/**
 * A baseline is the commit a run started from, so the properties that matter are
 * mostly about what the API refuses to forget or overwrite. Those are properties
 * of stored rows and of a database trigger, which is why this suite runs against
 * a real PostgreSQL.
 */
const MIGRATION_DIR = new URL("../../infra/migrations/", import.meta.url);

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-F13 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(max = 4): Promise<Pool> {
  const schema = `rp_f13_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max });
  const files: MigrationFile[] = [];
  for (const id of [
    "010-projects",
    "011-command-receipts",
    "012-project-events",
    "013-repositories",
    "014-repository-baselines",
  ]) {
    const sql = await readFile(new URL(`${id}.sql`, MIGRATION_DIR), "utf8");
    files.push({ id, sql });
  }
  await migrate(pool, files);
  return pool;
}

const alice: Principal = { kind: "human", id: "alice@example.test" };
const coordinator: Principal = { kind: "coordinator", id: "sync-1" };
const runner: Principal = { kind: "runner", id: "runner-1" };

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_256 = "c".repeat(64);

async function expectApiError(promise: Promise<unknown>, code: string): Promise<ApiError> {
  await expect(promise).rejects.toBeInstanceOf(ApiError);
  try {
    await promise;
  } catch (error) {
    expect((error as ApiError).code).toBe(code);
    return error as ApiError;
  }
  throw new Error("expected an ApiError");
}

interface Seeded {
  pool: Pool;
  projectId: string;
  repositoryId: string;
}

async function seed(): Promise<Seeded> {
  const pool = await freshSchema();
  const project = await createProject(
    alice,
    { slug: "alpha", name: "Alpha" },
    { pool },
  );
  const repository = await registerRepository(
    { pool },
    alice,
    project.id,
    {
      name: "app",
      sourceRef: "https://git.example.test/team/app.git",
      allowedRefs: ["main", "release/1.0"],
    },
  );
  return { pool, projectId: project.id, repositoryId: repository.id };
}

/**
 * `registerBaseline` 现在要求这个服务在**这个项目**里有授权，而不只是
 * 「身份是 coordinator」。基线登记会推动 repository_baseline_heads，正是
 * 派工要用的那个提交，所以「是某台协调器」不等于「被这个项目委托」。
 */
function depsFor(pool: Pool, projectId: string): { pool: Pool; services: ServiceGrant[] } {
  return {
    pool,
    services: [{ serviceId: coordinator.id, projectId, permissions: ["project.read"], enabled: true }],
  };
}

describe("RP-F13 sha and ref validation", () => {
  it("accepts complete object names only", () => {
    expect(assertSha(SHA_A)).toBe(SHA_A);
    expect(assertSha(SHA_256)).toBe(SHA_256);
    // Normalising case is safe: a SHA is a lower-case hex string by definition.
    expect(assertSha("  " + SHA_A.toUpperCase() + "  ")).toBe(SHA_A);
  });

  it("refuses abbreviations, which are ambiguous by construction", () => {
    for (const sha of ["", "   ", "a".repeat(7), "a".repeat(39), "a".repeat(41), "main", "HEAD~1"]) {
      expect(() => assertSha(sha), sha).toThrowError(ApiError);
    }
    expect(() => assertSha(SHA_A.slice(0, 39) + "z")).toThrowError(/完整的 40 位/u);
  });

  it("refuses a ref that could be handed to git as an option or a range", () => {
    for (const ref of ["", "  ", "-x", "--force", "a..b", "ref@{1}", "main branch", "rel*"]) {
      expect(() => assertBaselineRef(ref), ref).toThrowError(ApiError);
    }
    expect(assertBaselineRef("  release/1.0  ")).toBe("release/1.0");
  });

  it("refuses an observation from the future", () => {
    const now = () => new Date("2026-11-30T12:00:00.000Z");
    // A skewed clock would otherwise pin the head forever, because the head only
    // advances on a newer `observed_at`.
    expect(() => assertObservedAt("2026-11-30T12:05:00.000Z", now)).toThrowError(ApiError);
    expect(assertObservedAt("2026-11-30T11:59:00.000Z", now).toISOString()).toBe(
      "2026-11-30T11:59:00.000Z",
    );
  });
});

describe("RP-F13 observation authority", () => {
  it("only accepts the trusted sync identity", async () => {
    const { pool, projectId, repositoryId } = await seed();
    try {
      // A human who can edit the plan still must not declare what a ref points at:
      // that claim decides which tree future runs execute.
      const denied = await expectApiError(
        registerBaseline({ pool }, alice, projectId, repositoryId, { ref: "main", sha: SHA_A }),
        "FORBIDDEN",
      );
      expect(denied.message).toMatch(/受信仓库同步身份/u);
      await expectApiError(
        registerBaseline({ pool }, runner, projectId, repositoryId, { ref: "main", sha: SHA_A }),
        "FORBIDDEN",
      );
      expect(BASELINE_OBSERVER_KIND).toBe("coordinator");
      const result = await registerBaseline(depsFor(pool, projectId), coordinator, projectId, repositoryId, {
        ref: "main",
        sha: SHA_A,
      });
      expect(result.baseline.sha).toBe(SHA_A);
      expect(result.baseline.observer).toBe("sync-1");
    } finally {
      await pool.end();
    }
  });

  it("hides a repository that belongs to another project", async () => {
    const { pool, projectId, repositoryId } = await seed();
    try {
      const other = await createProject(alice, { slug: "beta", name: "Beta" }, { pool });
      // 404 rather than 403: an outsider must not be able to probe ids.
      await expectApiError(
        registerBaseline(depsFor(pool, projectId), coordinator, other.id, repositoryId, {
          ref: "main",
          sha: SHA_A,
        }),
        "NOT_FOUND",
      );
      expect(projectId).not.toBe(other.id);
    } finally {
      await pool.end();
    }
  });

  it("refuses a coordinator that this project never granted", async () => {
    // 「是一台协调器」不等于「被这个项目委托」。缺了项目级授权，任何服务账号
    // 都能推动任意项目的基线头 —— 也就是钉死一个项目从没批准过的提交。
    const { pool, projectId, repositoryId } = await seed();
    try {
      // 授权在别的项目上，调用指向本项目：应当被当作不存在。
      const other = await createProject(alice, { slug: "gamma", name: "Gamma" }, { pool });
      await expectApiError(
        registerBaseline(depsFor(pool, other.id), coordinator, projectId, repositoryId, {
          ref: "main",
          sha: SHA_A,
        }),
        "NOT_FOUND",
      );
      // 被禁用的授权同样拒绝。
      const disabled = {
        pool,
        services: [
          { serviceId: coordinator.id, projectId, permissions: ["project.read" as const], enabled: false },
        ],
      };
      await expectApiError(
        registerBaseline(disabled, coordinator, projectId, repositoryId, { ref: "main", sha: SHA_B }),
        "FORBIDDEN",
      );
      await other; // 仅为让项目确实被创建
    } finally {
      await pool.end();
    }
  });

  it("refuses a ref the repository never authorised", async () => {
    const { pool, projectId, repositoryId } = await seed();
    try {
      const error = await expectApiError(
        registerBaseline(depsFor(pool, projectId), coordinator, projectId, repositoryId, {
          ref: "release/2027",
          sha: SHA_A,
        }),
        "VALIDATION_FAILED",
      );
      expect((error.details as { allowedRefs?: string[] }).allowedRefs).toEqual([
        "main",
        "release/1.0",
      ]);
    } finally {
      await pool.end();
    }
  });
});

describe("RP-F13 append-only history", () => {
  it("keeps the old observation when the ref moves", async () => {
    const { pool, projectId, repositoryId } = await seed();
    try {
      const first = await registerBaseline(depsFor(pool, projectId), coordinator, projectId, repositoryId, {
        ref: "main",
        sha: SHA_A,
        observedAt: "2026-11-20T09:00:00.000Z",
      });
      const second = await registerBaseline(depsFor(pool, projectId), coordinator, projectId, repositoryId, {
        ref: "main",
        sha: SHA_B,
        observedAt: "2026-11-20T10:00:00.000Z",
      });

      expect(first.advanced).toBe(true);
      expect(second.advanced).toBe(true);
      expect(second.head?.sha).toBe(SHA_B);

      const history = await baselineHistory({ pool }, alice, projectId, repositoryId, "main");
      expect(history.map((row) => row.sha)).toEqual([SHA_B, SHA_A]);
      // The old row still says what it said: this is the whole point.
      expect(history[1]?.observedAt).toBe("2026-11-20T09:00:00.000Z");
    } finally {
      await pool.end();
    }
  });

  it("refuses to rewrite a recorded observation", async () => {
    const { pool, projectId, repositoryId } = await seed();
    try {
      await registerBaseline(depsFor(pool, projectId), coordinator, projectId, repositoryId, {
        ref: "main",
        sha: SHA_A,
      });
      // Enforced in the database, not merely by convention: an UPDATE would
      // rewrite what a past run started from.
      await expect(
        pool.query("UPDATE repository_baselines SET sha = $1", [SHA_B]),
      ).rejects.toThrowError(/append-only/u);
      const history = await baselineHistory({ pool }, alice, projectId, repositoryId, "main");
      expect(history.map((row) => row.sha)).toEqual([SHA_A]);
    } finally {
      await pool.end();
    }
  });

  it("treats a repeated report as a no-op", async () => {
    const { pool, projectId, repositoryId } = await seed();
    try {
      const first = await registerBaseline(depsFor(pool, projectId), coordinator, projectId, repositoryId, {
        ref: "main",
        sha: SHA_A,
        observedAt: "2026-11-20T09:00:00.000Z",
      });
      const second = await registerBaseline(depsFor(pool, projectId), coordinator, projectId, repositoryId, {
        ref: "main",
        sha: SHA_A,
        observedAt: "2026-11-20T09:05:00.000Z",
      });
      expect(first.duplicate).toBe(false);
      expect(second.duplicate).toBe(true);
      // The row is not written twice, but the *confirmation* is fresher, so the
      // head moves forward in time while still naming the same commit.
      expect(second.advanced).toBe(true);
      expect(second.head?.sha).toBe(SHA_A);
      expect(second.head?.observedAt).toBe("2026-11-20T09:05:00.000Z");

      const history = await baselineHistory({ pool }, alice, projectId, repositoryId, "main");
      expect(history).toHaveLength(1);
      // A poller reporting the same commit every five minutes must not fill the
      // project log.
      const events = await readEvents(pool, projectId);
      expect(events.events.filter((event) => event.type === "repository.baseline")).toHaveLength(1);
    } finally {
      await pool.end();
    }
  });
});

describe("RP-F13 head and dispatch", () => {
  it("never moves the head backwards on an out-of-order report", async () => {
    const { pool, projectId, repositoryId } = await seed();
    try {
      await registerBaseline(depsFor(pool, projectId), coordinator, projectId, repositoryId, {
        ref: "main",
        sha: SHA_A,
        observedAt: "2026-11-20T10:00:00.000Z",
      });
      // A slow poll that started at 09:00 and finished after the 10:00 one.
      const late = await registerBaseline(depsFor(pool, projectId), coordinator, projectId, repositoryId, {
        ref: "main",
        sha: SHA_B,
        observedAt: "2026-11-20T09:00:00.000Z",
      });
      expect(late.advanced).toBe(false);
      expect(late.head?.sha).toBe(SHA_A);

      const current = await currentBaseline({ pool }, alice, projectId, repositoryId, "main");
      expect(current?.sha).toBe(SHA_A);
      // Both observations are kept; only the head refuses to regress.
      const history = await baselineHistory({ pool }, alice, projectId, repositoryId, "main");
      expect(history.map((row) => row.sha)).toEqual([SHA_A, SHA_B]);
    } finally {
      await pool.end();
    }
  });

  it("reproduces the version that was confirmed, not whatever the ref says now", async () => {
    const { pool, projectId, repositoryId } = await seed();
    try {
      // Nothing observed yet: the caller decides what "not ready" means.
      expect(await resolveBaselineForDispatch({ pool }, projectId, repositoryId, "main")).toBeNull();

      await registerBaseline(depsFor(pool, projectId), coordinator, projectId, repositoryId, {
        ref: "main",
        sha: SHA_A,
        observedAt: "2026-11-20T09:00:00.000Z",
      });
      await registerBaseline(depsFor(pool, projectId), coordinator, projectId, repositoryId, {
        ref: "main",
        sha: SHA_B,
        observedAt: "2026-11-20T10:00:00.000Z",
      });

      const pinned = await resolveBaselineForDispatch({ pool }, projectId, repositoryId, "main");
      expect(pinned).toEqual({ sha: SHA_B, observedAt: "2026-11-20T10:00:00.000Z" });
      // A dispatch pinned to SHA_A still resolves after main moved on: the old
      // observation is permanent, so a rerun can be given the same commit.
      const history = await baselineHistory({ pool }, alice, projectId, repositoryId, "main");
      expect(history.some((row) => row.sha === SHA_A)).toBe(true);
    } finally {
      await pool.end();
    }
  });

  it("records one project event per new observation", async () => {
    const { pool, projectId, repositoryId } = await seed();
    try {
      await registerBaseline(depsFor(pool, projectId), coordinator, projectId, repositoryId, {
        ref: "main",
        sha: SHA_A,
      });
      const events = await readEvents(pool, projectId);
      const baseline = events.events.filter((event) => event.type === "repository.baseline");
      expect(baseline).toHaveLength(1);
      expect(baseline[0]?.summary).toMatchObject({
        repositoryId,
        repository: "app",
        ref: "main",
        sha: SHA_A,
      });
    } finally {
      await pool.end();
    }
  });
});

describe("RP-F13 migration shape", () => {
  it("indexes the observation key it deduplicates on", async () => {
    const pool = await freshSchema();
    try {
      const { rows } = await pool.query<{ conname: string }>(
        `SELECT conname FROM pg_constraint
          WHERE conrelid = 'repository_baselines'::regclass AND contype = 'u'`,
      );
      expect(rows.map((row) => row.conname)).toContain("repository_baselines_observation_key");
    } finally {
      await pool.end();
    }
  });

  it("constrains the sha column to complete names", async () => {
    const pool = await freshSchema();
    try {
      const project = await createProject(alice, { slug: "gamma", name: "Gamma" }, { pool });
      const repository = await registerRepository({ pool }, alice, project.id, {
        name: "app",
        sourceRef: "https://git.example.test/team/app.git",
        allowedRefs: ["main"],
      });
      // The check constraint is the second line of defence: a code path that
      // forgot to call assertSha still cannot store a short SHA.
      await expect(
        pool.query(
          `INSERT INTO repository_baselines (id, project_id, repository_id, ref, sha, observed_at, observer)
           VALUES (gen_random_uuid(), $1, $2, 'main', 'abc123', now(), 'sync-1')`,
          [project.id, repository.id],
        ),
      ).rejects.toThrowError(/repository_baselines_sha_is_complete/u);
    } finally {
      await pool.end();
    }
  });

  it("cascades with the repository it describes", async () => {
    const { pool, projectId, repositoryId } = await seed();
    try {
      await registerBaseline(depsFor(pool, projectId), coordinator, projectId, repositoryId, {
        ref: "main",
        sha: SHA_A,
      });
      await pool.query("DELETE FROM repositories WHERE id = $1::uuid", [repositoryId]);
      const { rows } = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM repository_baselines",
      );
      expect(rows[0]?.count).toBe("0");
      const heads = await pool.query("SELECT 1 FROM repository_baseline_heads");
      expect(heads.rowCount).toBe(0);
    } finally {
      await pool.end();
    }
  });
});
