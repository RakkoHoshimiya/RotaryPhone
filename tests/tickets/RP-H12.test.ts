/**
 * RP-H12 — persisting a probe result.
 *
 * The interesting half of this ticket is not "can we insert a row". It is the
 * four ways a probe result can be *wrong*: it can describe a configuration the
 * instance has already left, it can be a retry of a report we already have, it
 * can arrive without enough evidence to attribute it to anything, and it can
 * come from an identity that is not allowed to touch execution machines at all.
 *
 * Each of those has a different consequence if handled by the obvious shortcut,
 * so each gets its own case below.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import type { Pool } from "pg";

import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";
import { ApiError } from "@rotaryphone/api/http/errors";
import type { Principal } from "@rotaryphone/api/auth/principal";
import {
  registerInstance,
  requestProbe,
  updateInstance,
  type HarnessInstanceConfig,
} from "@rotaryphone/api/harness/instances";
import {
  assessEvidence,
  effectiveStatus,
  listProbes,
  parseReport,
  readProbeState,
  recordProbe,
  staleReason,
  PROBE_REASON_CODES,
  PROBE_REJECTIONS,
  type ProbeReport,
} from "@rotaryphone/api/harness/probe-result";

const MIGRATION_DIR = new URL("../../infra/migrations/", import.meta.url);

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-H12 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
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
  "013-repositories",
  "014-repository-baselines",
  "060-harness-instances",
  "061-harness-probes",
] as const;

async function freshSchema(): Promise<Pool> {
  const schema = `rp_h12_${process.pid}_${schemaCounter++}`;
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
const runner: Principal = { kind: "runner", id: "runner-1" };
const otherRunner: Principal = { kind: "runner", id: "runner-2" };
const coordinator: Principal = { kind: "coordinator", id: "coord-1" };

function deps(pool: Pool, overrides: Partial<{ reporters: string[] }> = {}) {
  return {
    pool,
    admins: [platformAdmin.id],
    ...(overrides.reporters === undefined ? {} : { reporters: overrides.reporters }),
  };
}

const CONFIG: HarnessInstanceConfig = {
  executable: "/opt/codex/bin/codex",
  args: ["app-server", "--no-telemetry"],
  imageDigest: `sha256:${"a".repeat(64)}`,
  envRefs: ["CODEX_HOME", "PATH"],
  credentialRef: "codex-primary",
  concurrency: 2,
  model: "gpt-6.2-sol",
  reasoningEffort: "high",
};

const HASH = "b".repeat(64);
const OTHER_HASH = "c".repeat(64);

/** A report that carries everything the control plane needs to trust it. */
function report(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    configVersion: 1,
    status: "ready",
    reasonCode: null,
    failure: null,
    version: { harness: "0.172.0", agent: "0.172.0" },
    protocol: { mode: "codex", version: 1 },
    auth: { state: "verified", detail: null },
    model: { requested: "gpt-6.2-sol", effective: "gpt-6.2-sol", unlisted: false },
    capabilities: {
      "session.resume": true,
      "activity.stream": true,
      "approval.request": true,
      "run.cancel": true,
      "end.stopReason": true,
      "session.multiTurn": true,
    },
    missingCapabilities: [],
    message: "探测通过",
    probedAt: "2026-11-30T09:00:00.000Z",
    durationMs: 1_400,
    detail: { executable: "/opt/codex/bin/codex" },
    ...overrides,
  };
}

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

async function seedInstance(pool: Pool, name = "codex-primary"): Promise<string> {
  const created = await registerInstance(deps(pool), platformAdmin, {
    name,
    kind: "codex",
    config: CONFIG,
    capabilities: { "session.resume": true, "run.cancel": true },
  });
  return created.id;
}

interface HealthRow {
  status: string;
  reason_code: string | null;
  probed_at: Date | null;
}

