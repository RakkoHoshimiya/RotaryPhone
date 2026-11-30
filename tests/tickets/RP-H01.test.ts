import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import type { Pool } from "pg";
import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";
import { ApiError } from "@rotaryphone/api/http/errors";
import type { Principal } from "@rotaryphone/api/auth/principal";
import { createProject } from "@rotaryphone/api/projects/create";
import { updateMember } from "@rotaryphone/api/projects/membership";
import {
  HEALTH_REASON_CODES,
  assertCapabilities,
  assertInstanceConfig,
  assertInstanceName,
  getInstance,
  listInstances,
  listProbeIntents,
  readFrozenConfig,
  recordHealth,
  registerInstance,
  requestProbe,
  selectInstance,
  updateInstance,
} from "@rotaryphone/api/harness/instances";

/**
 * The instance catalog answers three questions that must stay separated:
 *
 * - *What may run here?* — a frozen configuration version, readable forever.
 * - *What is running here right now?* — health, and only a probe may say it.
 * - *Who may change either?* — a platform administrator, never a project role.
 *
 * The suite runs against a real database because the guarantees that matter are
 * database guarantees: the name is unique, a version is append-only, and a
 * "config" column physically cannot hold a credential. Mocking those away would
 * leave the interesting half of the ticket untested.
 */
const MIGRATION_DIR = new URL("../../infra/migrations/", import.meta.url);

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-H01 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

const MIGRATIONS = [
  "010-projects",
  "011-command-receipts",
  "012-project-events",
  "060-harness-instances",
] as const;

async function freshSchema(): Promise<Pool> {
  const schema = `rp_h01_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max: 4 });
  const files: MigrationFile[] = [];
  for (const id of MIGRATIONS) {
    const sql = await readFile(new URL(`${id}.sql`, MIGRATION_DIR), "utf8");
    files.push({ id, sql });
  }
  await migrate(pool, files);
  return pool;
}

const platformAdmin: Principal = { kind: "human", id: "ops@example.test" };
const owner: Principal = { kind: "human", id: "owner@example.test" };
const stranger: Principal = { kind: "human", id: "stranger@example.test" };
const runner: Principal = { kind: "runner", id: "runner-1" };

const ADMINS = [platformAdmin.id];

function deps(pool: Pool, overrides: Partial<{ admins: string[] }> = {}) {
  return { pool, admins: overrides.admins ?? ADMINS };
}

const VALID_CONFIG = {
  executable: "/opt/codex/bin/codex",
  args: ["app-server", "--no-telemetry"],
  imageDigest: `sha256:${"a".repeat(64)}`,
  envRefs: ["CODEX_HOME", "PATH"],
  credentialRef: "codex-primary",
  concurrency: 2,
  model: "gpt-6.2-sol",
  reasoningEffort: "high",
};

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

/** A project with `owner` as its owner; the catalog reader check needs membership. */
async function seedProject(pool: Pool, slug: string): Promise<string> {
  const created = await createProject(owner, { slug, name: `Project ${slug}` }, { pool });
  return created.id;
}

describe("RP-H01 migration shape", () => {
  it("creates the catalog, version, health and probe tables", async () => {
    const pool = await freshSchema();
    try {
      const { rows } = await pool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = current_schema() AND table_name LIKE 'harness%'
          ORDER BY table_name`,
      );
      expect(rows.map((row) => row.table_name)).toEqual([
        "harness_instance_health",
        "harness_instance_versions",
        "harness_instances",
        "harness_probe_requests",
      ]);
    } finally {
      await pool.end();
    }
  });

  it("makes the instance name unique and refuses an unknown kind", async () => {
    const pool = await freshSchema();
    try {
      await pool.query(
        `INSERT INTO harness_instances (id, name, kind, created_by)
         VALUES (gen_random_uuid(), 'primary', 'codex', 'ops@example.test')`,
      );
      await expect(
        pool.query(
          `INSERT INTO harness_instances (id, name, kind, created_by)
           VALUES (gen_random_uuid(), 'primary', 'codex', 'ops@example.test')`,
        ),
      ).rejects.toMatchObject({ code: "23505", constraint: "harness_instances_name_key" });

      await expect(
        pool.query(
          `INSERT INTO harness_instances (id, name, kind, created_by)
           VALUES (gen_random_uuid(), 'other', 'gpt', 'ops@example.test')`,
        ),
      ).rejects.toMatchObject({ code: "23514", constraint: "harness_instances_kind_known" });
    } finally {
      await pool.end();
    }
  });

  it("refuses a frozen config whose text looks like a credential", async () => {
    const pool = await freshSchema();
    try {
      await pool.query(
        `INSERT INTO harness_instances (id, name, kind, created_by)
         VALUES (gen_random_uuid(), 'primary', 'codex', 'ops@example.test')`,
      );
      const { rows } = await pool.query<{ id: string }>("SELECT id FROM harness_instances");
      const id = rows[0]?.id;

      // The CHECK is a backstop for hand-written SQL, not the primary guard; it
      // only needs to catch the shape a copy-paste produces.
      await expect(
        pool.query(
          `INSERT INTO harness_instance_versions (instance_id, version, config, capabilities, frozen_by)
           VALUES ($1, 1, '{"api_key": "sk-live-123"}'::jsonb, '{}'::jsonb, 'ops@example.test')`,
          [id],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    } finally {
      await pool.end();
    }
  });

  it("requires a reason code whenever health is not ready", async () => {
    const pool = await freshSchema();
    try {
      await pool.query(
        `INSERT INTO harness_instances (id, name, kind, created_by)
         VALUES (gen_random_uuid(), 'primary', 'codex', 'ops@example.test')`,
      );
      const { rows } = await pool.query<{ id: string }>("SELECT id FROM harness_instances");
      const id = rows[0]?.id;

      await expect(
        pool.query(
          `INSERT INTO harness_instance_health (instance_id, status) VALUES ($1, 'unavailable')`,
          [id],
        ),
      ).rejects.toMatchObject({ code: "23514" });

      await pool.query(
        `INSERT INTO harness_instance_health (instance_id, status, reason_code)
         VALUES ($1, 'unavailable', 'AUTH_MISSING')`,
        [id],
      );
    } finally {
      await pool.end();
    }
  });
});

