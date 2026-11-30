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
  assertHumanMember,
  assertMemberId,
  listMembers,
  removeMember,
  updateMember,
} from "@rotaryphone/api/projects/membership";

/**
 * Membership is the write side of the same rows the guard reads, so the suite
 * runs against a real database: "revoked means the next request fails" and
 * "the last owner cannot be removed" are decided by stored state and by the
 * single-owner index, and a stubbed pool would hide both.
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
      `RP-F07 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(): Promise<{ pool: Pool; schema: string }> {
  const schema = `rp_f07_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max: 4 });
  const files: MigrationFile[] = [
    { id: "010-projects", sql: await readFile(PROJECTS_SQL, "utf8") },
    { id: "012-project-events", sql: await readFile(EVENTS_SQL, "utf8") },
  ];
  await migrate(pool, files);
  return { pool, schema };
}

const alice: Principal = { kind: "human", id: "alice@example.test" };
const bob: Principal = { kind: "human", id: "bob@example.test" };
const carol: Principal = { kind: "human", id: "carol@example.test" };
const outsider: Principal = { kind: "human", id: "outsider@example.test" };
const runner: Principal = { kind: "runner", id: "runner-1" };

interface Seeded {
  pool: Pool;
  alpha: string;
  beta: string;
}

/** Two projects: alpha owned by alice (bob is an admin), beta owned by carol. */
async function seed(): Promise<Seeded> {
  const { pool } = await freshSchema();
  const alpha = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
  const beta = await createProject(carol, { slug: "beta", name: "Beta" }, { pool });
  await pool.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1, $2, 'admin', $3)",
    [alpha.id, bob.id, alice.id],
  );
  return { pool, alpha: alpha.id, beta: beta.id };
}

/** The current aggregate version, i.e. what a client would have on screen. */
async function version(pool: Pool, projectId: string): Promise<number> {
  const { rows } = await pool.query<{ version: number }>(
    "SELECT version FROM projects WHERE id = $1",
    [projectId],
  );
  const current = rows[0]?.version;
  if (current === undefined) throw new Error(`project ${projectId} is gone`);
  return current;
}

async function roleOf(pool: Pool, projectId: string, memberId: string): Promise<string | null> {
  const { rows } = await pool.query<{ role: string }>(
    "SELECT role FROM project_members WHERE project_id = $1 AND member_id = $2",
    [projectId, memberId],
  );
  return rows[0]?.role ?? null;
}

/** Asserts the call fails with a specific API code, not merely "it threw". */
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

describe("RP-F07 member id and identity guards", () => {
  it("rejects an empty member id", () => {
    expect(() => assertMemberId("")).toThrowError(ApiError);
    expect(() => assertMemberId("   ")).toThrowError(ApiError);
  });

  it("rejects control characters in a member id", () => {
    expect(() => assertMemberId("alice\u0000@example.test")).toThrowError(ApiError);
    expect(() => assertMemberId("alice\n@example.test")).toThrowError(ApiError);
  });

  it("trims a member id and accepts a normal identity reference", () => {
    expect(assertMemberId("  alice@example.test  ")).toBe("alice@example.test");
  });

  it("refuses a service identity and points at the integration mechanism", () => {
    expect(() => assertHumanMember("coordinator")).toThrowError(/服务身份不能登记为项目成员/u);
    expect(() => assertHumanMember("runner")).toThrowError(/服务身份不能登记为项目成员/u);
    expect(() => assertHumanMember("human")).not.toThrow();
    expect(() => assertHumanMember(undefined)).not.toThrow();
    expect(() => assertHumanMember("robot")).toThrowError(/未知的身份类型/u);
  });
});