async function healthOf(pool: Pool, instanceId: string): Promise<HealthRow> {
  const { rows } = await pool.query<HealthRow>(
    `SELECT status, reason_code, probed_at FROM harness_instance_health
      WHERE instance_id = $1::uuid`,
    [instanceId],
  );
  const row = rows[0];
  if (row === undefined) throw new Error("instance has no health row");
  return row;
}

describe("RP-H12 who may speak for a machine", () => {
  it("refuses a human even when the human administers the catalog", async () => {
    const pool = await freshSchema();
    try {
      const instanceId = await seedInstance(pool);
      // "This machine is ready" is an observation, not a decision. A person can
      // decide to stop dispatching here; only a machine that measured it can say
      // it works.
      const error = await expectApiError(
        recordProbe(deps(pool), platformAdmin, instanceId, {
          configHash: HASH,
          probeNonce: "probe-1",
          report: report(),
        }),
        "FORBIDDEN",
      );
      expect(error.message).toMatch(/runner/);
    } finally {
      await pool.end();
    }
  });

  it("refuses a coordinator, which orchestrates but does not measure", async () => {
    const pool = await freshSchema();
    try {
      const instanceId = await seedInstance(pool);
      await expectApiError(
        recordProbe(deps(pool), coordinator, instanceId, {
          configHash: HASH,
          probeNonce: "probe-1",
          report: report(),
        }),
        "FORBIDDEN",
      );
    } finally {
      await pool.end();
    }
  });

  it("refuses a runner that is not on the reporting list", async () => {
    const pool = await freshSchema();
    try {
      const instanceId = await seedInstance(pool);
      await expectApiError(
        recordProbe(deps(pool, { reporters: [runner.id] }), otherRunner, instanceId, {
          configHash: HASH,
          probeNonce: "probe-1",
          report: report(),
        }),
        "FORBIDDEN",
      );
      // The listed runner gets through, so the list is a filter and not a wall.
      const record = await recordProbe(deps(pool, { reporters: [runner.id] }), runner, instanceId, {
        configHash: HASH,
        probeNonce: "probe-1",
        report: report(),
      });
      expect(record.accepted).toBe(true);
    } finally {
      await pool.end();
    }
  });

  it("refuses a report about an instance that does not exist", async () => {
    const pool = await freshSchema();
    try {
      await expectApiError(
        recordProbe(deps(pool), runner, "00000000-0000-4000-8000-000000000000", {
          configHash: HASH,
          probeNonce: "probe-1",
          report: report(),
        }),
        "NOT_FOUND",
      );
      // No rejection row either: there is no instance to hang the audit trail on,
      // and inventing one would make the log claim a machine that never existed.
      const { rows } = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM harness_probes",
      );
      expect(rows[0]?.count).toBe("0");
    } finally {
      await pool.end();
    }
  });
});

