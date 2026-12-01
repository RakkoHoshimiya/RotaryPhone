import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import YAML from "yaml";
import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";
import {
  ALERT_CODES,
  ALERT_SEVERITIES,
  BACKUP_MANIFEST_FILE,
  BACKUP_READY_MARKER,
  DEFAULT_READINESS_THRESHOLDS,
  MAX_BACKUPS_INSPECTED,
  READINESS_STATES,
  checkReadiness,
  evaluateReadiness,
  metricsLines,
  metricsText,
  readReadiness,
  type BackupStatus,
  type DiskCounts,
  type ReadinessSnapshot,
  type ReadinessThresholds,
} from "@rotaryphone/api/ops/readiness";

/**
 * 部署健康监控和每日备份调度。
 *
 * 三条单独验收都不需要真 MySQL 才能验，但**第一条需要真 PostgreSQL**：
 * 「DB 断开有指标」只有在库真的断开时才有意义，桩掉 `query` 抛异常只是测了 try/catch。
 *
 *  1. 无可用实例、DB 断开或备份失败有指标/日志——三种情况各一条用例，DB 那条把
 *     pool 指向一个关掉的连接；
 *  2. 定时器不重叠跑——systemd 的单元语义写成文件，这里核对 `[Timer]` 段实际声明了什么；
 *  3. 记录受控配置默认值，无凭据或敏感活动内容——阈值与 `ALERT_CODES` 逐个核对
 *     `alerts.yml`，并扫描整份文件确认没有形如凭据的键。
 *
 * 另外钉住两件容易悄悄错的事：held 的 run 必须算进占用（否则读数报「还有空位」，
 * 而机器上躺着幽灵容器），以及备份「成功」只认发布标记。
 */
const here = fileURLToPath(new URL(".", import.meta.url));
const root = join(here, "..", "..");

const MIGRATIONS_DIR = join(root, "infra", "migrations");
const ALERTS_FILE = join(root, "infra", "ops", "alerts.yml");
const TIMER_FILE = join(root, "infra", "ops", "backup.timer");

/**
 * Every migration in the tree, in filename order. `migrate` re-orders them by
 * their `-- depends-on` header, so listing the directory is enough and — unlike a
 * hand-written closure — cannot silently lose a dependency when an older
 * migration grows a new `REFERENCES`.
 */