describe("RP-H01 input validation", () => {
  it("refuses an upper-case instance name instead of silently rewriting it", () => {
    expect(() => assertInstanceName("Primary")).toThrow(/小写/);
    expect(assertInstanceName("codex-primary")).toBe("codex-primary");
  });

  it("refuses a command line smuggled into executable", () => {
    expect(() =>
      assertInstanceConfig({ ...VALID_CONFIG, executable: "codex app-server" }),
    ).toThrow(/args/);
    // An absolute path may legitimately contain a space; only a bare command
    // with arguments is ambiguous.
    expect(
      assertInstanceConfig({ ...VALID_CONFIG, executable: "/opt/my tools/codex" }).executable,
    ).toBe("/opt/my tools/codex");
  });

  it("refuses a mutable image tag and accepts a digest", () => {
    expect(() => assertInstanceConfig({ ...VALID_CONFIG, imageDigest: "postgres:18" })).toThrow(
      /sha256/,
    );
    expect(assertInstanceConfig(VALID_CONFIG).imageDigest).toBe(`sha256:${"a".repeat(64)}`);
    expect(assertInstanceConfig({ ...VALID_CONFIG, imageDigest: null }).imageDigest).toBeNull();
  });

  it("refuses environment *values* where names belong", () => {
    expect(() =>
      assertInstanceConfig({ ...VALID_CONFIG, envRefs: ["DEEPSEEK_API_KEY=sk-live"] }),
    ).toThrow(/环境变量名/);
    expect(() => assertInstanceConfig({ ...VALID_CONFIG, envRefs: ["A", "A"] })).toThrow(/重复/);
  });

  it("refuses a token in credentialRef and accepts a store entry name", () => {
    expect(() =>
      assertInstanceConfig({ ...VALID_CONFIG, credentialRef: "sk-live-abcdef" }),
    ).toThrow(/条目名/);
    expect(() =>
      assertInstanceConfig({ ...VALID_CONFIG, credentialRef: "user:password" }),
    ).toThrow();
    expect(assertInstanceConfig({ ...VALID_CONFIG, credentialRef: "codex-primary" }).credentialRef).toBe(
      "codex-primary",
    );
    expect(assertInstanceConfig({ ...VALID_CONFIG, credentialRef: null }).credentialRef).toBeNull();
  });

  it("refuses a credential pasted into args but allows an ordinary flag", () => {
    expect(() =>
      assertInstanceConfig({ ...VALID_CONFIG, args: ["--api-key=sk-live"] }),
    ).toThrow(/凭据/);
    expect(() =>
      assertInstanceConfig({ ...VALID_CONFIG, args: ["--token", "ghp_abcdefghijklmnop"] }),
    ).toThrow(/凭据/);
    // A numeric flag is not a secret; refusing it would push operators into a
    // single unsplit settings blob.
    expect(
      assertInstanceConfig({ ...VALID_CONFIG, args: ["--max-turns=8"] }).args,
    ).toEqual(["--max-turns=8"]);
  });

  it("bounds the shared concurrency budget", () => {
    expect(() => assertInstanceConfig({ ...VALID_CONFIG, concurrency: 0 })).toThrow(/concurrency/);
    expect(() => assertInstanceConfig({ ...VALID_CONFIG, concurrency: 2.5 })).toThrow(/concurrency/);
    expect(() => assertInstanceConfig({ ...VALID_CONFIG, concurrency: 65 })).toThrow(/concurrency/);
    expect(assertInstanceConfig({ ...VALID_CONFIG, concurrency: 1 }).concurrency).toBe(1);
  });

  it("defaults every capability to false and refuses an unknown flag", () => {
    expect(assertCapabilities(undefined)).toMatchObject({ "session.resume": false });
    expect(() => assertCapabilities({ "session.telepathy": true })).toThrow(/未知的能力标记/);
    expect(assertCapabilities({ "run.cancel": true })).toMatchObject({
      "run.cancel": true,
      "activity.stream": false,
    });
  });
});