describe("RP-H12 a stale result never becomes the state", () => {
  it("refuses a report for a configuration the instance has left", async () => {
    const pool = await freshSchema();
    try {
      const instanceId = await seedInstance(pool);
      // Accepted: version 1 is current, so the result describes what is there.
      await recordProbe(deps(pool), runner, instanceId, {
        configHash: HASH,
        probeNonce: "probe-1",
        report: report(),
      });
      expect((await healthOf(pool, instanceId)).status).toBe("ready");

      // Now the operator changes the configuration: version 2, new digest.
      await updateInstance(deps(pool), platformAdmin, instanceId, {
        expectedRevision: 1,
        config: { ...CONFIG, model: "gpt-6.2-pro" },
      });

      const stale = await recordProbe(deps(pool), runner, instanceId, {
        configHash: OTHER_HASH,
        probeNonce: "probe-2",
        report: report({ configVersion: 1 }),
      });

      expect(stale.accepted).toBe(false);
      expect(stale.rejection).toBe("stale-config");
      // The health row still says ready — but for version 1's evidence. The next
      // dispatch check compares `config_version`, so it will refuse; what must not
      // happen is the stale report silently re-certifying version 2.
      const state = await readProbeState(deps(pool), instanceId);
      expect(state?.configVersion).toBe(1);
      const probe = await pool.query<{ config_version: number; accepted: boolean }>(
        `SELECT config_version, accepted FROM harness_probes WHERE probe_nonce = 'probe-2'`,
      );
      expect(probe.rows[0]).toMatchObject({ config_version: 1, accepted: false });
    } finally {
      await pool.end();
    }
  });

  it("refuses a report from the future, which no runner can have measured", async () => {
    const pool = await freshSchema();
    try {
      const instanceId = await seedInstance(pool);
      const ahead = await recordProbe(deps(pool), runner, instanceId, {
        configHash: HASH,
        probeNonce: "probe-1",
        report: report({ configVersion: 2 }),
      });
      expect(ahead.accepted).toBe(false);
      expect(ahead.rejection).toBe("stale-config");
    } finally {
      await pool.end();
    }
  });

  it("refuses when the same version now holds a different configuration", async () => {
    const pool = await freshSchema();
    try {
      const instanceId = await seedInstance(pool);
      await recordProbe(deps(pool), runner, instanceId, {
        configHash: HASH,
        probeNonce: "probe-1",
        report: report(),
      });
      // Same version, different hash: the row was edited behind the counter, so
      // the earlier evidence no longer describes what is installed.
      const mismatch = await recordProbe(deps(pool), runner, instanceId, {
        configHash: OTHER_HASH,
        probeNonce: "probe-2",
        report: report(),
      });
      expect(mismatch.accepted).toBe(false);
      expect(mismatch.rejection).toBe("config-hash-mismatch");
    } finally {
      await pool.end();
    }
  });
});

describe("RP-H12 retries are not new observations", () => {
  it("returns the stored row for a repeated nonce", async () => {
    const pool = await freshSchema();
    try {
      const instanceId = await seedInstance(pool);
      const first = await recordProbe(deps(pool), runner, instanceId, {
        configHash: HASH,
        probeNonce: "probe-1",
        report: report(),
      });
      const second = await recordProbe(deps(pool), runner, instanceId, {
        configHash: HASH,
        probeNonce: "probe-1",
        report: report(),
      });

      expect(first.replayed).toBe(false);
      expect(second.replayed).toBe(true);
      expect(second.probeId).toBe(first.probeId);
      const { rows } = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM harness_probes",
      );
      expect(rows[0]?.count).toBe("1");
    } finally {
      await pool.end();
    }
  });

  it("refuses a reused nonce carrying a different report", async () => {
    const pool = await freshSchema();
    try {
      const instanceId = await seedInstance(pool);
      await recordProbe(deps(pool), runner, instanceId, {
        configHash: HASH,
        probeNonce: "probe-1",
        report: report(),
      });
      // A retry resends the same report. Different content under the same key is
      // either a bug or key reuse, and both need to be visible rather than
      // silently collapsing into whichever arrived first.
      await expectApiError(
        recordProbe(deps(pool), runner, instanceId, {
          configHash: HASH,
          probeNonce: "probe-1",
          report: report({ status: "unavailable", reasonCode: "INSTALL_MISSING" }),
        }),
        "IDEMPOTENCY_MISMATCH",
      );
    } finally {
      await pool.end();
    }
  });

  it("keeps distinct nonces as distinct observations", async () => {
    const pool = await freshSchema();
    try {
      const instanceId = await seedInstance(pool);
      await recordProbe(deps(pool), runner, instanceId, {
        configHash: HASH,
        probeNonce: "probe-1",
        report: report(),
      });
      await recordProbe(deps(pool), runner, instanceId, {
        configHash: HASH,
        probeNonce: "probe-2",
        report: report({ status: "degraded", reasonCode: "CAPABILITY_MISSING", missingCapabilities: ["run.cancel"] }),
      });
      const probes = await listProbes(deps(pool), instanceId);
      expect(probes).toHaveLength(2);
      // Newest first, and the degradation is now in force.
      expect(probes[0]?.status).toBe("degraded");
      expect((await healthOf(pool, instanceId)).status).toBe("degraded");
    } finally {
      await pool.end();
    }
  });
});