const MIGRATION_FILES: ReadonlyArray<[string, string]> = readdirSync(MIGRATIONS_DIR)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => [name.replace(/\.sql$/, ""), name] as [string, string]);

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-O05 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(): Promise<Pool> {
  const schema = `rp_o05_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max: 2 });
  const files: MigrationFile[] = MIGRATION_FILES.map(([id, name]) => ({
    id,
    sql: readFileSync(join(MIGRATIONS_DIR, name), "utf8"),
  }));
  await migrate(pool, files);
  return pool;
}

/* ------------------------------------------------------------------ */
/* 假文件系统：备份目录在这些用例里是一组内存字符串                    */
/* ------------------------------------------------------------------ */

interface FakeEntry {
  readonly name: string;
  readonly ready: boolean;
  readonly manifest?: unknown;
}

function fakeBackupRoot(entries: FakeEntry[], broken?: "readdir" | { entry: string }): {
  readdir(path: string): Promise<string[]>;
  readFile(path: string, encoding: "utf8"): Promise<string>;
} {
  return {
    async readdir() {
      if (broken === "readdir") {
        const error = new Error("ENOENT") as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      }
      return entries.map((entry) => entry.name);
    },
    async readFile(path: string) {
      const base = path.split("/").pop() ?? "";
      const name = path.split("/").slice(-2, -1)[0] ?? "";
      const entry = entries.find((candidate) => candidate.name === name);
      if (entry === undefined) {
        const error = new Error("ENOENT") as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      }
      if (base === BACKUP_READY_MARKER) {
        if (!entry.ready) {
          const error = new Error("ENOENT") as NodeJS.ErrnoException;
          error.code = "ENOENT";
          throw error;
        }
        return "";
      }
      if (base === BACKUP_MANIFEST_FILE) {
        if (entry.manifest === undefined) {
          const error = new Error("ENOENT") as NodeJS.ErrnoException;
          error.code = "ENOENT";
          throw error;
        }
        return JSON.stringify(entry.manifest);
      }
      const error = new Error("ENOENT") as NodeJS.ErrnoException;
      error.code = "ENOENT";
      throw error;
    },
  };
}

function manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 1,
    backupId: "b-1",
    completedAt: "2026-11-30T02:31:00.000Z",
    complete: true,
    artifactCount: 3,
    artifacts: [{ storageKey: "a" }, { storageKey: "b" }, { storageKey: "c" }],
    issues: [],
    ...overrides,
  };
}

const T0 = new Date("2026-11-30T12:00:00.000Z");

function snapshot(overrides: Partial<ReadinessSnapshot> = {}): ReadinessSnapshot {
  return {
    observedAt: T0.toISOString(),
    database: { reachable: true, detail: null },
    harness: {
      enabledInstances: 1,
      readyInstances: 1,
      unhealthyInstances: 0,
      unprobedInstances: 0,
    },
    queue: {
      queued: 0,
      claimed: 0,
      running: 0,
      stopping: 0,
      oldestQueuedAt: null,
      oldestQueuedAgeMs: null,
    },
    capacity: { maxRuns: 2, activeLeases: 0, heldRuns: 0, occupied: 0, available: 2 },
    leases: { active: 0, expiredActive: 0, oldestExpiredAt: null },
    reports: { runsBehind: 0, latestReportAt: null, lagMs: null },
    artifacts: { readyArtifacts: 0, readyBytes: 0 },
    disk: { freeBytes: null, totalBytes: null, usedRatio: null },
    backup: {
      latest: {
        backupId: "b-1",
        completedAt: "2026-11-30T02:31:00.000Z",
        complete: true,
        issueKinds: [],
        artifactCount: 3,
      },
      ageMs: 9 * 60 * 60_000,
      inspected: 1,
      probeError: null,
    },
    ...overrides,
  };
}

function codes(report: { alerts: ReadonlyArray<{ code: string }> }): string[] {
  return report.alerts.map((entry) => entry.code);
}

/* ================================================================== */
/* 词表                                                                */
/* ================================================================== */

describe("vocabulary", () => {
  it("offers exactly three readiness states", () => {
    expect([...READINESS_STATES]).toEqual(["ready", "degraded", "blocked"]);
  });

  it("offers three severities, ordered by what stops working", () => {
    expect([...ALERT_SEVERITIES]).toEqual(["info", "warning", "critical"]);
  });

  it("fits every alert code into the dot-separated pattern the config check uses", () => {
    for (const code of ALERT_CODES) {
      expect(code, code).toMatch(/^[a-z][a-z0-9]*(-[a-z0-9]+)+$/);
    }
    expect(new Set(ALERT_CODES).size).toBe(ALERT_CODES.length);
  });

  it("keeps the threshold defaults positive", () => {
    for (const [key, value] of Object.entries(DEFAULT_READINESS_THRESHOLDS)) {
      expect(value, key).toBeGreaterThan(0);
    }
  });
});

/* ================================================================== */
/* 判定                                                                */
/* ================================================================== */

describe("evaluating a healthy reading", () => {
  it("says ready when nothing is wrong", () => {
    const report = evaluateReadiness(snapshot());
    expect(report.state).toBe("ready");
    expect(report.alerts).toEqual([]);
  });

  it("carries the snapshot through unchanged", () => {
    const input = snapshot();
    expect(evaluateReadiness(input).snapshot).toBe(input);
  });

  it("is a pure function: same reading, same alerts", () => {
    const input = snapshot({ queue: { ...snapshot().queue, queued: 40 } });
    expect(codes(evaluateReadiness(input))).toEqual(codes(evaluateReadiness(input)));
  });
});

describe("evaluating a blocked reading", () => {
  it("says blocked when the database is unreachable, and says why", () => {
    const report = evaluateReadiness(
      snapshot({ database: { reachable: false, detail: "ECONNREFUSED" } }),
    );
    expect(report.state).toBe("blocked");
    const unreachable = report.alerts.find((entry) => entry.code === "database-unreachable");
    expect(unreachable?.severity).toBe("critical");
    expect(unreachable?.values.detail).toBe("ECONNREFUSED");
  });

  it("does not pile on instance alerts when the database is down", () => {
    // Everything reads zero when the database is gone; reporting "no ready instance"
    // would send an operator to check harness config for a database problem.
    const report = evaluateReadiness(
      snapshot({
        database: { reachable: false, detail: "ECONNREFUSED" },
        harness: {
          enabledInstances: 0,
          readyInstances: 0,
          unhealthyInstances: 0,
          unprobedInstances: 0,
        },
      }),
    );
    expect(codes(report)).toEqual(["database-unreachable"]);
  });

  it("blocks when not one enabled instance is ready", () => {
    const report = evaluateReadiness(
      snapshot({
        harness: {
          enabledInstances: 2,
          readyInstances: 0,
          unhealthyInstances: 1,
          unprobedInstances: 1,
        },
      }),
    );
    expect(report.state).toBe("blocked");
    const found = report.alerts.find((entry) => entry.code === "no-ready-instance");
    expect(found?.values.unhealthy).toBe(1);
    expect(found?.values.unprobed).toBe(1);
  });

  it("separates 'none enabled' from 'none ready'", () => {
    const report = evaluateReadiness(
      snapshot({
        harness: {
          enabledInstances: 0,
          readyInstances: 0,
          unhealthyInstances: 0,
          unprobedInstances: 0,
        },
      }),
    );
    expect(codes(report)).toContain("no-enabled-instance");
  });

  it("blocks on a held run, because the machine is still busy", () => {
    const report = evaluateReadiness(
      snapshot({
        capacity: { maxRuns: 2, activeLeases: 1, heldRuns: 1, occupied: 2, available: 0 },
      }),
    );
    expect(report.state).toBe("blocked");
    expect(codes(report)).toContain("held-run-unreconciled");
  });

  it("blocks when there is no complete backup at all", () => {
    const report = evaluateReadiness(
      snapshot({
        backup: { latest: null, ageMs: null, inspected: 2, probeError: null },
      }),
    );
    expect(report.state).toBe("blocked");
    expect(codes(report)).toContain("backup-never-run");
  });

  it("blocks when the backup directory cannot be read", () => {
    const report = evaluateReadiness(
      snapshot({
        backup: { latest: null, ageMs: null, inspected: 0, probeError: "ENOENT" },
      }),
    );
    expect(codes(report)).toContain("backup-failed");
    const found = report.alerts.find((entry) => entry.code === "backup-failed");
    expect(found?.values.probeError).toBe("ENOENT");
  });

  it("blocks on high disk usage", () => {
    const disk: DiskCounts = { freeBytes: 1024, totalBytes: 10_240, usedRatio: 0.9 };
    const report = evaluateReadiness(snapshot({ disk }));
    expect(report.state).toBe("blocked");
    expect(codes(report)).toContain("disk-usage-high");
  });
});

describe("evaluating a degraded reading", () => {
  it("warns on a long queue without blocking", () => {
    const report = evaluateReadiness(
      snapshot({ queue: { ...snapshot().queue, queued: 26 } }),
    );
    expect(report.state).toBe("degraded");
    expect(codes(report)).toContain("queue-backlog");
  });

  it("warns when the oldest queued item has waited too long", () => {
    const report = evaluateReadiness(
      snapshot({
        queue: {
          ...snapshot().queue,
          queued: 1,
          oldestQueuedAt: "2026-11-30T11:00:00.000Z",
          oldestQueuedAgeMs: 60 * 60_000,
        },
      }),
    );
    expect(codes(report)).toContain("oldest-queued-too-old");
  });

  it("warns when every slot is taken", () => {
    const report = evaluateReadiness(
      snapshot({
        capacity: { maxRuns: 2, activeLeases: 2, heldRuns: 0, occupied: 2, available: 0 },
      }),
    );
    expect(codes(report)).toContain("capacity-exhausted");
  });

  it("warns on expired leases that nobody reconciled", () => {
    const report = evaluateReadiness(
      snapshot({
        leases: { active: 1, expiredActive: 1, oldestExpiredAt: "2026-11-30T11:50:00.000Z" },
      }),
    );
    expect(codes(report)).toContain("expired-lease-unreconciled");
  });

  it("warns when a running run has not reported", () => {
    const report = evaluateReadiness(
      snapshot({ reports: { runsBehind: 2, latestReportAt: null, lagMs: null } }),
    );
    expect(codes(report)).toContain("report-lag");
  });

  it("warns when the backup is old but present", () => {
    const report = evaluateReadiness(
      snapshot({
        backup: {
          latest: {
            backupId: "b-0",
            completedAt: "2026-11-27T02:31:00.000Z",
            complete: true,
            issueKinds: [],
            artifactCount: 1,
          },
          ageMs: 80 * 60 * 60_000,
          inspected: 1,
          probeError: null,
        },
      }),
    );
    expect(report.state).toBe("degraded");
    expect(codes(report)).toContain("backup-stale");
  });

  it("warns when the artifact store grows past the threshold", () => {
    const report = evaluateReadiness(
      snapshot({
        artifacts: {
          readyArtifacts: 900,
          readyBytes: DEFAULT_READINESS_THRESHOLDS.artifactBytesMax + 1,
        },
      }),
    );
    expect(codes(report)).toContain("artifact-store-usage-high");
  });

  it("never reports an unknown disk as healthy-but-full", () => {
    const report = evaluateReadiness(
      snapshot({ disk: { freeBytes: null, totalBytes: null, usedRatio: null } }),
    );
    expect(codes(report)).not.toContain("disk-usage-high");
    expect(report.state).toBe("ready");
  });
});

describe("thresholds", () => {
  it("lets a caller raise a threshold and silence the alert", () => {
    const reading = snapshot({ queue: { ...snapshot().queue, queued: 30 } });
    expect(codes(evaluateReadiness(reading))).toContain("queue-backlog");
    expect(
      codes(evaluateReadiness(reading, { queueBacklog: 50 as ReadinessThresholds["queueBacklog"] })),
    ).not.toContain("queue-backlog");
  });

  it("refuses a nonsense threshold instead of silently ignoring it", () => {
    expect(() => evaluateReadiness(snapshot(), { queueBacklog: 0 })).toThrow(
      /queueBacklog/,
    );
    expect(() => evaluateReadiness(snapshot(), { queueBacklog: Number.NaN })).toThrow(
      /queueBacklog/,
    );
  });
});

/* ================================================================== */
/* 指标                                                                */
/* ================================================================== */

describe("metrics", () => {
  it("emits a HELP and TYPE pair for every metric", () => {
    const lines = metricsLines(snapshot());
    const names = lines.filter((line) => line.startsWith("# TYPE")).map((line) => line.split(" ")[2]);
    expect(names.length).toBeGreaterThan(10);
    for (const name of names) {
      expect(line(lines, `# HELP ${name} `)).toBe(true);
    }
  });

  function line(lines: string[], prefix: string): boolean {
    return lines.some((entry) => entry.startsWith(prefix));
  }

  it("omits a metric whose value is unknown, rather than writing zero", () => {
    // A `disk_used_ratio 0` on a host where statfs failed reads as "there is room",
    // which is the opposite of "we do not know".
    const lines = metricsLines(
      snapshot({ disk: { freeBytes: null, totalBytes: null, usedRatio: null } }),
    );
    expect(line(lines, "# TYPE rotaryphone_disk_used_ratio")).toBe(true);
    expect(line(lines, "rotaryphone_disk_used_ratio ")).toBe(false);
  });

  it("still writes zero for a metric that is genuinely zero", () => {
    const lines = metricsLines(snapshot());
    expect(lines).toContain("rotaryphone_runs_queued 0");
  });

  it("reports the database as 0 when it is unreachable", () => {
    const lines = metricsLines(snapshot({ database: { reachable: false, detail: "down" } }));
    expect(lines).toContain("rotaryphone_database_reachable 0");
  });

  it("turns milliseconds into seconds", () => {
    const lines = metricsLines(
      snapshot({
        reports: { runsBehind: 0, latestReportAt: "2026-11-30T11:00:00.000Z", lagMs: 3_600_000 },
      }),
    );
    expect(lines).toContain("rotaryphone_progress_age_seconds 3600");
  });

  it("ends the text body with exactly one newline", () => {
    const text = metricsText(snapshot());
    expect(text.endsWith("\n")).toBe(true);
    expect(text.endsWith("\n\n")).toBe(false);
  });

  it("carries no activity content, only numbers", () => {
    const text = metricsText(
      snapshot({
        backup: {
          latest: {
            backupId: "b-1",
            completedAt: "2026-11-30T02:31:00.000Z",
            complete: true,
            issueKinds: [],
            artifactCount: 1,
          },
          ageMs: 1000,
          inspected: 1,
          probeError: null,
        },
      }),
    );
    // No ids, no repos, no titles: Prometheus text is the wrong place for them.
    expect(text).not.toContain("b-1");
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
  });
});