describe("RP-H01 authorization", () => {
  it("refuses a project owner who is not a platform administrator", async () => {
    const pool = await freshSchema();
    try {
      await seedProject(pool, "alpha");
      // Owning a project entitles you to *choose* an instance, not to point the
      // whole deployment at an executable.
      await expectApiError(
        registerInstance(deps(pool), owner, { name: "primary", kind: "codex", config: VALID_CONFIG }),
        "FORBIDDEN",
      );
    } finally {
      await pool.end();
    }
  });

  it("refuses a service identity even when its id is listed as an admin", async () => {
    const pool = await freshSchema();
    try {
      // A runner that can register a runner is an escalation, so the admin list
      // is restricted to people regardless of what the deployment configured.
      await expectApiError(
        registerInstance(deps(pool, { admins: [runner.id] }), runner, {
          name: "primary",
          kind: "codex",
          config: VALID_CONFIG,
        }),
        "FORBIDDEN",
      );
    } finally {
      await pool.end();
    }
  });

  it("says plainly when no administrator is configured", async () => {
    const pool = await freshSchema();
    try {
      const error = await expectApiError(
        registerInstance(deps(pool, { admins: [] }), platformAdmin, {
          name: "primary",
          kind: "codex",
          config: VALID_CONFIG,
        }),
        "FORBIDDEN",
      );
      // An empty list disables instance management; that has to be visible as a
      // deployment fact rather than look like a bug on the caller's side.
      expect(error.message).toMatch(/platformAdmins/);
    } finally {
      await pool.end();
    }
  });

  it("lets a project owner read the catalog but not a stranger", async () => {
    const pool = await freshSchema();
    try {
      await seedProject(pool, "alpha");
      await registerInstance(deps(pool), platformAdmin, {
        name: "primary",
        kind: "codex",
        config: VALID_CONFIG,
      });
      const forOwner = await listInstances(deps(pool), owner);
      expect(forOwner).toHaveLength(1);
      await expectApiError(listInstances(deps(pool), stranger), "FORBIDDEN");
    } finally {
      await pool.end();
    }
  });

  it("refuses a service identity that tries to enumerate every machine", async () => {
    const pool = await freshSchema();
    try {
      await expectApiError(listInstances(deps(pool), runner), "FORBIDDEN");
    } finally {
      await pool.end();
    }
  });
});