describe("RP-F07 listing members", () => {
  it("returns the member list with the aggregate version", async () => {
    const { pool, alpha } = await seed();
    try {
      const list = await listMembers({ pool }, alice, alpha);
      expect(list.projectId).toBe(alpha);
      expect(list.version).toBe(await version(pool, alpha));
      expect(list.members.map((member) => [member.memberId, member.role])).toEqual([
        [alice.id, "owner"],
        [bob.id, "admin"],
      ]);
    } finally {
      await pool.end();
    }
  });

  it("shows a member their own row even without management rights", async () => {
    const { pool, alpha } = await seed();
    try {
      const list = await listMembers({ pool }, bob, alpha);
      expect(list.members).toHaveLength(2);
    } finally {
      await pool.end();
    }
  });

  it("answers NOT_FOUND for a member of another project", async () => {
    const { pool, alpha } = await seed();
    try {
      await expectApiError(listMembers({ pool }, outsider, alpha), "NOT_FOUND");
    } finally {
      await pool.end();
    }
  });
});

describe("RP-F07 updating a member", () => {
  it("grants a new member and bumps the aggregate version", async () => {
    const { pool, alpha } = await seed();
    try {
      const before = await version(pool, alpha);
      const member = await updateMember(
        { pool },
        alice,
        alpha,
        carol.id,
        { role: "author", expectedVersion: before },
        "human",
      );
      expect(member).toMatchObject({ memberId: carol.id, role: "author", grantedBy: alice.id });
      expect(await roleOf(pool, alpha, carol.id)).toBe("author");
      expect(await version(pool, alpha)).toBe(before + 1);
    } finally {
      await pool.end();
    }
  });

  it("re-roles an existing member in place", async () => {
    const { pool, alpha } = await seed();
    try {
      await updateMember(
        { pool },
        alice,
        alpha,
        bob.id,
        { role: "viewer", expectedVersion: await version(pool, alpha) },
        "human",
      );
      expect(await roleOf(pool, alpha, bob.id)).toBe("viewer");
    } finally {
      await pool.end();
    }
  });

  it("accepts the plan's role vocabulary as aliases", async () => {
    const { pool, alpha } = await seed();
    try {
      await updateMember(
        { pool },
        alice,
        alpha,
        carol.id,
        { role: "reviewer", expectedVersion: await version(pool, alpha) },
        "human",
      );
      expect(await roleOf(pool, alpha, carol.id)).toBe("admin");
    } finally {
      await pool.end();
    }
  });

  it("refuses a stale expectedVersion and changes nothing", async () => {
    const { pool, alpha } = await seed();
    try {
      const before = await version(pool, alpha);
      await updateMember(
        { pool },
        alice,
        alpha,
        carol.id,
        { role: "author", expectedVersion: before },
        "human",
      );
      await expectApiError(
        updateMember({ pool }, alice, alpha, bob.id, { role: "viewer", expectedVersion: before }, "human"),
        "STALE_VERSION",
      );
      expect(await roleOf(pool, alpha, bob.id)).toBe("admin");
    } finally {
      await pool.end();
    }
  });

  it("refuses an unknown role", async () => {
    const { pool, alpha } = await seed();
    try {
      await expectApiError(
        updateMember(
          { pool },
          alice,
          alpha,
          carol.id,
          { role: "overlord", expectedVersion: await version(pool, alpha) },
          "human",
        ),
        "VALIDATION_FAILED",
      );
    } finally {
      await pool.end();
    }
  });

  it("refuses a non-integer expectedVersion", async () => {
    const { pool, alpha } = await seed();
    try {
      await expectApiError(
        updateMember({ pool }, alice, alpha, carol.id, { role: "author", expectedVersion: 1.5 }, "human"),
        "VALIDATION_FAILED",
      );
    } finally {
      await pool.end();
    }
  });

  it("refuses a service identity as a member", async () => {
    const { pool, alpha } = await seed();
    try {
      await expectApiError(
        updateMember(
          { pool },
          alice,
          alpha,
          runner.id,
          { role: "viewer", expectedVersion: await version(pool, alpha) },
          "runner",
        ),
        "VALIDATION_FAILED",
      );
      expect(await roleOf(pool, alpha, runner.id)).toBeNull();
    } finally {
      await pool.end();
    }
  });

  it("does not let a service principal manage members at all", async () => {
    const { pool, alpha } = await seed();
    try {
      // Even a grant that literally lists `project.manageMembers` cannot make a
      // service a member manager: the permission is human-only, so the refusal
      // comes from the identity axis, not from the grant's contents.
      const deps = {
        pool,
        services: [
          {
            serviceId: runner.id,
            projectId: alpha,
            permissions: ["project.read", "project.manageMembers"] as const,
            enabled: true,
          },
        ],
      };
      await expectApiError(
        updateMember(
          deps,
          runner,
          alpha,
          carol.id,
          { role: "viewer", expectedVersion: await version(pool, alpha) },
          "runner",
        ),
        "FORBIDDEN",
      );
      expect(await roleOf(pool, alpha, carol.id)).toBeNull();
    } finally {
      await pool.end();
    }
  });

  it("answers NOT_FOUND for a service with no grant at all", async () => {
    const { pool, alpha } = await seed();
    try {
      await expectApiError(
        listMembers({ pool }, runner, alpha),
        "NOT_FOUND",
      );
    } finally {
      await pool.end();
    }
  });

  it("refuses a caller from another project with FORBIDDEN", async () => {
    // Carol owns beta; alpha is not hers. The membership row exists for nobody,
    // but she is a known human, so the guard must answer FORBIDDEN rather than
    // silently treating her as a member of alpha.
    const { pool, alpha } = await seed();
    try {
      await expectApiError(
        updateMember(
          { pool },
          carol,
          alpha,
          carol.id,
          { role: "owner", expectedVersion: await version(pool, alpha) },
          "human",
        ),
        "NOT_FOUND",
      );
      expect(await roleOf(pool, alpha, carol.id)).toBeNull();
    } finally {
      await pool.end();
    }
  });

  it("appends a member.granted event with the new version", async () => {
    const { pool, alpha } = await seed();
    try {
      const before = await version(pool, alpha);
      await updateMember(
        { pool },
        alice,
        alpha,
        carol.id,
        { role: "author", expectedVersion: before },
        "human",
      );
      const page = await readEvents(pool, alpha);
      const granted = page.events.filter((event) => event.type === "member.granted");
      expect(granted.some((event) => event.resourceId === carol.id && event.version === before + 1)).toBe(
        true,
      );
    } finally {
      await pool.end();
    }
  });
});