/* ================================================================== */
/* 采集：真库                                                            */
/* ================================================================== */

describe("collecting from a real database", () => {
  let pool: Pool;

  beforeEach(async () => {
    pool = await freshSchema();
  });

  it("answers even before anything is registered", async () => {
    const reading = await readReadiness({
      pool,
      now: () => T0,
      backupRoot: null,
    });
    expect(reading.database.reachable).toBe(true);
    expect(reading.harness.enabledInstances).toBe(0);
    expect(reading.queue.queued).toBe(0);
    expect(reading.capacity.maxRuns).toBe(2);
    expect(reading.backup.latest).toBeNull();
  });

  it("tells 'never registered' apart from 'registered but not ready'", async () => {
    await pool.query(
      `INSERT INTO harness_instances (id, name, kind, enabled, created_by)
       VALUES (gen_random_uuid(), 'codex-primary', 'codex', true, 'alice')`,
    );
    const unprobed = await readReadiness({ pool, now: () => T0, backupRoot: null });
    expect(unprobed.harness.enabledInstances).toBe(1);
    expect(unprobed.harness.readyInstances).toBe(0);
    expect(unprobed.harness.unprobedInstances).toBe(1);

    await pool.query(
      `INSERT INTO harness_instance_health (instance_id, status, reason_code)
       SELECT id, 'unavailable', 'AUTH_MISSING' FROM harness_instances`,
    );
    const unhealthy = await readReadiness({ pool, now: () => T0, backupRoot: null });
    expect(unhealthy.harness.unhealthyInstances).toBe(1);
    expect(unhealthy.harness.unprobedInstances).toBe(0);
  });

  it("counts a held run as occupying a slot even without an active lease", async () => {
    const { orderId, projectId, runId } = await seedRun(pool);
    // No lease at all: the honest question is "is this run still holding the box".
    await pool.query("UPDATE runs SET reconcile_state = 'held', reconciled_at = now() WHERE id = $1", [
      runId,
    ]);

    const reading = await readReadiness({ pool, now: () => T0, backupRoot: null });
    expect(reading.capacity.heldRuns).toBe(1);
    expect(reading.capacity.activeLeases).toBe(0);
    expect(reading.capacity.occupied).toBe(1);
    expect(reading.capacity.available).toBe(1);

    const report = evaluateReadiness(reading);
    expect(codes(report)).toContain("held-run-unreconciled");
    expect(report.state).toBe("blocked");
    expect(projectId).toBeTruthy();
    expect(orderId).toBeTruthy();
  });

  it("does not double count a held run that still has its active lease", async () => {
    const { projectId, runId } = await seedRun(pool);
    await pool.query("UPDATE runs SET reconcile_state = 'held', reconciled_at = now() WHERE id = $1", [
      runId,
    ]);
    await pool.query(
      `INSERT INTO run_leases
         (id, project_id, run_id, instance_id, attempt, worker_id, owner_hash, fence, state, lease_until)
       SELECT gen_random_uuid(), $1, $2, instance_id, 1, 'worker-1',
              repeat('a', 64), 42, 'active', now() + interval '1 minute'
         FROM runs WHERE id = $2`,
      [projectId, runId],
    );

    const reading = await readReadiness({ pool, now: () => T0, backupRoot: null });
    expect(reading.capacity.activeLeases).toBe(1);
    expect(reading.capacity.heldRuns).toBe(0);
    expect(reading.capacity.occupied).toBe(1);
  });

  it("counts an expired lease separately from a reconciled one", async () => {
    const { projectId, runId } = await seedRun(pool);
    await pool.query(
      `INSERT INTO run_leases
         (id, project_id, run_id, instance_id, attempt, worker_id, owner_hash, fence, state,
          issued_at, lease_until)
       SELECT gen_random_uuid(), $1, $2, instance_id, 1, 'worker-1',
              repeat('a', 64), 42, 'active', now() - interval '2 minutes', now() - interval '1 minute'
         FROM runs WHERE id = $2`,
      [projectId, runId],
    );

    const reading = await readReadiness({ pool, now: () => T0, backupRoot: null });
    expect(reading.leases.active).toBe(1);
    expect(reading.leases.expiredActive).toBe(1);
    expect(reading.leases.oldestExpiredAt).not.toBeNull();
    expect(codes(evaluateReadiness(reading))).toContain("expired-lease-unreconciled");
  });

  it("sums ready artifact bytes and ignores pending ones", async () => {
    const { projectId, orderId } = await seedRun(pool);
    for (const [state, bytes, sha] of [
      ["ready", 1024, "a"],
      ["ready", 2048, "b"],
      ["pending", 9999, "c"],
    ] as const) {
      await pool.query(
        `INSERT INTO artifacts
           (id, project_id, run_id, work_order_id, actor_id, uploaded_by, source, kind,
            filename, byte_size, sha256, storage_key, state, ready_at)
         VALUES (gen_random_uuid(), $1, NULL, $2, 'alice', 'alice', 'human', 'attachment',
                 'f.bin', $3, repeat($4, 64), $5, $6, CASE WHEN $6 = 'ready' THEN now() END)`,
        [projectId, orderId, bytes, sha, `k-${sha}`, state],
      );
    }
    const reading = await readReadiness({ pool, now: () => T0, backupRoot: null });
    expect(reading.artifacts.readyArtifacts).toBe(2);
    expect(reading.artifacts.readyBytes).toBe(3072);
  });

  it("keeps answering when the database goes away mid-life", async () => {
    const broken = createPool({ searchPath: "no_such_schema", max: 1 });
    await broken.end();
    // A healthy backup ledger on purpose: this test is about the database alone.
    const healthyBackup = fakeBackupRoot([
      { name: "2026-11-30T023000", ready: true, manifest: manifest() },
    ]);
    const reading = await readReadiness({
      pool: broken,
      now: () => T0,
      backupRoot: "/backups",
      fs: healthyBackup,
    });
    expect(reading.database.reachable).toBe(false);
    expect(reading.database.detail).toBeTruthy();
    const report = evaluateReadiness(reading);
    expect(report.state).toBe("blocked");
    expect(codes(report)).toEqual(["database-unreachable"]);
  });
});