describe("RP-H01 registration", () => {
  it("freezes version 1 and starts unknown because nothing has been probed", async () => {
    const pool = await freshSchema();
    try {
      const created = await registerInstance(deps(pool), platformAdmin, {
        name: "codex-primary",
        kind: "codex",
        config: VALID_CONFIG,
        capabilities: { "session.resume": true, "run.cancel": true },
      });
      expect(created.configVersion).toBe(1);
      expect(created.revision).toBe(1);
      expect(created.enabled).toBe(true);
      // "registered" is not "ready": the only honest status before a probe is
      // unknown, and PROBE_STALE says why.
      expect(created.health.status).toBe("unknown");
      expect(created.health.reasonCode).toBe("PROBE_STALE");
      expect(created.health.probedAt).toBeNull();
      expect(created.capabilities["session.resume"]).toBe(true);
      expect(created.capabilities["approval.request"]).toBe(false);
    } finally {
      await pool.end();
    }
  });

  it("refuses a duplicate name with a conflict a person can act on", async () => {
    const pool = await freshSchema();
    try {
      const register = () =>
        registerInstance(deps(pool), platformAdmin, {
          name: "primary",
          kind: "codex",
          config: VALID_CONFIG,
        });
      await register();
      const error = await expectApiError(register(), "CONFLICT");
      expect(error.message).toMatch(/同名/);
    } finally {
      await pool.end();
    }
  });

  it("never puts a credential value in the listed projection", async () => {
    const pool = await freshSchema();
    try {
      await seedProject(pool, "alpha");
      const created = await registerInstance(deps(pool), platformAdmin, {
        name: "primary",
        kind: "codex",
        config: { ...VALID_CONFIG, credentialRef: "codex-primary" },
      });
      const listed = await listInstances(deps(pool), owner);
      expect(listed).toHaveLength(1);

      // The reference is a store entry *name*, and even that is not a secret —
      // but the projection is checked as serialized JSON so a future field that
      // happens to hold material fails here rather than in production.
      const wire = JSON.stringify(listed);
      expect(wire).not.toMatch(/sk-|Bearer|BEGIN PRIVATE KEY/);
      expect(wire).toContain("codex-primary");

      // The reference is the only credential-shaped field, and it is a name.
      expect(created.config.credentialRef).toBe("codex-primary");
      expect(created.config.envRefs).toEqual(["CODEX_HOME", "PATH"]);
    } finally {
      await pool.end();
    }
  });
});

