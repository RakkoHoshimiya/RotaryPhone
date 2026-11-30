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
import { readEvents } from "@rotaryphone/api/events/project-log";
import {
  REPOSITORY_SCHEMES,
  assertAllowedRefs,
  assertCredentialRef,
  assertRef,
  assertRepositoryName,
  findRepositoryByName,
  listRepositories,
  parseSourceRef,
  readExecutableRepository,
  registerRepository,
} from "@rotaryphone/api/repos/registry";

/**
 * The registry decides which code a project may execute, and its most important
 * property is negative: nothing the caller sends may become a shell argument, a
 * traversal, or a secret in a readable column. Those are properties of the
 * stored row, so the suite runs against a real database.
 */
const MIGRATION_DIR = new URL("../../infra/migrations/", import.meta.url);

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-F11 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(): Promise<Pool> {
  const schema = `rp_f11_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max: 4 });
  const files: MigrationFile[] = [];
  for (const id of ["010-projects", "011-command-receipts", "012-project-events", "013-repositories"]) {
    const sql = await readFile(new URL(`${id}.sql`, MIGRATION_DIR), "utf8");
    files.push({ id, sql });
  }
  await migrate(pool, files);
  return pool;
}

const alice: Principal = { kind: "human", id: "alice@example.test" };
const bob: Principal = { kind: "human", id: "bob@example.test" };
const coordinator: Principal = { kind: "coordinator", id: "coordinator-1" };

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

const valid = {
  name: "app",
  sourceRef: "https://git.example.test/team/app.git",
  allowedRefs: ["main", "release/1.0"],
  credentialRef: "runner-git-read",
} as const;

describe("RP-F11 repository names", () => {
  it("accepts a lowercase slug-like name", () => {
    expect(assertRepositoryName("  app.git ")).toBe("app.git");
    expect(assertRepositoryName("team-app_2")).toBe("team-app_2");
  });

  it("rejects a name that could escape or look like a path", () => {
    for (const name of ["", "  ", "../etc", "/abs", "app/name", "App", "-app", "a".repeat(70)]) {
      expect(() => assertRepositoryName(name)).toThrowError(ApiError);
    }
  });
});

describe("RP-F11 source references", () => {
  it("accepts the three approved schemes", () => {
    expect(parseSourceRef("https://git.example.test/team/app.git").scheme).toBe("https");
    expect(parseSourceRef("ssh://git@git.example.test/team/app.git").scheme).toBe("ssh");
    expect(parseSourceRef("git://git.example.test/team/app.git").scheme).toBe("git");
    expect(REPOSITORY_SCHEMES).toEqual(["https", "ssh", "git"]);
  });
  it("rejects an unapproved scheme", () => {
    for (const ref of [
      "file:///etc/passwd",
      "http://git.example.test/team/app.git",
      "ftp://git.example.test/x",
      "javascript:alert(1)",
      "git.example.test/team/app.git",
    ]) {
      expect(() => parseSourceRef(ref)).toThrowError(ApiError);
    }
  });

  it("rejects an inline credential, which is how a reference becomes a secret", () => {
    expect(() => parseSourceRef("https://user:pw@git.example.test/team/app.git")).toThrowError(
      /不能内嵌密码/u,
    );
    expect(() => parseSourceRef("ssh://user:pw@git.example.test/team/app.git")).toThrowError(
      /不能内嵌密码/u,
    );
    // A port is not a credential, even though it also contains a colon.
    expect(parseSourceRef("ssh://git@git.example.test:22/team/app.git").normalized).toBe(
      "ssh://git@git.example.test:22/team/app.git",
    );
  });

  it("keeps the bare ssh user name, which is spelling not secrecy", () => {
    // `ssh://git@host/path` is the canonical form every Git host documents; the
    // user name is not a secret and removing it would make the URL unusable.
    // Only a userinfo segment with a colon is a credential.
    expect(parseSourceRef("ssh://git@git.example.test/team/app.git").normalized).toBe(
      "ssh://git@git.example.test/team/app.git",
    );
    expect(parseSourceRef("git://git.example.test/team/app.git").normalized).toBe(
      "git://git.example.test/team/app.git",
    );
  });

  it("rejects a query string, fragment, control character and missing path", () => {
    expect(() => parseSourceRef("https://git.example.test/team/app.git?token=x")).toThrowError(ApiError);
    expect(() => parseSourceRef("https://git.example.test/team/app.git#main")).toThrowError(ApiError);
    expect(() => parseSourceRef("https://git.example.test/team\u0000app")).toThrowError(ApiError);
    expect(() => parseSourceRef("https://git.example.test")).toThrowError(/缺少仓库路径/u);
  });
});