/* ------------------------------------------------------------------ */
/* 造一条 run                                                          */
/* ------------------------------------------------------------------ */

async function seedRun(
  pool: Pool,
): Promise<{ projectId: string; orderId: string; runId: string }> {
  const project = await pool.query(
    `INSERT INTO projects (id, slug, name, time_zone, created_by)
     VALUES (gen_random_uuid(), 'proj', 'P', 'UTC', 'alice') RETURNING id`,
  );
  const projectId = project.rows[0].id as string;
  await pool.query(
    `INSERT INTO project_members (project_id, member_id, role, granted_by)
     VALUES ($1, 'alice', 'owner', 'alice')`,
    [projectId],
  );

  const repository = await pool.query(
    `INSERT INTO repositories (id, project_id, name, source_ref, allowed_refs, created_by)
     VALUES (gen_random_uuid(), $1, 'repo', 'https://example.test/r.git', ARRAY['main'], 'alice')
     RETURNING id`,
    [projectId],
  );
  const repositoryId = repository.rows[0].id as string;

  const baseline = await pool.query(
    `INSERT INTO repository_baselines
       (id, project_id, repository_id, ref, sha, observed_at, observer)
     VALUES (gen_random_uuid(), $1, $2, 'main', repeat('c', 40), now(), 'alice')
     RETURNING id`,
    [projectId, repositoryId],
  );
  const baselineId = baseline.rows[0].id as string;

  const order = await pool.query(
    `INSERT INTO work_orders
       (id, project_id, number, work_order_key, type, title, goal, scope, mode, created_by)
     VALUES (gen_random_uuid(), $1, 1, 'WO-001', 'development', 'T', 'G', 'S', 'agent', 'alice')
     RETURNING id`,
    [projectId],
  );
  const orderId = order.rows[0].id as string;

  const instance = await pool.query(
    `INSERT INTO harness_instances (id, name, kind, enabled, created_by)
     VALUES (gen_random_uuid(), 'codex-primary', 'codex', true, 'alice')
     RETURNING id`,
  );
  const instanceId = instance.rows[0].id as string;

  await pool.query(
    `INSERT INTO harness_instance_versions (instance_id, version, config, capabilities, frozen_by)
     VALUES ($1, 1, '{}'::jsonb, '{}'::jsonb, 'alice')`,
    [instanceId],
  );

  const feature = await pool.query(
    `INSERT INTO features (id, project_id, number, feature_key, title, owner_id, created_by)
     VALUES (gen_random_uuid(), $1, 1, 'FEAT-001', 'F', 'alice', 'alice') RETURNING id`,
    [projectId],
  );
  const featureId = feature.rows[0].id as string;

  const pkg = await pool.query(
    `INSERT INTO task_packages (id, project_id, feature_id, kind, state, revision, created_by)
     VALUES (gen_random_uuid(), $1, $2, 'delivery', 'published', 1, 'alice') RETURNING id`,
    [projectId, featureId],
  );
  const packageId = pkg.rows[0].id as string;

  const publication = await pool.query(
    `INSERT INTO package_publications
       (id, project_id, package_id, feature_id, kind, revision, sha256, snapshot,
        policy_version, published_by)
     VALUES (gen_random_uuid(), $1, $2, $3, 'delivery', 1, repeat('d', 64), '{}'::jsonb,
             1, 'alice')
     RETURNING revision`,
    [projectId, packageId, featureId],
  );
  const revision = publication.rows[0].revision as number;

  const run = await pool.query(
    `INSERT INTO runs
       (id, project_id, work_order_id, package_id, publication_revision, publication_sha256,
        generation, order_version, state, baseline_repository_id, baseline_ref, baseline_sha,
        instance_id, instance_config_version, spec, spec_hash, enqueued_by)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, repeat('d', 64), 1, 1, 'claimed',
             $5, 'main', repeat('c', 40), $6, 1, '{}'::jsonb, repeat('e', 64), 'alice')
     RETURNING id`,
    [projectId, orderId, packageId, revision, repositoryId, instanceId],
  );

  void baselineId;
  return { projectId, orderId, runId: run.rows[0].id as string };
}