describe("RP-H01 edits and frozen versions", () => {
  it("refuses an edit whose expectedRevision is behind", async () => {
    const pool = await freshSchema();
    try {
      const created = await registerInstance(deps(pool), platformAdmin, {
        name: "primary",
        kind: "codex",
        config: VALID_CONFIG,
      });
      await updateInstance(deps(pool), platformAdmin, created.id, {
        expectedRevision: 1,
        enabled: false,
      });
      const error = await expectApiError(
        updateInstance(deps(pool), platformAdmin, created.id, { expectedRevision: 1, enabled: true }),
        "STALE_VERSION",
      );
      expect(error.message).toMatch(/当前版本 2/);
    } finally {
      await pool.end();
    }
  });

  it("bumps revision but not the config version when only enabling changes", async () => {
    const pool = await freshSchema();
    try {
      const created = await registerInstance(deps(pool), platformAdmin, {
        name: "primary",
        kind: "codex",
        config: VALID_CONFIG,
      });
      const disabled = await updateInstance(deps(pool), platformAdmin, created.id, {
        expectedRevision: 1,
        enabled: false,
      });
      expect(disabled.enabled).toBe(false);
      expect(disabled.revision).toBe(2);
      // Disabling and re-enabling must not invalidate the work orders that
      // already froze a config version — that is why the two counters exist.
      expect(disabled.configVersion).toBe(1);
    } finally {
      await pool.end();
    }
  });

  it("freezes a new version and marks health stale when the config changes", async () => {
    const pool = await freshSchema();
    try {
      const created = await registerInstance(deps(pool), platformAdmin, {
        name: "primary",
        kind: "codex",
        config: VALID_CONFIG,
      });
      await recordHealth(deps(pool), created.id, {
        status: "ready",
        detail: { version: "codex-cli 0.172.0" },
        probedAt: new Date(),
      });
      const before = await getInstance(deps(pool), platformAdmin, created.id);
      expect(before.health.status).toBe("ready");

      const updated = await updateInstance(deps(pool), platformAdmin, created.id, {
        expectedRevision: 1,
        config: { ...VALID_CONFIG, concurrency: 4 },
      });
      expect(updated.configVersion).toBe(2);
      expect(updated.config.concurrency).toBe(4);
      // The probe measured the old budget; keeping "ready" would let the
      // scheduler dispatch to a machine nobody has verified at the new size.
      expect(updated.health.status).toBe("unknown");
      expect(updated.health.reasonCode).toBe("PROBE_STALE");

      // The old version stays readable forever, which is what makes a run record
      // explainable after the operator edits the instance again.
      const frozen = await readFrozenConfig(deps(pool), created.id, 1);
      expect(frozen.config.concurrency).toBe(2);
    } finally {
      await pool.end();
    }
  });

  it("reuses the untouched half when a patch freezes a new version", async () => {
    const pool = await freshSchema();
    try {
      const created = await registerInstance(deps(pool), platformAdmin, {
        name: "primary",
        kind: "codex",
        config: VALID_CONFIG,
        capabilities: { "run.cancel": true },
      });
      const updated = await updateInstance(deps(pool), platformAdmin, created.id, {
        expectedRevision: 1,
        config: { ...VALID_CONFIG, model: "gpt-6.2-luna" },
      });
      // Only the config was patched, but the frozen version is one complete,
      // self-consistent snapshot: the previous capabilities carried forward.
      expect(updated.configVersion).toBe(2);
      expect(updated.config.model).toBe("gpt-6.2-luna");
      expect(updated.capabilities["run.cancel"]).toBe(true);
    } finally {
      await pool.end();
    }
  });
});

describe("RP-H01 selection", () => {
  it("refuses a stale config version instead of freezing what is on screen", async () => {
    const pool = await freshSchema();
    try {
      const created = await registerInstance(deps(pool), platformAdmin, {
        name: "primary",
        kind: "codex",
        config: VALID_CONFIG,
      });
      await recordHealth(deps(pool), created.id, { status: "ready", probedAt: new Date() });
      await updateInstance(deps(pool), platformAdmin, created.id, {
        expectedRevision: 1,
        config: { ...VALID_CONFIG, concurrency: 4 },
      });
      await recordHealth(deps(pool), created.id, { status: "ready", probedAt: new Date() });

      const error = await expectApiError(
        selectInstance(deps(pool), created.id, { configVersion: 1 }),
        "STALE_VERSION",
      );
      expect(error.message).toMatch(/版本 2/);

      const selected = await selectInstance(deps(pool), created.id, { configVersion: 2 });
      expect(selected.configVersion).toBe(2);
      expect(selected.config.concurrency).toBe(4);
    } finally {
      await pool.end();
    }
  });

  it("refuses an instance nobody has probed", async () => {
    const pool = await freshSchema();
    try {
      const created = await registerInstance(deps(pool), platformAdmin, {
        name: "primary",
        kind: "codex",
        config: VALID_CONFIG,
      });
      const error = await expectApiError(selectInstance(deps(pool), created.id), "CONFLICT");
      // Dispatch waits for a probe; it does not assume one succeeded.
      expect(error.message).toMatch(/PROBE_STALE/);
    } finally {
      await pool.end();
    }
  });

  it("refuses a disabled instance and a missing mandatory capability", async () => {
    const pool = await freshSchema();
    try {
      const created = await registerInstance(deps(pool), platformAdmin, {
        name: "primary",
        kind: "codex",
        config: VALID_CONFIG,
        capabilities: { "session.resume": true },
      });
      await recordHealth(deps(pool), created.id, { status: "ready", probedAt: new Date() });

      await updateInstance(deps(pool), platformAdmin, created.id, {
        expectedRevision: 1,
        enabled: false,
      });
      const disabled = await expectApiError(selectInstance(deps(pool), created.id), "CONFLICT");
      expect(disabled.message).toMatch(/停用/);

      await updateInstance(deps(pool), platformAdmin, created.id, {
        expectedRevision: 2,
        enabled: true,
      });
      const missing = await expectApiError(
        selectInstance(deps(pool), created.id, {
          require: ["session.resume", "approval.request"],
        }),
        "CONFLICT",
      );
      expect(missing.message).toMatch(/approval\.request/);
      expect((missing.details as { missingCapabilities: string[] }).missingCapabilities).toEqual([
        "approval.request",
      ]);
    } finally {
      await pool.end();
    }
  });

  it("returns the frozen snapshot so the caller never re-reads the catalog", async () => {
    const pool = await freshSchema();
    try {
      const created = await registerInstance(deps(pool), platformAdmin, {
        name: "deepseek-primary",
        kind: "deepseek-acp",
        config: VALID_CONFIG,
        capabilities: { "activity.stream": true },
      });
      await recordHealth(deps(pool), created.id, { status: "ready", probedAt: new Date() });
      const selected = await selectInstance(deps(pool), created.id, {
        require: ["activity.stream"],
      });
      expect(selected).toMatchObject({
        instanceId: created.id,
        name: "deepseek-primary",
        kind: "deepseek-acp",
        configVersion: 1,
      });
      expect(selected.config.executable).toBe("/opt/codex/bin/codex");
      await expectApiError(selectInstance(deps(pool), null), "VALIDATION_FAILED");
    } finally {
      await pool.end();
    }
  });
});