describe("RP-H12 no evidence means unknown", () => {
  it("downgrades a confident report that cannot say what it measured", async () => {
    const pool = await freshSchema();
    try {
      const instanceId = await seedInstance(pool);
      const record = await recordProbe(deps(pool), runner, instanceId, {
        configHash: HASH,
        probeNonce: "probe-1",
        report: report({ version: { harness: "", agent: null } }),
      });

      // The runner said ready; the report cannot name a version, so it is not a
      // measurement of anything and the honest state is "we do not know".
      expect(record.accepted).toBe(true);
      expect(record.status).toBe("unknown");
      expect(record.evidenceComplete).toBe(false);
      expect(record.missingEvidence).toContain("version");
      expect((await healthOf(pool, instanceId)).status).toBe("unknown");
    } finally {
      await pool.end();
    }
  });

  it("downgrades when the protocol version is nonsense", async () => {
    const pool = await freshSchema();
    try {
      const instanceId = await seedInstance(pool);
      const record = await recordProbe(deps(pool), runner, instanceId, {
        configHash: HASH,
        probeNonce: "probe-1",
        report: report({ protocol: { mode: "codex", version: 0 } }),
      });
      expect(record.status).toBe("unknown");
      expect(record.missingEvidence).toContain("protocol");
    } finally {
      await pool.end();
    }
  });

  it("records which evidence was missing so the runner can be fixed", async () => {
    const pool = await freshSchema();
    try {
      const instanceId = await seedInstance(pool);
      const record = await recordProbe(deps(pool), runner, instanceId, {
        configHash: HASH,
        probeNonce: "probe-1",
        report: report({ version: { harness: "", agent: null }, probedAt: "not-a-date" }),
      });
      expect(record.missingEvidence).toEqual(expect.arrayContaining(["version", "probedAt"]));
    } finally {
      await pool.end();
    }
  });

  it("keeps the health row honest about why it is unknown", async () => {
    const pool = await freshSchema();
    try {
      const instanceId = await seedInstance(pool);
      await recordProbe(deps(pool), runner, instanceId, {
        configHash: HASH,
        probeNonce: "probe-1",
        report: report({ protocol: { mode: "codex", version: 0 } }),
      });
      const health = await healthOf(pool, instanceId);
      expect(health.status).toBe("unknown");
      // "unknown" is not a failure code; it is the absence of a measurement.
      expect(health.reason_code).toBeNull();
      expect(health.probed_at).not.toBeNull();
    } finally {
      await pool.end();
    }
  });
});

describe("RP-H12 report parsing", () => {
  it("refuses a report without the configuration version it measured", () => {
    const { configVersion: _dropped, ...without } = report();
    expect(() => parseReport(without)).toThrow(/configVersion/);
  });

  it("refuses an unknown status instead of guessing what it meant", () => {
    expect(() => parseReport(report({ status: "probably-fine" }))).toThrow(/探测状态/);
  });

  it("refuses a degraded report with no machine-readable reason", () => {
    expect(() => parseReport(report({ status: "degraded", reasonCode: null }))).toThrow(/理由码/);
  });

  it("refuses a reason code only a dispatcher could know", () => {
    // CONCURRENCY_EXHAUSTED and PROBE_STALE are in the health catalog but are not
    // observations a probe can make.
    expect(() => parseReport(report({ status: "unavailable", reasonCode: "PROBE_STALE" }))).toThrow(
      /未知的探测理由码/,
    );
    expect(PROBE_REASON_CODES).not.toContain("CONCURRENCY_EXHAUSTED");
    expect(PROBE_REASON_CODES).not.toContain("PROBE_STALE");
  });

  it("refuses a report whose detail carries something credential-shaped", () => {
    expect(() =>
      parseReport(report({ detail: { note: "authorization: eyJhbGciOiJIUzI1NiJ9.x.y" } })),
    ).toThrow(/形似凭据/);
  });

  it("refuses a malformed nonce and a malformed config hash", async () => {
    const pool = await freshSchema();
    try {
      const instanceId = await seedInstance(pool);
      await expectApiError(
        recordProbe(deps(pool), runner, instanceId, {
          configHash: HASH,
          probeNonce: "has space",
          report: report(),
        }),
        "VALIDATION_FAILED",
      );
      await expectApiError(
        recordProbe(deps(pool), runner, instanceId, {
          configHash: "abc",
          probeNonce: "probe-1",
          report: report(),
        }),
        "VALIDATION_FAILED",
      );
    } finally {
      await pool.end();
    }
  });

  it("keeps unknown capabilities as false rather than absent", () => {
    const parsed: ProbeReport = parseReport(report({ capabilities: { "run.cancel": true } }));
    expect(parsed.capabilities["run.cancel"]).toBe(true);
    expect(parsed.capabilities["session.resume"]).toBe(false);
  });
});