/* ================================================================== */
/* 备份读数                                                            */
/* ================================================================== */

describe("reading the backup ledger", () => {
  async function backupOnly(fs: ReturnType<typeof fakeBackupRoot>): Promise<BackupStatus> {
    const reading = await readReadiness({
      pool: { query: async () => ({ rows: [{}] }) } as never,
      now: () => T0,
      backupRoot: "/backups",
      fs,
    });
    return reading.backup;
  }

  it("only trusts a directory that carries the published marker", async () => {
    const status = await backupOnly(
      fakeBackupRoot([
        { name: "b-2026-11-30", ready: true, manifest: manifest({ backupId: "b-2026-11-30" }) },
        { name: "b-2026-11-29", ready: false, manifest: manifest({ backupId: "b-2026-11-29" }) },
      ]),
    );
    expect(status.latest?.backupId).toBe("b-2026-11-30");
    expect(status.inspected).toBe(1);
  });

  it("skips an incomplete backup and keeps looking older", async () => {
    const status = await backupOnly(
      fakeBackupRoot([
        {
          name: "2026-11-30T023000",
          ready: true,
          manifest: manifest({
            backupId: "2026-11-30T023000",
            complete: false,
            issues: [{ kind: "missing-object" }],
          }),
        },
        {
          name: "2026-11-29T023000",
          ready: true,
          manifest: manifest({
            backupId: "2026-11-29T023000",
            completedAt: "2026-11-29T02:31:00.000Z",
          }),
        },
      ]),
    );
    expect(status.latest?.backupId).toBe("2026-11-29T023000");
    expect(status.inspected).toBe(2);
  });

  it("reports the age of the newest complete backup", async () => {
    const status = await backupOnly(
      fakeBackupRoot([
        { name: "b-1", ready: true, manifest: manifest({ completedAt: "2026-11-30T02:31:00.000Z" }) },
      ]),
    );
    expect(status.ageMs).toBe(T0.getTime() - Date.parse("2026-11-30T02:31:00.000Z"));
  });

  it("treats an unreadable backup root as unknown, not as 'no backups'", async () => {
    const status = await backupOnly(fakeBackupRoot([], "readdir"));
    expect(status.latest).toBeNull();
    expect(status.probeError).toBe("ENOENT");
  });

  it("survives a corrupt manifest by moving on", async () => {
    const fs = {
      async readdir() {
        return ["b-bad", "b-good"];
      },
      async readFile(path: string) {
        if (path.endsWith(BACKUP_READY_MARKER)) return "";
        if (path.includes("b-bad")) return "{not json";
        return JSON.stringify(manifest({ backupId: "b-good" }));
      },
    };
    const status = await backupOnly(fs);
    expect(status.latest?.backupId).toBe("b-good");
  });

  it("stops after the inspection cap instead of scanning a year of history", async () => {
    const entries: FakeEntry[] = [];
    for (let index = 0; index < MAX_BACKUPS_INSPECTED + 5; index += 1) {
      entries.push({
        name: `b-${String(index).padStart(3, "0")}`,
        ready: true,
        manifest: manifest({ backupId: `b-${index}`, complete: false }),
      });
    }
    const status = await backupOnly(fakeBackupRoot(entries));
    expect(status.inspected).toBe(MAX_BACKUPS_INSPECTED);
    expect(status.latest).toBeNull();
  });

  it("says 'never ran' when there is no backup root at all", async () => {
    const reading = await readReadiness({
      pool: { query: async () => ({ rows: [{}] }) } as never,
      now: () => T0,
      backupRoot: null,
    });
    expect(reading.backup.latest).toBeNull();
    expect(reading.backup.probeError).toBeNull();
    expect(codes(evaluateReadiness(reading))).toContain("backup-never-run");
  });
});

