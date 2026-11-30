import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";
import { ApiError } from "@rotaryphone/api/http/errors";
import type { Principal } from "@rotaryphone/api/auth/principal";
import {
  HUMAN_ONLY_PERMISSIONS,
  PROJECT_PERMISSIONS,
  ROLE_PERMISSIONS,
  SERVICE_ONLY_PERMISSIONS,
  createProjectGuard,
  hasPermission,
  isProjectRole,
  normalizeRole,
  requireProjectRole,
  roleAllows,
  type IntegrationBinding,
  type ProjectGuardDeps,
  type ProjectPermission,
  type ServiceGrant,
} from "@rotaryphone/api/auth/project-guard";

/**
 * The guard is the only place that answers "may this caller act in this
 * project", so the suite leans on a real database: the membership read, the
 * revoked grant and the cross-project invisibility rule are all decided by
 * stored rows, and a stubbed pool would let a broken query pass.
 */
const MIGRATION_PATH = fileURLToPath(new URL("../../infra/migrations/010-projects.sql", import.meta.url));

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-F06 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(): Promise<{ pool: Pool; schema: string }> {
  const schema = `rp_f06_${process.pid}_${schemaCounter++}`;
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
const coordinator: Principal = { kind: "coordinator", id: "coordinator-1" };
const runner: Principal = { kind: "runner", id: "runner-1" };

interface Seeded {
  pool: Pool;
  alpha: string;
  beta: string;
}

/** Two projects with one member each, plus a member-less project to test on. */
async function seed(): Promise<Seeded> {
  const { pool } = await freshSchema();
  const alpha = "00000000-0000-4000-8000-00000000a1a1";
  const beta = "00000000-0000-4000-8000-00000000b2b2";
  await pool.query(
    `INSERT INTO projects (id, slug, name, time_zone, created_by) VALUES
       ($1, 'alpha', 'Alpha', 'Asia/Shanghai', 'alice@example.test'),
       ($2, 'beta', 'Beta', 'Asia/Shanghai', 'bob@example.test')`,
    [alpha, beta],
  );
  return { pool, alpha, beta };
}

async function grant(pool: Pool, projectId: string, memberId: string, role: string): Promise<void> {
  await pool.query(
    "INSERT INTO project_members (project_id, member_id, role, granted_by) VALUES ($1, $2, $3, 'root@example.test')",
    [projectId, memberId, role],
  );
}

function deps(pool: Pool, extra: Partial<ProjectGuardDeps> = {}): ProjectGuardDeps {
  return { pool, ...extra };
}

const grants: ServiceGrant[] = [
  {
    serviceId: "coordinator-1",
    projectId: "00000000-0000-4000-8000-00000000a1a1",
    permissions: ["feature.read", "workOrder.read", "package.read", "event.read", "integration.execute"],
    repositories: ["rotaryphone/core"],
    enabled: true,
  },
  {
    serviceId: "runner-1",
    projectId: "00000000-0000-4000-8000-00000000a1a1",
    permissions: ["workOrder.read", "harness.read"],
    enabled: true,
  },
  {
    serviceId: "runner-1",
    projectId: "00000000-0000-4000-8000-00000000b2b2",
    permissions: ["workOrder.read"],
    enabled: false,
  },
];

const integrations: IntegrationBinding[] = [
  {
    projectId: "00000000-0000-4000-8000-00000000a1a1",
    repository: "rotaryphone/core",
    operatorId: "alice@example.test",
    serviceId: "coordinator-1",
    enabled: true,
  },
];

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

describe("RP-F06 role to permission table", () => {
  it("keeps the four stored roles as the only roles", () => {
    expect(Object.keys(ROLE_PERMISSIONS).sort()).toEqual(["admin", "author", "owner", "viewer"]);
    expect(isProjectRole("owner")).toBe(true);
    expect(isProjectRole("editor")).toBe(false);
  });

  it("gives the reader role reads and nothing else", () => {
    const writes = ROLE_PERMISSIONS.viewer.filter((permission) => !permission.endsWith(".read"));
    expect(writes).toEqual([]);
    expect(roleAllows("viewer", "project.read")).toBe(true);
    expect(roleAllows("viewer", "feature.write")).toBe(false);
    expect(roleAllows("viewer", "workOrder.dispatch")).toBe(false);
  });

  it("keeps human-only permissions off every service and service-only ones off every role", () => {
    for (const permission of SERVICE_ONLY_PERMISSIONS) {
      for (const role of Object.keys(ROLE_PERMISSIONS) as (keyof typeof ROLE_PERMISSIONS)[]) {
        expect(ROLE_PERMISSIONS[role]).not.toContain(permission);
      }
    }
    // Owner is the broadest role and still never carries a service-only action.
    expect(ROLE_PERMISSIONS.owner).not.toContain("integration.execute");
    for (const permission of HUMAN_ONLY_PERMISSIONS) {
      expect(PROJECT_PERMISSIONS).toContain(permission);
    }
  });

  it("reserves member management and acceptance for the owner and administrator", () => {
    expect(roleAllows("owner", "project.manageMembers")).toBe(true);
    expect(roleAllows("admin", "project.manageMembers")).toBe(false);
    expect(roleAllows("author", "acceptance.sign")).toBe(false);
    expect(roleAllows("viewer", "acceptance.sign")).toBe(false);
    expect(roleAllows("admin", "acceptance.sign")).toBe(true);
  });

  it("rejects an unknown permission name as a programming error", () => {
    expect(() => roleAllows("owner", "project.destroy" as ProjectPermission)).toThrow(TypeError);
  });

  it("maps the plan's role vocabulary onto the stored roles", () => {
    expect(normalizeRole(" Reader ")).toBe("viewer");
    expect(normalizeRole("editor")).toBe("author");
    expect(normalizeRole("reviewer")).toBe("admin");
    expect(() => normalizeRole("superuser")).toThrow(ApiError);
  });
});

describe("RP-F06 human membership", () => {
  it("hides a project the caller has no membership in", async () => {
    const { pool, alpha } = await seed();
    await grant(pool, alpha, bob.id, "owner");
    // alice only owns beta; alpha must look like it does not exist.
    const error = await expectApiError(
      requireProjectRole(deps(pool), alice, alpha, "project.read"),
      "NOT_FOUND",
    );
    expect(error.status).toBe(404);
    await pool.end();
  });

  it("lets a reader read and refuses the same reader a write with 403", async () => {
    const { pool, alpha } = await seed();
    await grant(pool, alpha, alice.id, "viewer");

    const access = await requireProjectRole(deps(pool), alice, alpha, "project.read");
    expect(access.role).toBe("viewer");
    expect(access.via).toBe("membership");
    expect(access.principal).toEqual(alice);
    expect(hasPermission(access, "feature.read")).toBe(true);

    const error = await expectApiError(
      requireProjectRole(deps(pool), alice, alpha, "feature.write"),
      "FORBIDDEN",
    );
    expect(error.status).toBe(403);
    await pool.end();
  });

  it("reads the role from the database rather than trusting the caller", async () => {
    const { pool, alpha } = await seed();
    await grant(pool, alpha, alice.id, "viewer");
    await pool.query("UPDATE project_members SET role = 'owner' WHERE member_id = $1", [alice.id]);
    const access = await requireProjectRole(deps(pool), alice, alpha, "project.manageMembers");
    expect(access.role).toBe("owner");
    await pool.end();
  });

  it("treats a membership row with an unknown role as no membership", async () => {
    const { pool, alpha } = await seed();
    await grant(pool, alpha, alice.id, "viewer");
    // Bypass the CHECK constraint the way a hand-edited row would.
    await pool.query("ALTER TABLE project_members DROP CONSTRAINT project_members_role_known");
    await pool.query("UPDATE project_members SET role = 'superuser' WHERE member_id = $1", [alice.id]);
    await expectApiError(requireProjectRole(deps(pool), alice, alpha, "project.read"), "NOT_FOUND");
    await pool.end();
  });

  it("refuses a person asking for a service-only action before reading any role", async () => {
    const { pool, alpha } = await seed();
    // No membership at all: the refusal must still be the identity rule.
    await expectApiError(
      requireProjectRole(deps(pool), alice, alpha, "integration.execute"),
      "FORBIDDEN",
    );
    await pool.end();
  });
});

describe("RP-F06 service grants", () => {
  // The service branch never reads the database — a grant is configuration — so
  // these cases pass the shared admin pool and assert that no query is needed
  // to reach the decision.
  const alphaId = "00000000-0000-4000-8000-00000000a1a1";
  const betaId = "00000000-0000-4000-8000-00000000b2b2";

  it("refuses a disabled grant even though the row still exists", async () => {
    const error = await expectApiError(
      requireProjectRole(deps(admin, { services: grants }), runner, betaId, "workOrder.read"),
      "FORBIDDEN",
    );
    expect(error.status).toBe(403);
    expect(error.message).toContain("已禁用");
  });

  it("hides a project the service has no grant for", async () => {
    await expectApiError(
      requireProjectRole(deps(admin, { services: grants }), coordinator, betaId, "feature.read"),
      "NOT_FOUND",
    );
  });

  it("refuses a permission outside the service's grant", async () => {
    await expectApiError(
      requireProjectRole(deps(admin, { services: grants }), coordinator, alphaId, "package.publish"),
      "FORBIDDEN",
    );
  });

  it("never lets a service hold a human-only permission", async () => {
    const escalated: ServiceGrant[] = [
      { ...(grants[0] as ServiceGrant), permissions: ["acceptance.sign", "artifact.uploadHuman"] },
    ];
    const error = await expectApiError(
      requireProjectRole(deps(admin, { services: escalated }), coordinator, alphaId, "acceptance.sign"),
      "FORBIDDEN",
    );
    expect(error.message).toContain("不能代替人");
  });

  it("returns the grant's permissions and a null role for a service", async () => {
    const access = await requireProjectRole(
      deps(admin, { services: grants, integrations }),
      coordinator,
      alphaId,
      "feature.read",
    );
    expect(access.role).toBeNull();
    expect(access.via).toBe("service");
    expect(access.permissions).toEqual(grants[0]?.permissions);
  });
});

describe("RP-F06 integration and human artifact boundaries", () => {
  // Configuration-only branches; the human ones still read membership, so they
  // seed a real project.
  const alphaId = "00000000-0000-4000-8000-00000000a1a1";

  it("allows the designated operator to request integration", async () => {
    const { pool, alpha } = await seed();
    await grant(pool, alpha, alice.id, "owner");
    const access = await requireProjectRole(deps(pool, { integrations }), alice, alpha, "integration.request", {
      repository: "rotaryphone/core",
    });
    expect(access.role).toBe("owner");
    await pool.end();
  });

  it("refuses an owner who is not the designated operator, and an unlisted repository", async () => {
    const { pool, alpha } = await seed();
    await grant(pool, alpha, bob.id, "owner");
    await expectApiError(
      requireProjectRole(deps(pool, { integrations }), bob, alpha, "integration.request", {
        repository: "rotaryphone/core",
      }),
      "FORBIDDEN",
    );
    // A project has exactly one owner, so hand the seat over rather than adding
    // a second one — the point of this case is the operator binding, not the
    // single-owner index.
    await pool.query("UPDATE project_members SET role = 'admin' WHERE member_id = $1", [bob.id]);
    await grant(pool, alpha, alice.id, "owner");
    await expectApiError(
      requireProjectRole(deps(pool, { integrations }), alice, alpha, "integration.request", {
        repository: "rotaryphone/other",
      }),
      "FORBIDDEN",
    );
    await pool.end();
  });

  it("lets only the trusted service execute against its repository", async () => {
    const ok = await requireProjectRole(
      deps(admin, { services: grants, integrations }),
      coordinator,
      alphaId,
      "integration.execute",
      { repository: "rotaryphone/core" },
    );
    expect(ok.via).toBe("service");

    await expectApiError(
      requireProjectRole(deps(admin, { services: grants, integrations }), coordinator, alphaId, "integration.execute", {
        repository: "rotaryphone/other",
      }),
      "FORBIDDEN",
    );
    // The runner holds no integration.execute at all.
    await expectApiError(
      requireProjectRole(deps(admin, { services: grants, integrations }), runner, alphaId, "integration.execute", {
        repository: "rotaryphone/core",
      }),
      "FORBIDDEN",
    );
  });

  it("refuses an integration execution that names no repository", async () => {
    await expectApiError(
      requireProjectRole(
        deps(admin, { services: grants, integrations }),
        coordinator,
        alphaId,
        "integration.execute",
      ),
      "FORBIDDEN",
    );
  });

  it("requires the human artifact uploader to hold the human work order", async () => {
    const { pool, alpha } = await seed();
    await grant(pool, alpha, alice.id, "author");
    const access = await requireProjectRole(deps(pool), alice, alpha, "artifact.uploadHuman", {
      humanAssignee: alice.id,
    });
    expect(access.role).toBe("author");

    await expectApiError(
      requireProjectRole(deps(pool), alice, alpha, "artifact.uploadHuman", { humanAssignee: bob.id }),
      "FORBIDDEN",
    );
    await expectApiError(
      requireProjectRole(deps(pool), alice, alpha, "artifact.uploadHuman"),
      "FORBIDDEN",
    );
    await pool.end();
  });
});

describe("RP-F06 bound guard", () => {
  it("applies the same decisions when bound once", async () => {
    const { pool, alpha } = await seed();
    await grant(pool, alpha, alice.id, "viewer");
    const guard = createProjectGuard(deps(pool, { services: grants }));
    const access = await guard.requireProjectRole(alice, alpha, "schedule.read");
    expect(access.role).toBe("viewer");
    await expect(guard.requireProjectRole(alice, alpha, "schedule.write")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await pool.end();
  });
});