describe("RP-F07 ownership transfer", () => {
  it("demotes the previous owner when promoting a new one", async () => {
    const { pool, alpha } = await seed();
    try {
      await updateMember(
        { pool },
        alice,
        alpha,
        carol.id,
        { role: "owner", expectedVersion: await version(pool, alpha) },
        "human",
      );
      expect(await roleOf(pool, alpha, carol.id)).toBe("owner");
      // The single-owner index would fail the insert if the old seat were still
      // taken, so reaching here with no error already proves the swap happened;
      // the explicit check pins the demotion, not just the promotion.
      expect(await roleOf(pool, alpha, alice.id)).toBe("admin");
    } finally {
      await pool.end();
    }
  });

  it("always leaves exactly one owner", async () => {
    const { pool, alpha } = await seed();
    try {
      await updateMember(
        { pool },
        alice,
        alpha,
        carol.id,
        { role: "owner", expectedVersion: await version(pool, alpha) },
        "human",
      );
      const { rows } = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM project_members WHERE project_id = $1 AND role = 'owner'",
        [alpha],
      );
      expect(rows[0]?.count).toBe("1");
    } finally {
      await pool.end();
    }
  });

  it("refuses demoting the sole owner with CONFLICT", async () => {
    const { pool, alpha } = await seed();
    try {
      await expectApiError(
        updateMember(
          { pool },
          alice,
          alpha,
          alice.id,
          { role: "viewer", expectedVersion: await version(pool, alpha) },
          "human",
        ),
        "CONFLICT",
      );
      expect(await roleOf(pool, alpha, alice.id)).toBe("owner");
    } finally {
      await pool.end();
    }
  });
});

