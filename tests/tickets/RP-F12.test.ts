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
import { appendProjectEvent } from "@rotaryphone/api/events/project-log";
import {
  DEFAULT_PROJECT_PAGE_SIZE,
  MAX_PROJECT_PAGE_SIZE,
  decodeCursor,
  encodeCursor,
  getProject,
  listProjects,
} from "@rotaryphone/api/projects/query";

/**
 * The read side is where "not yours" turns into "not visible", so the suite runs
 * against a real database: the visibility rule is the membership join itself,
 * and a stubbed pool would let a broken join pass.
 */
const PROJECTS_SQL = fileURLToPath(new URL("../../infra/migrations/010-projects.sql", import.meta.url));
const EVENTS_SQL = fileURLToPath(
  new URL("../../infra/migrations/012-project-events.sql", import.meta.url),
);

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-F12 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(): Promise<Pool> {
  const schema = `rp_f12_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max: 4 });
  const files: MigrationFile[] = [
    { id: "010-projects", sql: await readFile(PROJECTS_SQL, "utf8") },
    { id: "012-project-events", sql: await readFile(EVENTS_SQL, "utf8") },
  ];
  await migrate(pool, files);
  return pool;
}

const alice: Principal = { kind: "human", id: "alice@example.test" };
const bob: Principal = { kind: "human", id: "bob@example.test" };
const coordinator: Principal = { kind: "coordinator", id: "coordinator-1" };

async function expectApiError(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toBeInstanceOf(ApiError);
  try {
    await promise;
  } catch (error) {
    expect((error as ApiError).code).toBe(code);
    return;
  }
  throw new Error("expected an ApiError");
}

describe("RP-F12 cursor encoding", () => {
  it("round-trips an encoded cursor", () => {
    const cursor = { createdAt: "2026-11-30 06:00:00.123456+00", id: "00000000-0000-4000-8000-000000000001" };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
  });

  it("rejects an empty or malformed cursor instead of restarting the page", () => {
    expect(() => decodeCursor("")).toThrowError(ApiError);
    expect(() => decodeCursor(Buffer.from("no-separator", "utf8").toString("base64url"))).toThrowError(
      ApiError,
    );
    expect(() => decodeCursor(Buffer.from("not-a-date|abc", "utf8").toString("base64url"))).toThrowError(
      ApiError,
    );
  });

  it("rejects a cursor whose id is empty", () => {
    expect(() =>
      decodeCursor(Buffer.from("2026-11-30T06:00:00.000Z|", "utf8").toString("base64url")),
    ).toThrowError(ApiError);
  });
});

describe("RP-F12 listing projects", () => {
  it("lists only the projects the principal belongs to", async () => {
    const pool = await freshSchema();
    try {
      const owned = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      await createProject(bob, { slug: "beta", name: "Beta" }, { pool });

      const page = await listProjects({ pool }, alice);
      expect(page.projects.map((project) => project.slug)).toEqual(["alpha"]);
      expect(page.projects[0]).toMatchObject({ id: owned.id, role: "owner", version: 1 });
      expect(page.hasMore).toBe(false);
      expect(page.nextCursor).toBeNull();
    } finally {
      await pool.end();
    }
  });

  it("does not leak a project the caller merely can guess", async () => {
    const pool = await freshSchema();
    try {
      await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      await createProject(bob, { slug: "beta", name: "Beta" }, { pool });

      // Bob is a member of beta only; alpha must not appear in any page size.
      for (const limit of [1, 5, MAX_PROJECT_PAGE_SIZE]) {
        const page = await listProjects({ pool }, bob, { limit });
        expect(page.projects.map((project) => project.slug)).toEqual(["beta"]);
      }
    } finally {
      await pool.end();
    }
  });

  it("answers an empty page for a principal that is not a person", async () => {
    const pool = await freshSchema();
    try {
      await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      const page = await listProjects({ pool }, coordinator);
      expect(page).toEqual({ projects: [], nextCursor: null, hasMore: false });
    } finally {
      await pool.end();
    }
  });

  it("reports the caller's role, including a non-owning one", async () => {
    const pool = await freshSchema();
    try {
      const alpha = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      await updateMember(
        { pool },
        alice,
        alpha.id,
        bob.id,
        { role: "author", expectedVersion: 1 },
        "human",
      );
      const page = await listProjects({ pool }, bob);
      expect(page.projects[0]?.role).toBe("author");
    } finally {
      await pool.end();
    }
  });

  it("carries the event watermark a subscriber needs", async () => {
    const pool = await freshSchema();
    try {
      const alpha = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await appendProjectEvent(client, {
          projectId: alpha.id,
          type: "project.updated",
          version: 2,
          summary: { field: "name" },
        });
        const watermark = await appendProjectEvent(client, {
          projectId: alpha.id,
          type: "project.updated",
          version: 3,
          summary: { field: "timeZone" },
        });
        await client.query("COMMIT");
        const page = await listProjects({ pool }, alice);
        expect(page.projects[0]?.eventWatermark).toBe(watermark);
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }
  });

  it("defaults the page size and refuses an out-of-range limit", async () => {
    const pool = await freshSchema();
    try {
      expect(DEFAULT_PROJECT_PAGE_SIZE).toBeGreaterThan(0);
      await expectApiError(listProjects({ pool }, alice, { limit: 0 }), "VALIDATION_FAILED");
      await expectApiError(listProjects({ pool }, alice, { limit: 1.5 }), "VALIDATION_FAILED");
      await expectApiError(
        listProjects({ pool }, alice, { limit: MAX_PROJECT_PAGE_SIZE + 1 }),
        "VALIDATION_FAILED",
      );
      await expect(listProjects({ pool }, alice, { limit: String(DEFAULT_PROJECT_PAGE_SIZE) })).resolves
        .toMatchObject({ hasMore: false });
    } finally {
      await pool.end();
    }
  });
});

describe("RP-F12 cursor stability", () => {
  it("walks a list newer than the page size without repeating or skipping", async () => {
    const pool = await freshSchema();
    try {
      const created: string[] = [];
      for (let index = 0; index < 7; index += 1) {
        const project = await createProject(
          alice,
          { slug: `p-${index}`, name: `Project ${index}` },
          { pool },
        );
        created.push(project.id);
      }

      const seen: string[] = [];
      let cursor: string | null = null;
      for (let round = 0; round < 10; round += 1) {
        const page = await listProjects({ pool }, alice, { limit: 2, cursor: cursor ?? undefined });
        seen.push(...page.projects.map((project) => project.id));
        if (!page.hasMore) break;
        cursor = page.nextCursor;
        expect(cursor).not.toBeNull();
      }

      expect(seen).toHaveLength(created.length);
      expect(new Set(seen).size).toBe(created.length);
      expect(new Set(seen)).toEqual(new Set(created));
    } finally {
      await pool.end();
    }
  });

  it("does not disturb a walk when a new project appears mid-pagination", async () => {
    const pool = await freshSchema();
    try {
      const first = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      await createProject(alice, { slug: "bravo", name: "Bravo" }, { pool });
      await createProject(alice, { slug: "charlie", name: "Charlie" }, { pool });

      const page = await listProjects({ pool }, alice, { limit: 2 });
      const seen = page.projects.map((project) => project.id);
      expect(page.hasMore).toBe(true);

      // A project created between pages is newer, so it sorts before the cursor
      // and simply does not appear in this walk. The rows already passed are the
      // ones the cursor protects.
      await createProject(alice, { slug: "delta", name: "Delta" }, { pool });

      const next = await listProjects({ pool }, alice, {
        limit: 2,
        cursor: page.nextCursor ?? undefined,
      });
      seen.push(...next.projects.map((project) => project.id));
      expect(seen).toContain(first.id);
      expect(new Set(seen).size).toBe(seen.length);
      expect(next.projects.map((project) => project.slug)).not.toContain("delta");
    } finally {
      await pool.end();
    }
  });

  it("keeps rows with identical timestamps distinct", async () => {
    // Every project shares one `created_at`: the tie-breaker has to be the id,
    // and a cursor that kept only the timestamp would loop or skip.
    const pool = await freshSchema();
    try {
      for (let index = 0; index < 4; index += 1) {
        await createProject(alice, { slug: `same-${index}`, name: `Same ${index}` }, { pool });
      }
      await pool.query("UPDATE projects SET created_at = '2026-11-30 06:00:00+00'");

      const seen: string[] = [];
      let cursor: string | null = null;
      for (let round = 0; round < 8; round += 1) {
        const page = await listProjects({ pool }, alice, { limit: 1, cursor: cursor ?? undefined });
        seen.push(...page.projects.map((project) => project.id));
        if (!page.hasMore) break;
        cursor = page.nextCursor;
      }
      expect(seen).toHaveLength(4);
      expect(new Set(seen).size).toBe(4);
    } finally {
      await pool.end();
    }
  });

  it("refuses a corrupt cursor rather than silently starting over", async () => {
    const pool = await freshSchema();
    try {
      await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      await expectApiError(listProjects({ pool }, alice, { cursor: "!!!" }), "VALIDATION_FAILED");
    } finally {
      await pool.end();
    }
  });
});

describe("RP-F12 reading one project", () => {
  it("returns the project for a member", async () => {
    const pool = await freshSchema();
    try {
      const alpha = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      const detail = await getProject({ pool }, alice, alpha.id);
      expect(detail).toMatchObject({
        id: alpha.id,
        slug: "alpha",
        name: "Alpha",
        timeZone: "Asia/Shanghai",
        role: "owner",
        ownerId: alice.id,
        memberCount: 1,
        eventWatermark: "0",
      });
    } finally {
      await pool.end();
    }
  });

  it("answers 404 NOT_FOUND for a project the caller is not in", async () => {
    const pool = await freshSchema();
    try {
      const alpha = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      await createProject(bob, { slug: "beta", name: "Beta" }, { pool });
      // Bob exists and is a member elsewhere; alpha is still invisible, and the
      // answer must be 404 rather than 403 so ids cannot be probed.
      await expectApiError(getProject({ pool }, bob, alpha.id), "NOT_FOUND");
    } finally {
      await pool.end();
    }
  });

  it("answers 404 NOT_FOUND for a project that does not exist", async () => {
    const pool = await freshSchema();
    try {
      await expectApiError(
        getProject({ pool }, alice, "00000000-0000-4000-8000-000000000000"),
        "NOT_FOUND",
      );
    } finally {
      await pool.end();
    }
  });

  it("answers 404 NOT_FOUND for a service principal", async () => {
    const pool = await freshSchema();
    try {
      const alpha = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      await expectApiError(getProject({ pool }, coordinator, alpha.id), "NOT_FOUND");
    } finally {
      await pool.end();
    }
  });

  it("rejects an empty project id", async () => {
    const pool = await freshSchema();
    try {
      await expectApiError(getProject({ pool }, alice, "  "), "VALIDATION_FAILED");
    } finally {
      await pool.end();
    }
  });

  it("counts every member and reports the owner, not the creator", async () => {
    const pool = await freshSchema();
    try {
      const alpha = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      await updateMember(
        { pool },
        alice,
        alpha.id,
        bob.id,
        { role: "owner", expectedVersion: 1 },
        "human",
      );
      // Ownership moved to bob, so the detail must name bob even though alice
      // created the row. `created_by` would have answered the wrong question.
      const detail = await getProject({ pool }, bob, alpha.id);
      expect(detail.ownerId).toBe(bob.id);
      expect(detail.memberCount).toBe(2);
      expect(detail.role).toBe("owner");
    } finally {
      await pool.end();
    }
  });
});