describe("RP-H12 pure decision rules", () => {
  it("only treats a same-version, different-hash report as a mismatch", () => {
    expect(
      staleReason({
        reportVersion: 1,
        reportHash: HASH,
        instanceVersion: 1,
        stateVersion: 1,
        stateHash: HASH,
      }),
    ).toBeNull();
    expect(
      staleReason({
        reportVersion: 1,
        reportHash: OTHER_HASH,
        instanceVersion: 1,
        stateVersion: 1,
        stateHash: HASH,
      }),
    ).toBe("config-hash-mismatch");
    // No prior state: the hash has nothing to disagree with yet.
    expect(
      staleReason({
        reportVersion: 1,
        reportHash: OTHER_HASH,
        instanceVersion: 1,
        stateVersion: null,
        stateHash: null,
      }),
    ).toBeNull();
  });

  it("calls both directions of a version disagreement stale", () => {
    const base = { reportHash: HASH, instanceVersion: 2, stateVersion: null, stateHash: null };
    expect(staleReason({ ...base, reportVersion: 1 })).toBe("stale-config");
    expect(staleReason({ ...base, reportVersion: 3 })).toBe("stale-config");
    expect(PROBE_REJECTIONS).toContain("stale-config");
  });

  it("treats a complete report as complete and an incomplete one as unknown", () => {
    const complete = parseReport(report());
    expect(assessEvidence(complete)).toEqual({ complete: true, missing: [] });
    expect(effectiveStatus(complete, assessEvidence(complete))).toBe("ready");

    const blind = parseReport(report({ version: { harness: "", agent: null } }));
    const evidence = assessEvidence(blind);
    expect(evidence.complete).toBe(false);
    // Whatever the runner claimed, the status we are willing to store is unknown.
    expect(effectiveStatus(blind, evidence)).toBe("unknown");
  });
});