/* ================================================================== */
/* 磁盘                                                                */
/* ================================================================== */

describe("the disk probe", () => {
  it("is not run when no probe is configured, and reports unknown", async () => {
    const reading = await readReadiness({
      pool: { query: async () => ({ rows: [{}] }) } as never,
      now: () => T0,
      backupRoot: null,
    });
    expect(reading.disk.usedRatio).toBeNull();
  });

  it("turns a throwing probe into unknown rather than an exception", async () => {
    const reading = await readReadiness({
      pool: { query: async () => ({ rows: [{}] }) } as never,
      now: () => T0,
      backupRoot: null,
      diskPath: "/artifacts",
      disk: {
        async probe() {
          throw new Error("statfs failed");
        },
      },
    });
    expect(reading.disk.usedRatio).toBeNull();
  });

  it("computes the used ratio from free and total", async () => {
    const reading = await readReadiness({
      pool: { query: async () => ({ rows: [{}] }) } as never,
      now: () => T0,
      backupRoot: null,
      diskPath: "/artifacts",
      disk: {
        async probe() {
          return { freeBytes: 250, totalBytes: 1000 };
        },
      },
    });
    expect(reading.disk.usedRatio).toBeCloseTo(0.75, 6);
  });
});

/* ================================================================== */
/* 一次调用                                                            */
/* ================================================================== */