describe("RP-F11 allowed refs", () => {
  it("accepts ordinary branch and tag names", () => {
    expect(assertRef("main")).toBe("main");
    expect(assertRef("release/1.0")).toBe("release/1.0");
    expect(assertRef("v1.2.3")).toBe("v1.2.3");
    expect(assertRef("feature/team-x_2")).toBe("feature/team-x_2");
  });

  it("rejects a ref that Git would read as an option", () => {
    expect(() => assertRef("--upload-pack=evil")).toThrowError(/不能以连字符开头/u);
    expect(() => assertRef("-x")).toThrowError(/不能以连字符开头/u);
  });

  it("rejects traversal, range and glob syntax", () => {
    for (const ref of ["main..evil", "HEAD@{1}", "v1^2", "main~1", "rel*", "rel?", "a:b", "a b", "a\\b", "a[b]"]) {
      expect(() => assertRef(ref)).toThrowError(ApiError);
    }
  });

  it("rejects the symbolic HEAD as a policy ref", () => {
    expect(() => assertRef("HEAD")).toThrowError(/不能用 HEAD/u);
  });

  it("rejects an empty list, duplicates and oversized lists", () => {
    expect(() => assertAllowedRefs([])).toThrowError(/至少需要允许一个 ref/u);
    expect(() => assertAllowedRefs(["main", "main"])).toThrowError(/重复项/u);
    expect(() => assertAllowedRefs(Array.from({ length: 21 }, (_, index) => `b${index}`))).toThrowError(
      /最多 20 项/u,
    );
    expect(() => assertAllowedRefs("main")).toThrowError(/必须是数组/u);
    expect(assertAllowedRefs(["main", "dev"])).toEqual(["main", "dev"]);
  });
});

describe("RP-F11 credential references", () => {
  it("accepts a store entry name and treats empty as absent", () => {
    expect(assertCredentialRef("runner-git-read")).toBe("runner-git-read");
    expect(assertCredentialRef(undefined)).toBeNull();
    expect(assertCredentialRef("")).toBeNull();
    expect(assertCredentialRef("   ")).toBeNull();
  });

  it("refuses anything that looks like material instead of a name", () => {
    const pem = "-----BEGIN PRIVATE KEY-----";
    for (const value of [
      pem,
      "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "user:password",
      "a".repeat(70),
      "key with spaces",
      "tok/en",
    ]) {
      expect(() => assertCredentialRef(value)).toThrowError(ApiError);
    }
  });
});