describe("RP-H12 probe intents and the audit trail", () => {
  it("closes the intent a report answers", async () => {
    const pool = await freshSchema();
    try {
      const instanceId = await seedInstance(pool);
      const intent = await requestProbe(deps(pool), platformAdmin, instanceId);
      const record = await recordProbe(deps(pool), runner, instanceId, {
        configHash: HASH,
        probeNonce: intent.probeId,
        requestId: intent.probeId,
        report: report(),
      });
      expect(record.accepted).toBe(true);
      const { rows } = await pool.query<{ status: string }>(
        "SELECT status FROM harness_probe_requests WHERE id = $1::uuid",
        [intent.probeId],
      );
      expect(rows[0]?.status).toBe("completed");
    } finally {
      await pool.end();
    }
  });

  it("marks the intent failed when the result is refused", async () => {
    const pool = await freshSchema();
    try {
      const instanceId = await seedInstance(pool);
      const intent = await requestProbe(deps(pool), platformAdmin, instanceId);
      await recordProbe(deps(pool), runner, instanceId, {
        configHash: HASH,
        probeNonce: intent.probeId,
        requestId: intent.probeId,
        report: report({ configVersion: 9 }),
      });
      const { rows } = await pool.query<{ status: string }>(
        "SELECT status FROM harness_probe_requests WHERE id = $1::uuid",
        [intent.probeId],
      );
      // The intent is done either way; leaving it `requested` would have the
      // dashboard ask forever for a probe that already came back.
      expect(rows[0]?.status).toBe("failed");
    } finally {
      await pool.end();
    }
  });

  it("keeps refused reports in the log by default", async () => {
    const pool = await freshSchema();
    try {
      const instanceId = await seedInstance(pool);
      await recordProbe(deps(pool), runner, instanceId, {
        configHash: HASH,
        probeNonce: "probe-ok",
        report: report(),
      });
      await recordProbe(deps(pool), runner, instanceId, {
        configHash: OTHER_HASH,
        probeNonce: "probe-stale",
        report: report({ configVersion: 7 }),
      });

      const all = await listProbes(deps(pool), instanceId);
      expect(all).toHaveLength(2);
      // An audit trail that only shows what was adopted cannot answer "did
      // anyone try to tell us this machine was broken".
      expect(all.some((probe) => !probe.accepted)).toBe(true);

      const acceptedOnly = await listProbes(deps(pool), instanceId, { acceptedOnly: true });
      expect(acceptedOnly).toHaveLength(1);
      expect(acceptedOnly[0]?.rejection).toBeNull();
    } finally {
      await pool.end();
    }
  });

  it("has no probe state at all before the first accepted result", async () => {
    const pool = await freshSchema();
    try {
      const instanceId = await seedInstance(pool);
      expect(await readProbeState(deps(pool), instanceId)).toBeNull();
    } finally {
      await pool.end();
    }
  });

  it("moves the state pointer only on acceptance", async () => {
    const pool = await freshSchema();
    try {
      const instanceId = await seedInstance(pool);
      await recordProbe(deps(pool), runner, instanceId, {
        configHash: HASH,
        probeNonce: "probe-1",
        report: report(),
      });
      const accepted = await readProbeState(deps(pool), instanceId);
      expect(accepted?.configHash).toBe(HASH);
      expect(accepted?.status).toBe("ready");
      expect(accepted?.capabilities["run.cancel"]).toBe(true);

      await recordProbe(deps(pool), runner, instanceId, {
        configHash: OTHER_HASH,
        probeNonce: "probe-2",
        report: report({ configVersion: 4 }),
      });
      const after = await readProbeState(deps(pool), instanceId);
      expect(after?.configHash).toBe(HASH);
      expect(after?.probeId).toBe(accepted?.probeId);
    } finally {
      await pool.end();
    }
  });
});