describe("checkReadiness", () => {
  it("gives back both halves in one call", async () => {
    const report = await checkReadiness({
      pool: { query: async () => ({ rows: [{}] }) } as never,
      now: () => T0,
      backupRoot: null,
    });
    expect(report.state).toBe("blocked");
    expect(report.snapshot.observedAt).toBe(T0.toISOString());
    expect(report.alerts.length).toBeGreaterThan(0);
  });

  it("refuses a clock that is not a clock", async () => {
    await expect(
      checkReadiness({
        pool: { query: async () => ({ rows: [{}] }) } as never,
        now: () => new Date("not a time"),
        backupRoot: null,
      }),
    ).rejects.toThrow(/时刻/);
  });
});

/* ================================================================== */
/* 配置文件                                                            */
/* ================================================================== */

interface AlertDoc {
  version?: number;
  thresholds?: Record<string, number>;
  alerts?: Array<{
    code?: string;
    severity?: string;
    summary?: string;
    runbook?: string;
    source?: string;
  }>;
}

describe("alerts.yml", () => {
  const doc = YAML.parse(readFileSync(ALERTS_FILE, "utf8")) as AlertDoc;

  it("declares a version", () => {
    expect(doc.version).toBe(1);
  });

  it("declares every alert code the code knows about, and no others", () => {
    const declared = (doc.alerts ?? []).map((entry) => entry.code).sort();
    expect(declared).toEqual([...ALERT_CODES].sort());
  });

  it("gives every alert a severity from the vocabulary, a summary and a runbook", () => {
    for (const entry of doc.alerts ?? []) {
      expect(ALERT_SEVERITIES, entry.code).toContain(entry.severity);
      expect((entry.summary ?? "").length, entry.code).toBeGreaterThan(4);
      // A runbook is the difference between "we know" and "we can act".
      expect((entry.runbook ?? "").length, entry.code).toBeGreaterThan(20);
      expect(entry.source, entry.code).toMatch(/^ops\.readiness\./);
    }
  });

  it("keeps its thresholds in step with the code defaults", () => {
    const thresholds = doc.thresholds ?? {};
    const expected: Record<string, number> = {
      queue_backlog: DEFAULT_READINESS_THRESHOLDS.queueBacklog,
      oldest_queued_seconds: DEFAULT_READINESS_THRESHOLDS.oldestQueuedMs / 1000,
      report_lag_seconds: DEFAULT_READINESS_THRESHOLDS.reportLagMs / 1000,
      backup_max_age_seconds: DEFAULT_READINESS_THRESHOLDS.backupMaxAgeMs / 1000,
      disk_used_ratio: DEFAULT_READINESS_THRESHOLDS.diskUsedRatioMax,
      artifact_bytes: DEFAULT_READINESS_THRESHOLDS.artifactBytesMax,
    };
    expect(thresholds).toEqual(expected);
  });

  it("marks a critical alert for every condition that stops the system working", () => {
    const critical = new Set(
      (doc.alerts ?? []).filter((entry) => entry.severity === "critical").map((entry) => entry.code),
    );
    for (const code of [
      "database-unreachable",
      "no-enabled-instance",
      "no-ready-instance",
      "held-run-unreconciled",
      "disk-usage-high",
      "backup-never-run",
      "backup-failed",
    ]) {
      expect(critical.has(code), code).toBe(true);
    }
  });

  it("carries no credential-shaped keys", () => {
    const source = readFileSync(ALERTS_FILE, "utf8");
    // The same rule RP-G09 and RP-H01 enforce on stored config.
    expect(source).not.toMatch(/"(api_?key|access_?key|secret|password|passwd|token|authorization|private_?key|credentials?)"\s*:/i);
    expect(source).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY/);
  });

  it("does not carry activity content: no project ids, no repository urls", () => {
    const source = readFileSync(ALERTS_FILE, "utf8");
    expect(source).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/);
    expect(source).not.toMatch(/https?:\/\/(?!example\.test)/);
  });
});