describe("RP-F11 registering a repository", () => {
  it("stores the row and returns a summary without the credential reference", async () => {
    const pool = await freshSchema();
    try {
      const project = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      const summary = await registerRepository({ pool }, alice, project.id, valid);
      expect(summary).toMatchObject({
        projectId: project.id,
        name: "app",
        sourceRef: valid.sourceRef,
        allowedRefs: ["main", "release/1.0"],
        sourceScheme: "https",
        hasCredential: true,
        version: 1,
      });
      expect(Object.keys(summary)).not.toContain("credentialRef");
      // The stored row, read directly, proves the reference was recorded and that
      // nothing else was.
      const { rows } = await pool.query<{ credential_ref: string | null }>(
        "SELECT credential_ref FROM repositories WHERE id = $1",
        [summary.id],
      );
      expect(rows[0]?.credential_ref).toBe("runner-git-read");
    } finally {
      await pool.end();
    }
  });

  it("registers without a credential and reports hasCredential false", async () => {
    const pool = await freshSchema();
    try {
      const project = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      const summary = await registerRepository({ pool }, alice, project.id, {
        ...valid,
        credentialRef: null,
      });
      expect(summary.hasCredential).toBe(false);
    } finally {
      await pool.end();
    }
  });

  it("refuses a duplicate name inside one project with CONFLICT", async () => {
    const pool = await freshSchema();
    try {
      const project = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      await registerRepository({ pool }, alice, project.id, valid);
      await expectApiError(registerRepository({ pool }, alice, project.id, valid), "CONFLICT");
    } finally {
      await pool.end();
    }
  });

  it("refuses the same source twice inside one project", async () => {
    const pool = await freshSchema();
    try {
      const project = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      await registerRepository({ pool }, alice, project.id, valid);
      await expectApiError(
        registerRepository({ pool }, alice, project.id, { ...valid, name: "mirror" }),
        "CONFLICT",
      );
    } finally {
      await pool.end();
    }
  });

  it("allows the same name in two different projects", async () => {
    const pool = await freshSchema();
    try {
      const alpha = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      const beta = await createProject(bob, { slug: "beta", name: "Beta" }, { pool });
      const first = await registerRepository({ pool }, alice, alpha.id, valid);
      const second = await registerRepository({ pool }, bob, beta.id, valid);
      expect(first.id).not.toBe(second.id);
      expect(first.name).toBe(second.name);
    } finally {
      await pool.end();
    }
  });

  it("refuses an unapproved source before writing anything", async () => {
    const pool = await freshSchema();
    try {
      const project = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      await expectApiError(
        registerRepository({ pool }, alice, project.id, {
          ...valid,
          sourceRef: "file:///srv/git/app.git",
        }),
        "VALIDATION_FAILED",
      );
      const { rows } = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM repositories",
      );
      expect(rows[0]?.count).toBe("0");
    } finally {
      await pool.end();
    }
  });

  it("refuses an injected ref before writing anything", async () => {
    const pool = await freshSchema();
    try {
      const project = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      await expectApiError(
        registerRepository({ pool }, alice, project.id, {
          ...valid,
          allowedRefs: ["main", "--upload-pack=evil"],
        }),
        "VALIDATION_FAILED",
      );
      const { rows } = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM repositories",
      );
      expect(rows[0]?.count).toBe("0");
    } finally {
      await pool.end();
    }
  });

  it("refuses a non-owner, including an administrator", async () => {
    const pool = await freshSchema();
    try {
      const project = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      await updateMember(
        { pool },
        alice,
        project.id,
        bob.id,
        { role: "admin", expectedVersion: 1 },
        "human",
      );
      // Admins run instances; they do not decide which code the project trusts.
      await expectApiError(registerRepository({ pool }, bob, project.id, valid), "FORBIDDEN");
    } finally {
      await pool.end();
    }
  });

  it("refuses a service principal outright", async () => {
    const pool = await freshSchema();
    try {
      const project = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      await expectApiError(
        registerRepository({ pool }, coordinator, project.id, valid),
        "NOT_FOUND",
      );
    } finally {
      await pool.end();
    }
  });

  it("refuses a caller from another project", async () => {
    const pool = await freshSchema();
    try {
      const alpha = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      await createProject(bob, { slug: "beta", name: "Beta" }, { pool });
      await expectApiError(registerRepository({ pool }, bob, alpha.id, valid), "NOT_FOUND");
    } finally {
      await pool.end();
    }
  });

  it("appends a repository.registered event without the credential reference", async () => {
    const pool = await freshSchema();
    try {
      const project = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      const summary = await registerRepository({ pool }, alice, project.id, valid);
      const page = await readEvents(pool, project.id);
      const event = page.events.find((entry) => entry.type === "repository.registered");
      expect(event?.resourceId).toBe(summary.id);
      expect(event?.summary).toEqual({ repositoryId: summary.id, name: "app" });
      expect(JSON.stringify(event)).not.toContain("runner-git-read");
    } finally {
      await pool.end();
    }
  });

  it("does not contact the source, so a nonexistent remote registers fine", async () => {
    // Registration is a policy record. If this ever starts cloning, a plan-only
    // test would hang instead of failing loudly — hence the assertion on time.
    const pool = await freshSchema();
    try {
      const project = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      const started = Date.now();
      const summary = await registerRepository({ pool }, alice, project.id, {
        ...valid,
        sourceRef: "https://nonexistent.invalid/team/app.git",
      });
      expect(summary.id).toBeTruthy();
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      await pool.end();
    }
  });
});