describe("RP-H01 probe intent and health", () => {
  it("records the intent against the current config version without probing", async () => {
    const pool = await freshSchema();
    try {
      const created = await registerInstance(deps(pool), platformAdmin, {
        name: "primary",
        kind: "codex",
        config: VALID_CONFIG,
      });
      const intent = await requestProbe(deps(pool), platformAdmin, created.id);
      expect(intent).toMatchObject({ instanceId: created.id, configVersion: 1, status: "requested" });

      // The control plane has no access to the machines; all it can do is queue.
      const { rows } = await pool.query<{ n: string }>(
        "SELECT count(*) AS n FROM harness_probe_requests WHERE status = 'requested'",
      );
      expect(rows[0]?.n).toBe("1");
      const pending = await listProbeIntents(deps(pool), platformAdmin, created.id);
      expect(pending).toHaveLength(1);
    } finally {
      await pool.end();
    }
  });

  it("refuses a degraded status without a machine-readable reason", async () => {
    const pool = await freshSchema();
    try {
      const created = await registerInstance(deps(pool), platformAdmin, {
        name: "primary",
        kind: "codex",
        config: VALID_CONFIG,
      });
      const error = await expectApiError(
        recordHealth(deps(pool), created.id, { status: "degraded" }),
        "VALIDATION_FAILED",
      );
      // An "unavailable" with no reason is a report that tells the scheduler
      // nothing; every reason code in the list names a different next action.
      expect((error.details as { allowed: readonly string[] }).allowed).toEqual([
        ...HEALTH_REASON_CODES,
      ]);

      const health = await recordHealth(deps(pool), created.id, {
        status: "unavailable",
        reasonCode: "AUTH_MISSING",
        detail: { account: null },
        probedAt: new Date(),
      });
      expect(health.status).toBe("unavailable");
      expect(health.reasonCode).toBe("AUTH_MISSING");
      expect(health.probedAt).not.toBeNull();
    } finally {
      await pool.end();
    }
  });

  it("only lets project owners and admins enumerate the machine inventory", async () => {
    const pool = await freshSchema();
    try {
      const projectId = await seedProject(pool, "alpha");
      // A plain author belongs to the project but does not get to see which
      // machines exist: the inventory is deployment-level information.
      const author: Principal = { kind: "human", id: "author@example.test" };
      await updateMember(
        deps(pool),
        owner,
        projectId,
        author.id,
        { role: "author", expectedVersion: 1 },
      );
      const listing = await listInstances(deps(pool), owner);
      expect(listing).toEqual([]);
      await expectApiError(listInstances(deps(pool), author), "FORBIDDEN");
    } finally {
      await pool.end();
    }
  });
});