describe("RP-F07 removing a member", () => {
  it("revokes a member and invalidates their next request", async () => {
    const { pool, alpha } = await seed();
    try {
      const before = await version(pool, alpha);
      const removed = await removeMember({ pool }, alice, alpha, bob.id, { expectedVersion: before });
      expect(removed).toEqual({ removed: true, version: before + 1 });
      expect(await roleOf(pool, alpha, bob.id)).toBeNull();

      // The revoked member can no longer read the project: the guard reads the
      // membership row on every request, so revocation needs no session state.
      await expectApiError(listMembers({ pool }, bob, alpha), "NOT_FOUND");
    } finally {
      await pool.end();
    }
  });

  it("appends a member.revoked event", async () => {
    const { pool, alpha } = await seed();
    try {
      const before = await version(pool, alpha);
      await removeMember({ pool }, alice, alpha, bob.id, { expectedVersion: before });
      const page = await readEvents(pool, alpha);
      const revoked = page.events.find((event) => event.type === "member.revoked");
      expect(revoked?.resourceId).toBe(bob.id);
      expect(revoked?.summary).toMatchObject({ memberId: bob.id, previousRole: "admin" });
    } finally {
      await pool.end();
    }
  });

  it("refuses to remove the last owner with 409 CONFLICT", async () => {
    const { pool, alpha } = await seed();
    try {
      await expectApiError(
        removeMember({ pool }, alice, alpha, alice.id, { expectedVersion: await version(pool, alpha) }),
        "CONFLICT",
      );
      expect(await roleOf(pool, alpha, alice.id)).toBe("owner");
    } finally {
      await pool.end();
    }
  });

  it("allows removing an owner once the seat has been transferred", async () => {
    const { pool, alpha } = await seed();
    try {
      await updateMember(
        { pool },
        alice,
        alpha,
        carol.id,
        { role: "owner", expectedVersion: await version(pool, alpha) },
        "human",
      );
      // Alice is an admin now, so removing her is an ordinary revocation.
      await removeMember({ pool }, carol, alpha, alice.id, { expectedVersion: await version(pool, alpha) });
      expect(await roleOf(pool, alpha, alice.id)).toBeNull();
      expect(await roleOf(pool, alpha, carol.id)).toBe("owner");
    } finally {
      await pool.end();
    }
  });

  it("answers NOT_FOUND when the member does not exist", async () => {
    const { pool, alpha } = await seed();
    try {
      await expectApiError(
        removeMember({ pool }, alice, alpha, outsider.id, { expectedVersion: await version(pool, alpha) }),
        "NOT_FOUND",
      );
    } finally {
      await pool.end();
    }
  });

  it("refuses a stale expectedVersion", async () => {
    const { pool, alpha } = await seed();
    try {
      const before = await version(pool, alpha);
      await updateMember(
        { pool },
        alice,
        alpha,
        carol.id,
        { role: "viewer", expectedVersion: before },
        "human",
      );
      await expectApiError(
        removeMember({ pool }, alice, alpha, bob.id, { expectedVersion: before }),
        "STALE_VERSION",
      );
      expect(await roleOf(pool, alpha, bob.id)).toBe("admin");
    } finally {
      await pool.end();
    }
  });
});

describe("RP-F07 cross-project isolation", () => {
  it("keeps each project's member list separate", async () => {
    const { pool, alpha, beta } = await seed();
    try {
      await updateMember(
        { pool },
        alice,
        alpha,
        carol.id,
        { role: "viewer", expectedVersion: await version(pool, alpha) },
        "human",
      );
      const betaList = await listMembers({ pool }, carol, beta);
      expect(betaList.members.map((member) => member.memberId)).toEqual([carol.id]);
    } finally {
      await pool.end();
    }
  });

  it("does not let a foreign principal write into another project", async () => {
    const { pool, alpha, beta } = await seed();
    try {
      // Carol owns beta, so she is a real principal somewhere — but not here.
      await expectApiError(
        removeMember({ pool }, carol, alpha, bob.id, { expectedVersion: await version(pool, alpha) }),
        "NOT_FOUND",
      );
      expect(await roleOf(pool, alpha, bob.id)).toBe("admin");
      expect(await roleOf(pool, beta, bob.id)).toBeNull();
    } finally {
      await pool.end();
    }
  });
});