/* ================================================================== */
/* 定时器                                                              */
/* ================================================================== */

describe("backup.timer", () => {
  const source = readFileSync(TIMER_FILE, "utf8");

  function section(name: string): string {
    const start = source.indexOf(`[${name}]`);
    expect(start, `no [${name}] section`).toBeGreaterThanOrEqual(0);
    const rest = source.slice(start + name.length + 2);
    const next = rest.indexOf("\n[");
    return next === -1 ? rest : rest.slice(0, next);
  }

  function directive(sectionName: string, key: string): string | null {
    const body = section(sectionName);
    const match = new RegExp(`^${key}=(.*)$`, "m").exec(body);
    return match === null ? null : (match[1] ?? "").trim();
  }

  it("has the three sections a timer needs", () => {
    expect(source).toMatch(/\[Unit\]/);
    expect(source).toMatch(/\[Timer\]/);
    expect(source).toMatch(/\[Install\]/);
  });

  it("runs daily, off the hour", () => {
    const calendar = directive("Timer", "OnCalendar");
    expect(calendar).toBe("*-*-* 02:30:00");
    expect(calendar).not.toMatch(/^@daily$/);
  });

  it("catches up after downtime instead of skipping a night", () => {
    expect(directive("Timer", "Persistent")).toBe("true");
  });

  it("spreads the start so a fleet does not hit storage at one second", () => {
    expect(Number(directive("Timer", "RandomizedDelaySec"))).toBeGreaterThan(0);
  });

  it("is wanted by timers.target", () => {
    expect(directive("Install", "WantedBy")).toBe("timers.target");
  });

  it("drives a plain unit whose name matches the timer, so a second start is impossible", () => {
    // systemd will not start a unit that is already active. That is the whole of
    // the "two backups never overlap" guarantee; a template or transient unit
    // would lose it, and a hand-rolled flock would only reimplement it worse.
    const wanted = directive("Timer", "Unit") ?? "rotaryphone-backup.service";
    expect(wanted).toMatch(/^[a-z0-9][a-z0-9-]*\.service$/);
    expect(source).not.toMatch(/^Unit=.*@/m);
    expect(source).not.toMatch(/Type=oneshot.*RemainAfterExit/);
  });

  it("names the script it is expected to drive", () => {
    // The unit body lives on the host (see infra/deploy.md); this records which
    // program it must run, so a rename of O01's script shows up here.
    expect(source).toMatch(/create-backup\.sh/);
  });

  it("does not schedule two backups in the same window", () => {
    // `<day> <time>` — exactly two fields. A second `OnCalendar=` would mean two
    // runs a day and the 36h "stale" threshold would no longer match the schedule.
    expect(source.match(/^OnCalendar=/gm)?.length ?? 0).toBe(1);
    const fields = (directive("Timer", "OnCalendar") ?? "").split(/\s+/).filter(Boolean);
    expect(fields.length).toBe(2);
    expect(fields[1]).toMatch(/^\d{2}:\d{2}:\d{2}$/);
  });
});