describe("RP-F11 reading repositories", () => {
  it("lists repositories for any project member, without credential material", async () => {
    const pool = await freshSchema();
    try {
      const project = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      await registerRepository({ pool }, alice, project.id, valid);
      // Registering bumped the aggregate project version to 2, and membership
      // writes carry that version; using the stale 1 would fail with STALE_VERSION.
      await updateMember(
        { pool },
        alice,
        project.id,
        bob.id,
        { role: "viewer", expectedVersion: 2 },
        "human",
      );

      const list = await listRepositories({ pool }, bob, project.id);
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ name: "app", hasCredential: true });
      // The redaction has to survive JSON serialization, which is what a client
      // actually sees; checking the object alone would miss a getter.
      expect(JSON.stringify(list)).not.toContain("runner-git-read");
      expect(JSON.stringify(list)).not.toContain("credentialRef");
    } finally {
      await pool.end();
    }
  });

  it("sorts the list by name", async () => {
    const pool = await freshSchema();
    try {
      const project = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      await registerRepository({ pool }, alice, project.id, { ...valid, name: "zeta", sourceRef: "https://git.example.test/team/zeta.git" });
      await registerRepository({ pool }, alice, project.id, { ...valid, name: "alpha", sourceRef: "https://git.example.test/team/alpha.git" });
      const list = await listRepositories({ pool }, alice, project.id);
      expect(list.map((entry) => entry.name)).toEqual(["alpha", "zeta"]);
    } finally {
      await pool.end();
    }
  });

  it("refuses a non-member", async () => {
    const pool = await freshSchema();
    try {
      const project = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      await expectApiError(listRepositories({ pool }, bob, project.id), "NOT_FOUND");
    } finally {
      await pool.end();
    }
  });

  it("refuses to expose the credential reference to a human, even the owner", async () => {
    const pool = await freshSchema();
    try {
      const project = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      const summary = await registerRepository({ pool }, alice, project.id, valid);
      // Fetching is a service action; a person has no reason to learn the name of
      // the store entry, and the refusal is the identity axis, not the role axis.
      await expectApiError(
        readExecutableRepository({ pool }, alice, project.id, summary.id),
        "FORBIDDEN",
      );
    } finally {
      await pool.end();
    }
  });

  it("returns the full row to a service authorized for the project", async () => {
    const pool = await freshSchema();
    try {
      const project = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      const summary = await registerRepository({ pool }, alice, project.id, valid);
      const deps = {
        pool,
        services: [
          {
            serviceId: coordinator.id,
            projectId: project.id,
            permissions: ["integration.execute"] as const,
            repositories: ["app"],
            enabled: true,
          },
        ],
        integrations: [
          {
            projectId: project.id,
            repository: "app",
            operatorId: alice.id,
            serviceId: coordinator.id,
            enabled: true,
          },
        ],
      };
      const row = await readExecutableRepository(deps, coordinator, project.id, summary.id);
      expect(row.credentialRef).toBe("runner-git-read");
      expect(row.allowedRefs).toEqual(["main", "release/1.0"]);
    } finally {
      await pool.end();
    }
  });

  it("answers NOT_FOUND for a repository of another project", async () => {
    const pool = await freshSchema();
    try {
      const alpha = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      const summary = await registerRepository({ pool }, alice, alpha.id, valid);
      const beta = await createProject(bob, { slug: "beta", name: "Beta" }, { pool });
      await expectApiError(
        readExecutableRepository({ pool }, coordinator, beta.id, summary.id),
        "NOT_FOUND",
      );
    } finally {
      await pool.end();
    }
  });
});

describe("RP-F11 migration shape", () => {
  it("declares its dependencies in the header", async () => {
    const sql = await readFile(new URL("013-repositories.sql", MIGRATION_DIR), "utf8");
    expect(sql).toContain(
      "-- depends-on: 010-projects, 011-command-receipts, 012-project-events",
    );
  });

  it("enforces the ref and source policy in the database as well as in the API", async () => {
    const pool = await freshSchema();
    try {
      const project = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      const insert = (sourceRef: string, allowedRefs: string[]): Promise<unknown> =>
        pool.query(
          `INSERT INTO repositories (id, project_id, name, source_ref, allowed_refs, created_by)
           VALUES (gen_random_uuid(), $1, $4, $2, $3, 'x')`,
          [project.id, sourceRef, allowedRefs, `row-${Math.random().toString(36).slice(2, 8)}`],
        );

      await expect(insert("file:///etc/passwd", ["main"])).rejects.toThrow(/repositories_source_ref_shape/u);
      await expect(insert("https://user:pw@git.example.test/a.git", ["main"])).rejects.toThrow(
        /repositories_source_ref_shape/u,
      );
      await expect(insert("https://git.example.test/a.git", ["--evil"])).rejects.toThrow(
        /repositories_allowed_refs_shape/u,
      );
      await expect(insert("https://git.example.test/a.git", ["main..dev"])).rejects.toThrow(
        /repositories_allowed_refs_shape/u,
      );
      // A legitimate row still goes in, so the constraints are not simply broken.
      await expect(insert("https://git.example.test/ok.git", ["main"])).resolves.toBeTruthy();
    } finally {
      await pool.end();
    }
  });

  it("unique-keys the name and the source per project", async () => {
    const pool = await freshSchema();
    try {
      const project = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      await registerRepository({ pool }, alice, project.id, valid);
      const { rows } = await pool.query<{ indexdef: string }>(
        "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'repositories'",
      );
      const definitions = rows.map((row) => row.indexdef).join("\n");
      expect(definitions).toMatch(/UNIQUE.*\(project_id, name\)/u);
      expect(definitions).toMatch(/UNIQUE.*\(project_id, source_ref\)/u);
    } finally {
      await pool.end();
    }
  });
});

describe("RP-F11 name lookup", () => {
  it("resolves a registered name inside a project and nothing else", async () => {
    const pool = await freshSchema();
    try {
      const project = await createProject(alice, { slug: "alpha", name: "Alpha" }, { pool });
      const summary = await registerRepository({ pool }, alice, project.id, valid);
      expect(await findRepositoryByName(pool, project.id, "app")).toEqual({
        id: summary.id,
        name: "app",
      });
      expect(await findRepositoryByName(pool, project.id, "missing")).toBeNull();
    } finally {
      await pool.end();
    }
  });
});