describe("RP-H12 migration shape", () => {
  it("creates the probe log and the state pointer", async () => {
    const pool = await freshSchema();
    try {
      const { rows } = await pool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = current_schema() AND table_name LIKE 'harness_probe%'
          ORDER BY table_name`,
      );
      expect(rows.map((row) => row.table_name)).toEqual([
        "harness_probe_requests",
        "harness_probe_state",
        "harness_probes",
      ]);
    } finally {
      await pool.end();
    }
  });

  it("makes a nonce unique per instance", async () => {
    const pool = await freshSchema();
    try {
      const instanceId = await seedInstance(pool);
      const insert = (nonce: string) =>
        pool.query(
          `INSERT INTO harness_probes (id, instance_id, config_version, config_hash, probe_nonce,
             status, accepted, evidence_complete, reporter, result)
           VALUES (gen_random_uuid(), $1::uuid, 1, $2, $3, 'unknown', true, true, 'runner-1',
                   '{}'::jsonb)`,
          [instanceId, HASH, nonce],
        );
      await insert("probe-1");
      await expect(insert("probe-1")).rejects.toMatchObject({
        code: "23505",
        constraint: "harness_probes_nonce_unique",
      });
    } finally {
      await pool.end();
    }
  });

  it("refuses a rejection row that does not say why, and a log row that lies", async () => {
    const pool = await freshSchema();
    try {
      const instanceId = await seedInstance(pool);
      // refused with no reason
      await expect(
        pool.query(
          `INSERT INTO harness_probes (id, instance_id, config_version, config_hash, probe_nonce,
             status, accepted, reporter, result)
           VALUES (gen_random_uuid(), $1::uuid, 1, $2, 'probe-a', 'unknown', false, 'runner-1',
                   '{}'::jsonb)`,
          [instanceId, HASH],
        ),
      ).rejects.toMatchObject({ code: "23514", constraint: "harness_probes_rejection_shape" });

      // accepted *and* carrying a rejection
      await expect(
        pool.query(
          `INSERT INTO harness_probes (id, instance_id, config_version, config_hash, probe_nonce,
             status, accepted, rejection, reporter, result)
           VALUES (gen_random_uuid(), $1::uuid, 1, $2, 'probe-b', 'unknown', true,
                   'stale-config', 'runner-1', '{}'::jsonb)`,
          [instanceId, HASH],
        ),
      ).rejects.toMatchObject({ code: "23514", constraint: "harness_probes_rejection_shape" });

      // unavailable with no reason code
      await expect(
        pool.query(
          `INSERT INTO harness_probes (id, instance_id, config_version, config_hash, probe_nonce,
             status, accepted, reporter, result)
           VALUES (gen_random_uuid(), $1::uuid, 1, $2, 'probe-c', 'unavailable', true, 'runner-1',
                   '{}'::jsonb)`,
          [instanceId, HASH],
        ),
      ).rejects.toMatchObject({ code: "23514", constraint: "harness_probes_reason_required" });

      // a truncated hash
      await expect(
        pool.query(
          `INSERT INTO harness_probes (id, instance_id, config_version, config_hash, probe_nonce,
             status, accepted, reporter, result)
           VALUES (gen_random_uuid(), $1::uuid, 1, 'abc', 'probe-d', 'unknown', true, 'runner-1',
                   '{}'::jsonb)`,
          [instanceId],
        ),
      ).rejects.toMatchObject({ code: "23514", constraint: "harness_probes_hash_shape" });
    } finally {
      await pool.end();
    }
  });

  it("keeps the state pointer keyed to one instance", async () => {
    const pool = await freshSchema();
    try {
      const instanceId = await seedInstance(pool);
      // The primary key is the guarantee: two probes cannot both be "current".
      const { rows } = await pool.query<{ column_name: string }>(
        `SELECT a.attname AS column_name
           FROM pg_index i
           JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
          WHERE i.indrelid = 'harness_probe_state'::regclass
            AND i.indisprimary
          ORDER BY a.attname`,
      );
      expect(rows.map((row) => row.column_name)).toEqual(["instance_id"]);

      const insert = () =>
        pool.query(
          `INSERT INTO harness_probes (id, instance_id, config_version, config_hash, probe_nonce,
             status, accepted, reporter, result)
           VALUES (gen_random_uuid(), $1::uuid, 1, $2, gen_random_uuid()::text, 'unknown', true,
                   'runner-1', '{}'::jsonb)
           RETURNING id`,
          [instanceId, HASH],
        );
      const first = await insert();
      const second = await insert();
      await pool.query(
        `INSERT INTO harness_probe_state (instance_id, probe_id, config_version, config_hash,
           status, capabilities, probed_at)
         VALUES ($1::uuid, $2::uuid, 1, $3, 'unknown', '{}'::jsonb, now())`,
        [instanceId, first.rows[0]?.id, HASH],
      );
      await expect(
        pool.query(
          `INSERT INTO harness_probe_state (instance_id, probe_id, config_version, config_hash,
             status, capabilities, probed_at)
           VALUES ($1::uuid, $2::uuid, 1, $3, 'unknown', '{}'::jsonb, now())`,
          [instanceId, second.rows[0]?.id, HASH],
        ),
      ).rejects.toMatchObject({ code: "23505" });
    } finally {
      await pool.end();
    }
  });
});
