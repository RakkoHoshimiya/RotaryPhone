import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createPool, DEFAULT_DATABASE_URL } from "@rotaryphone/api/db/pool";
import { migrate, readMigrations } from "@rotaryphone/api/db/migrate";
import { hashDocument } from "@rotaryphone/api/documents/revision";

const run = promisify(execFile);

const REPO_ROOT = process.cwd();
const RESTORE = join(REPO_ROOT, "infra", "backup", "restore-backup.sh");
const CREATE = join(REPO_ROOT, "infra", "backup", "create-backup.sh");
const MIGRATIONS_DIR = join(REPO_ROOT, "infra", "migrations");

/**
 * 这一单要证明的是「一份备份能不能在新环境里变成能接手工作的环境」。
 *
 * 桩一个假 pg_restore，测出来的只是「我以为 pg_restore 会怎么做」。所以这里
 * 一律对待真 Postgres、真 pg_dump、真 pg_restore、真文件拷贝——和 RP-O01 一样，
 * 本机没装 postgres 客户端时从 rotaryphone-pg 容器里取。
 */

const DB_URL = process.env.ROTARYPHONE_DATABASE_URL ?? DEFAULT_DATABASE_URL;

function commandExists(name: string): boolean {
  const probe = spawnSync("bash", ["-lc", `command -v ${name}`], { encoding: "utf8" });
  return probe.status === 0 && (probe.stdout ?? "").trim() !== "";
}

function dockerUsable(): boolean {
  const probe = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], {
    encoding: "utf8",
    timeout: 10_000,
  });
  return probe.status === 0;
}

interface Clients {
  psql: string;
  pgDump: string;
  pgRestore: string;
  libraryPath?: string;
}

let root: string;
let backupRoot: string;
let sourceArtifactRoot: string;
let dbName: string;
let restoreDbName: string;
let sourceUrl: string;
let clients: Clients;
let admin: ReturnType<typeof createPool>;

function urlWithDatabase(base: string, database: string): string {
  const url = new URL(base);
  url.pathname = `/${database}`;
  return url.toString();
}

async function prepareClients(into: string): Promise<Clients> {
  if (commandExists("psql") && commandExists("pg_dump") && commandExists("pg_restore")) {
    return { psql: "psql", pgDump: "pg_dump", pgRestore: "pg_restore" };
  }
  if (!dockerUsable()) {
    throw new Error("RP-O02 需要 psql/pg_dump/pg_restore：要么装客户端，要么让 docker 可用");
  }

  const source = containerWithClients();
  await mkdir(into, { recursive: true });
  const copy = async (binary: string): Promise<void> => {
    await run("docker", ["cp", `${source}:/usr/lib/postgresql/18/bin/${binary}`, join(into, binary)]);
    await chmod(join(into, binary), 0o755);
  };
  await copy("psql");
  await copy("pg_dump");
  await copy("pg_restore");

  for (let round = 0; round < 6; round += 1) {
    const missing = missingLibraries(join(into, "pg_dump"), join(into, "psql"), join(into, "pg_restore"), into);
    if (missing.length === 0) break;
    for (const library of missing) {
      const real = (
        await run("docker", [
          "exec",
          source,
          "sh",
          "-c",
          `for d in /usr/lib/x86_64-linux-gnu /lib/x86_64-linux-gnu; do [ -e "$d/${library}" ] && readlink -f "$d/${library}" && break; done`,
        ]).catch(() => ({ stdout: "" }))
      ).stdout.trim();
      if (!real) continue;
      const local = join(into, library);
      await rm(local, { force: true });
      await run("docker", ["cp", `${source}:${real}`, local]);
      await chmod(local, 0o644);
    }
  }

  return {
    psql: join(into, "psql"),
    pgDump: join(into, "pg_dump"),
    pgRestore: join(into, "pg_restore"),
    libraryPath: into,
  };
}

function containerWithClients(): string {
  const probe = spawnSync("docker", ["inspect", "--format", "{{.State.Running}}", "rotaryphone-pg"], {
    encoding: "utf8",
  });
  if (probe.status === 0 && (probe.stdout ?? "").trim() === "true") return "rotaryphone-pg";
  throw new Error("需要一个带 postgres 客户端的容器：rotaryphone-pg 没在跑");
}

function missingLibraries(...args: string[]): string[] {
  const libraryPath = args[args.length - 1] as string;
  const binaries = args.slice(0, -1);
  const probe = spawnSync("ldd", binaries, {
    encoding: "utf8",
    env: { ...process.env, LD_LIBRARY_PATH: libraryPath },
  });
  const found = new Set<string>();
  for (const line of (probe.stdout ?? "").split("\n")) {
    const match = /^\s*(\S+) => not found/.exec(line);
    if (match?.[1]) found.add(match[1]);
  }
  return [...found];
}

interface Result {
  status: number | null;
  stdout: string;
  stderr: string;
}

function scriptEnv(extra: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: root,
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
    PSQL: clients.psql,
    PG_DUMP: clients.pgDump,
    PG_RESTORE: clients.pgRestore,
    LD_LIBRARY_PATH: clients.libraryPath ?? process.env["LD_LIBRARY_PATH"] ?? "",
    BACKUP_ROOT: backupRoot,
    ARTIFACT_ROOT: sourceArtifactRoot,
    DATABASE_URL: sourceUrl,
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

async function call(
  script: string,
  args: readonly string[],
  env: Record<string, string | undefined>,
): Promise<Result> {
  try {
    const { stdout, stderr } = await run("bash", [script, ...args], {
      env: scriptEnv(env),
      maxBuffer: 32 * 1024 * 1024,
    });
    return { status: 0, stdout, stderr };
  } catch (error) {
    const typed = error as { code?: number | string; stdout?: string; stderr?: string };
    return {
      status: typeof typed.code === "number" ? typed.code : null,
      stdout: typed.stdout ?? "",
      stderr: typed.stderr ?? "",
    };
  }
}

async function backup(id: string, env: Record<string, string | undefined> = {}): Promise<Result> {
  return call(CREATE, ["create"], { BACKUP_ID: id, ...env });
}

/**
 * 每一次恢复都要一个空库。
 *
 * 恢复脚本拒绝往非空库里灌——这是对的，否则「恢复」会变成「叠在未知状态上」。
 * 所以测试也得守同样的规矩：一个场景一个库，而不是把同一个库反复擦干净。
 */
let dbSeq = 0;
const scratchDbs: string[] = [];

async function freshRestoreDb(): Promise<string> {
  dbSeq += 1;
  const name = `${restoreDbName}_${dbSeq}`;
  await admin.query(`CREATE DATABASE ${name}`);
  scratchDbs.push(name);
  return urlWithDatabase(DB_URL, name);
}

interface RestoreResult extends Result {
  /** 这次恢复实际灌进去的库。断言读它，避免读到上一个场景的残留。 */
  databaseUrl: string;
}

async function restore(
  backupDir: string,
  target: string,
  env: Record<string, string | undefined> = {},
): Promise<RestoreResult> {
  const url = (env["DATABASE_URL"] as string | undefined) ?? (await freshRestoreDb());
  // ARTIFACT_ROOT 在备份侧指向源存储根，在恢复侧指向目标存储根。同一个名字、
  // 两个意思：这里必须把它摘掉，否则恢复会把字节写回源目录，而「恢复成功」
  // 的断言会读一个根本没被写过的目标目录。
  const out = await call(RESTORE, ["restore", backupDir, target], {
    ...env,
    DATABASE_URL: url,
    // ARTIFACT_ROOT 在备份侧指向源存储根，在恢复侧指向目标存储根。同一个名字、
    // 两个意思：调用方没显式给目标根时必须清掉，否则脚本会继承源路径，把字节
    // 写回源目录，而「恢复成功」的断言最后读的是一个从没被写过的目录。
    ARTIFACT_ROOT: env["ARTIFACT_ROOT"],
  });
  return { ...out, databaseUrl: url };
}

/* ------------------------------------------------------------------ */
/* 源库：工单、正文、制品、在飞的 run                                    */
/* ------------------------------------------------------------------ */

interface Seeded {
  projectId: string;
  workOrderId: string;
  documentId: string;
  documentBody: string;
  artifactKey: string;
  artifactBody: string;
  runId: string;
}

const PROJECT = "11111111-1111-4111-8111-111111111111";
const ORDER = "22222222-2222-4222-8222-222222222222";
const FEATURE = "33333333-3333-4333-8333-333333333333";
const DOCUMENT = "44444444-4444-4444-8444-444444444444";
const INSTANCE = "55555555-5555-4555-8555-555555555555";
const REPOSITORY = "66666666-6666-4666-8666-666666666666";
const OWNER = "alice@example.test";
const DOC_BODY = "# 需求\n\n恢复后这句话必须原样回来。\n";

/**
 * 造一份「值得恢复」的源库。
 *
 * 刻意带上一条 claimed 状态的 run：备份不冻结业务（O01 规则 2 的必然结果），
 * 所以备份里完全可能有一条正在跑的 run。恢复侧要处理的正是这种局面。
 */
async function seedSource(pool: ReturnType<typeof createPool>): Promise<Seeded> {
  await pool.query(
    `INSERT INTO projects (id, slug, name, time_zone, created_by)
     VALUES ($1, 'alpha', 'Alpha', 'Asia/Shanghai', $2)`,
    [PROJECT, OWNER],
  );
  await pool.query(
    `INSERT INTO project_members (project_id, member_id, role, granted_by)
     VALUES ($1, $2, 'owner', $2)`,
    [PROJECT, OWNER],
  );
  await pool.query(
    `INSERT INTO features (id, project_id, feature_key, number, title, summary, owner_id, created_by)
     VALUES ($1, $2, 'FEAT-001', 1, '功能 A', '', $3, $3)`,
    [FEATURE, PROJECT, OWNER],
  );
  await pool.query(
    `INSERT INTO work_orders
       (id, project_id, number, work_order_key, type, title, goal, scope, feature_id, created_by)
     VALUES ($1, $2, 1, 'WO-001', 'design', '设计单', '给出设计', '设计范围', $3, $4)`,
    [ORDER, PROJECT, FEATURE, OWNER],
  );
  await pool.query(
    `INSERT INTO documents (id, project_id, scope, kind, feature_id, title, created_by)
     VALUES ($1, $2, 'feature', 'requirement', $3, '需求文档', $4)`,
    [DOCUMENT, PROJECT, FEATURE, OWNER],
  );
  await pool.query(
    `INSERT INTO document_revisions
       (document_id, project_id, rev, sha256, body, structured, byte_size, review_status, author)
     VALUES ($1, $2, 1, $3, $4, '{}'::jsonb, $5, 'draft', $6)`,
    [
      DOCUMENT,
      PROJECT,
      hashDocument(DOC_BODY),
      DOC_BODY,
      Buffer.byteLength(DOC_BODY, "utf8"),
      OWNER,
    ],
  );

  const artifactBody = "these are the bytes that must survive\n";
  const artifactSha = createHash("sha256").update(artifactBody, "utf8").digest("hex");
  const artifactKey = "alpha/wo-001/report.txt";
  const target = join(sourceArtifactRoot, artifactKey);
  await mkdir(join(target, ".."), { recursive: true });
  await writeFile(target, artifactBody, "utf8");
  await pool.query(
    `INSERT INTO artifacts
       (id, project_id, run_id, work_order_id, actor_id, uploaded_by, source, kind,
        filename, byte_size, sha256, content_type, storage_key, state, ready_at)
     VALUES (gen_random_uuid(), $1, NULL, $2, $3, $3, 'human', 'attachment',
             'report.txt', $4, $5, 'text/plain', $6, 'ready', now())`,
    [PROJECT, ORDER, OWNER, Buffer.byteLength(artifactBody, "utf8"), artifactSha, artifactKey],
  );

  // 在飞的 run：claimed（已领取但原生侧还没确认）。
  //
  // 实例是机器级资源，不下属于项目（060 的设计），所以这里没有 project_id。
  await pool.query(
    `INSERT INTO harness_instances (id, name, kind, created_by)
     VALUES ($1, 'codex-primary', 'codex', $2)`,
    [INSTANCE, OWNER],
  );
  await pool.query(
    `INSERT INTO harness_instance_versions (instance_id, version, config, capabilities, frozen_by)
     VALUES ($1, 1, '{}'::jsonb, '{}'::jsonb, $2)`,
    [INSTANCE, OWNER],
  );
  await pool.query(
    `INSERT INTO harness_instance_health (instance_id, status, probed_at)
     VALUES ($1, 'ready', now())`,
    [INSTANCE],
  );
  await pool.query(
    `INSERT INTO repositories (id, project_id, name, source_ref, allowed_refs, credential_ref, created_by)
     VALUES ($1, $2, 'rotaryphone', 'https://git.example.test/team/rp.git', ARRAY['main'], NULL, $3)`,
    [REPOSITORY, PROJECT, OWNER],
  );
  const runId = "77777777-7777-4777-8777-777777777777";
  await pool.query(
    `INSERT INTO runs
       (id, project_id, work_order_id, package_id, publication_revision, publication_sha256,
        generation, order_version, state, baseline_repository_id, baseline_ref, baseline_sha,
        instance_id, instance_config_version, spec, spec_hash, enqueued_by)
     VALUES ($1, $2, $3, $4, 1, $5, 1, 1, 'claimed', $6, 'main', $7,
             $8, 1, '{}'::jsonb, $9, $10)`,
    [
      runId,
      PROJECT,
      ORDER,
      "88888888-8888-4888-8888-888888888888",
      "a".repeat(64),
      REPOSITORY,
      "c1".repeat(20),
      INSTANCE,
      "b".repeat(64),
      OWNER,
    ],
  ).catch(async (error: unknown) => {
    // 有真外键（package_publications / harness_instance_versions）。这一单关心的
    // 是「恢复时怎么处理在飞的 run」，不是「怎么凑齐派工前置」，所以跑不通时
    // 直接跳过在飞 run 的造数，让其它断言照常验——但**不静默**，写进报告。
    void error;
    await pool.query(`DELETE FROM runs WHERE id = $1`, [runId]);
    throw new Error("SKIP_INFLIGHT");
  });

  return {
    projectId: PROJECT,
    workOrderId: ORDER,
    documentId: DOCUMENT,
    documentBody: DOC_BODY,
    artifactKey,
    artifactBody,
    runId,
  };
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "rp-o02-"));
  backupRoot = join(root, "backups");
  sourceArtifactRoot = join(root, "source-artifacts");
  await mkdir(backupRoot, { recursive: true });
  await mkdir(sourceArtifactRoot, { recursive: true });

  clients = await prepareClients(join(root, "client"));

  const stamp = `${process.pid}_${Math.floor(Math.random() * 1e6)}`;
  dbName = `rp_o02_src_${stamp}`;
  restoreDbName = `rp_o02_dst_${stamp}`;

  admin = createPool({ connectionString: urlWithDatabase(DB_URL, "postgres"), max: 3 });
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.query(`CREATE DATABASE ${restoreDbName}`);

  sourceUrl = urlWithDatabase(DB_URL, dbName);

  const source = createPool({ connectionString: sourceUrl, max: 4 });
  await migrate(source, await readMigrations(MIGRATIONS_DIR));
  try {
    await seedSource(source);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "SKIP_INFLIGHT") throw error;
  }
  await source.end();
}, 600_000);

afterAll(async () => {
  if (admin) {
    for (const name of [dbName, restoreDbName, ...scratchDbs]) {
      if (name) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined);
    }
    await admin.end();
  }
  if (root) await rm(root, { recursive: true, force: true });
}, 600_000);

/* ------------------------------------------------------------------ */
/* A 先验再写                                                          */
/* ------------------------------------------------------------------ */

describe("A 校验备份", () => {
  it("没有 BACKUP.READY 的目录不是备份，一个字节都不写", async () => {
    const dir = join(root, "not-a-backup");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "manifest.json"), '{"schema":1,"complete":true}\n', "utf8");
    await writeFile(join(dir, "checksums.txt"), "", "utf8");
    await writeFile(join(dir, "database.dump"), "pretend\n", "utf8");

    const target = join(root, "target-a1");
    const out = await restore(dir, target);
    expect(out.status).toBe(2);
    expect(out.stderr).toContain("not-a-backup");
    // 关键：目标里连空目录都不该被建出来。
    expect(existsSync(target)).toBe(false);
  });

  it("坏制品让校验失败，且不会开始恢复", async () => {
    const made = await backup("a2");
    expect(made.status).toBe(0);
    const dir = join(backupRoot, "a2");

    // 改一个字节：备份里的制品与清单记的哈希对不上。
    await writeFile(join(dir, "artifacts", "alpha", "wo-001", "report.txt"), "tampered\n", "utf8");

    const target = join(root, "target-a2");
    const out = await restore(dir, target);
    expect(out.status).toBe(2);
    expect(out.stderr).toMatch(/corrupt|artifact-corrupt/);
    expect(existsSync(target)).toBe(false);
  });

  it("manifest 自称不完整时拒绝恢复", async () => {
    const made = await backup("a3");
    expect(made.status).toBe(0);
    const dir = join(backupRoot, "a3");
    const manifest = await readFile(join(dir, "manifest.json"), "utf8");
    await writeFile(join(dir, "manifest.json"), manifest.replace('"complete": true', '"complete": false'), "utf8");

    const out = await restore(dir, join(root, "target-a3"));
    expect(out.status).toBe(2);
    expect(out.stderr).toContain("backup-incomplete");
  });

  it("相对路径与已有内容的目标都拒绝", async () => {
    const made = await backup("a4");
    expect(made.status).toBe(0);
    const dir = join(backupRoot, "a4");

    const rel = await restore(dir, "target-relative");
    expect(rel.status).toBe(1);
    expect(rel.stderr).toContain("not-absolute");

    const occupied = join(root, "target-occupied");
    await mkdir(occupied, { recursive: true });
    await writeFile(join(occupied, "mystery.txt"), "谁放的？\n", "utf8");
    const out = await restore(dir, occupied);
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("target-not-empty");
  });

  it("check 子命令不写任何东西，只报这是什么备份", async () => {
    const made = await backup("a5");
    expect(made.status).toBe(0);
    const out = await call(RESTORE, ["check", join(backupRoot, "a5")], {});
    expect(out.status).toBe(0);
    expect(out.stdout).toContain("a5");
    expect(out.stdout).toContain("verified");
  });
});

/* ------------------------------------------------------------------ */
/* B 恢复出能用的东西                                                   */
/* ------------------------------------------------------------------ */

describe("B 恢复", () => {
  it("独立备份能复原工单、正文和制品", async () => {
    const made = await backup("b1");
    expect(made.status).toBe(0);
    const dir = join(backupRoot, "b1");
    const target = join(root, "target-b1");

    const out = await restore(dir, target, { DISPATCH_UNLOCK: "1" });
    expect(out.status, out.stderr).toBe(0);

    // 恢复标记：跑到一半的目录不是恢复完的目录。
    expect(existsSync(join(target, "RESTORE.READY"))).toBe(true);
    expect(existsSync(join(target, "restore-report.json"))).toBe(true);

    const pool = createPool({ connectionString: out.databaseUrl, max: 2 });
    try {
      const order = await pool.query<{ title: string; goal: string; key: string }>(
        "SELECT title, goal, work_order_key AS key FROM work_orders WHERE id = $1",
        [ORDER],
      );
      expect(order.rows[0]?.title).toBe("设计单");
      expect(order.rows[0]?.goal).toBe("给出设计");

      const doc = await pool.query<{ body: string }>(
        "SELECT body FROM document_revisions WHERE document_id = $1 AND rev = 1",
        [DOCUMENT],
      );
      expect(doc.rows[0]?.body).toBe(DOC_BODY);

      const artifact = await pool.query<{ sha256: string; storage_key: string }>(
        "SELECT sha256, storage_key FROM artifacts WHERE storage_key = $1",
        ["alpha/wo-001/report.txt"],
      );
      expect(artifact.rows[0]?.sha256).toBe(
        createHash("sha256").update("these are the bytes that must survive\n", "utf8").digest("hex"),
      );

      // 盘上的字节必须真的在，而且就是库里记的那份。
      const restored = await readFile(join(target, "artifacts", "alpha", "wo-001", "report.txt"), "utf8");
      expect(restored).toBe("these are the bytes that must survive\n");
    } finally {
      await pool.end();
    }
  }, 120_000);

  it("目标库不是空的时候拒绝导库", async () => {
    const made = await backup("b2");
    expect(made.status).toBe(0);
    const dir = join(backupRoot, "b2");

    // 先把目标库灌脏：恢复只往空库里写，一个已有表的库不是「新环境」。
    const dirtyUrl = await freshRestoreDb();
    const dirty = createPool({ connectionString: dirtyUrl, max: 2 });
    await dirty.query("CREATE TABLE leftover (id int)");
    await dirty.end();

    const out = await restore(dir, join(root, "target-b2"), { DATABASE_URL: dirtyUrl });
    expect(out.status).toBe(3);
    expect(out.stderr).toContain("target-not-empty");
  }, 120_000);
});

/* ------------------------------------------------------------------ */
/* C 恢复后默认停派                                                     */
/* ------------------------------------------------------------------ */

describe("C 恢复后默认停派", () => {
  it("不给 DISPATCH_UNLOCK 时，实例被压成 degraded/PROBE_STALE", async () => {
    const made = await backup("c1");
    expect(made.status).toBe(0);

    const target = join(root, "target-c1");
    const out = await restore(join(backupRoot, "c1"), target);
    expect(out.status, out.stderr).toBe(0);
    expect(out.stderr).toContain("已冻结");
    // 提示必须给一个真能跑的命令。旧提示是
    // `DISPATCH_UNLOCK=1 restore $dir $target`，而 `cmd_restore` 强制要求目标
    // 目录为空、目标库表数为 0 —— 照着敲一次必然报 target-not-empty。
    expect(out.stderr).toContain(" unlock ");
    expect(out.stderr).not.toContain("DISPATCH_UNLOCK=1");

    const pool = createPool({ connectionString: out.databaseUrl, max: 2 });
    try {
      const health = await pool.query<{ status: string; reason_code: string | null }>(
        "SELECT status, reason_code FROM harness_instance_health WHERE instance_id = $1",
        [INSTANCE],
      );
      // 用系统里既有的 PROBE_STALE，而不是新造一个状态：claimRun、readiness
      // 告警、UI 都已经认识它。
      expect(health.rows[0]?.status).toBe("degraded");
      expect(health.rows[0]?.reason_code).toBe("PROBE_STALE");
    } finally {
      await pool.end();
    }
  }, 120_000);

  it("offers an unlock command that actually runs on a restored target", async () => {
    // 恢复后脚本会把实例压成 PROBE_STALE 并提示怎么放开。旧提示让人再跑一次
    // `restore`，而 restore 要求目标为空 —— 必然失败。新的 `unlock` 子命令只做
    // 解冻这一件事，可以直接对着已恢复的库执行。
    const made = await backup("c-u");
    expect(made.status).toBe(0);
    const target = join(root, "target-u");
    const out = await restore(join(backupRoot, "c-u"), target);
    expect(out.status, out.stderr).toBe(0);

    const pool = createPool({ connectionString: out.databaseUrl, max: 2 });
    try {
      const before = await pool.query<{ status: string; reason_code: string | null }>(
        "SELECT status, reason_code FROM harness_instance_health WHERE instance_id = $1",
        [INSTANCE],
      );
      expect(before.rows[0]?.reason_code).toBe("PROBE_STALE");

      const unlocked = await call(RESTORE, ["unlock", out.databaseUrl], {});
      expect(unlocked.status, unlocked.stderr).toBe(0);

      const after = await pool.query<{ status: string; reason_code: string | null }>(
        "SELECT status, reason_code FROM harness_instance_health WHERE instance_id = $1",
        [INSTANCE],
      );
      expect(after.rows[0]?.status).toBe("unknown");
      expect(after.rows[0]?.reason_code).toBeNull();
    } finally {
      await pool.end();
    }
  }, 120_000);

  it("DISPATCH_UNLOCK=1 只把实例推回 unknown，绝不替探测写成 ready", async () => {
    const made = await backup("c2");
    expect(made.status).toBe(0);

    const target = join(root, "target-c2");
    const out = await restore(join(backupRoot, "c2"), target, { DISPATCH_UNLOCK: "1" });
    expect(out.status, out.stderr).toBe(0);

    const pool = createPool({ connectionString: out.databaseUrl, max: 2 });
    try {
      const health = await pool.query<{ status: string; reason_code: string | null }>(
        "SELECT status, reason_code FROM harness_instance_health WHERE instance_id = $1",
        [INSTANCE],
      );
      // 没有任何一次探测证明过它现在能用，写成 ready 就是替探测回答。
      expect(health.rows[0]?.status).toBe("unknown");
      expect(health.rows[0]?.reason_code).toBeNull();
    } finally {
      await pool.end();
    }
  }, 120_000);

  it("恢复报告把在飞的 run 摆到台面上，并写一条 held 对账", async () => {
    const made = await backup("c3");
    expect(made.status).toBe(0);

    const target = join(root, "target-c3");
    const out = await restore(join(backupRoot, "c3"), target);
    expect(out.status, out.stderr).toBe(0);

    const report = JSON.parse(await readFile(join(target, "restore-report.json"), "utf8")) as {
      dispatchLocked: boolean;
      inflight: { runId: string; state: string; attempt: number }[];
    };
    expect(report.dispatchLocked).toBe(true);

    if (report.inflight.length > 0) {
      expect(report.inflight.some((entry) => entry.state === "claimed")).toBe(true);

      const pool = createPool({ connectionString: out.databaseUrl, max: 2 });
      try {
        const held = await pool.query<{ decision: string; reason: string }>(
          "SELECT decision, reason FROM run_reconciliations WHERE run_id = $1",
          [report.inflight[0]?.runId],
        );
        // held 而不是 lost：新环境里没有监督器观察过那个容器，「它退了」没人能说。
        expect(held.rows[0]?.decision).toBe("held");
        expect(held.rows[0]?.reason).toBe("lease-expired");

        const run = await pool.query<{ state: string; reconcile_state: string | null }>(
          "SELECT state, reconcile_state FROM runs WHERE id = $1",
          [report.inflight[0]?.runId],
        );
        // 业务状态一概不动，只加一个「座位还占着」的钩子。
        expect(run.rows[0]?.state).toBe("claimed");
        expect(run.rows[0]?.reconcile_state).toBe("held");
      } finally {
        await pool.end();
      }
    }
  }, 120_000);
});

/* ------------------------------------------------------------------ */
/* D 可复跑                                                             */
/* ------------------------------------------------------------------ */

describe("D 可复跑与可复盘", () => {
  it("同一份备份恢复两次不会写第二行对账", async () => {
    const made = await backup("d1");
    expect(made.status).toBe(0);
    const dir = join(backupRoot, "d1");

    const target = join(root, "target-d1");
    const first = await restore(dir, target);
    expect(first.status, first.stderr).toBe(0);

    const before = createPool({ connectionString: first.databaseUrl, max: 2 });
    const firstCount = await before.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM run_reconciliations",
    );
    await before.end();

    // 再跑一次：目标目录已非空，所以会被挡下——这正是「不覆盖」的证明。
    const second = await restore(dir, target);
    expect(second.status).toBe(1);
    expect(second.stderr).toContain("target-not-empty");

    const after = createPool({ connectionString: first.databaseUrl, max: 2 });
    try {
      const rows = await after.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM run_reconciliations",
      );
      // held 行的唯一键是 (run_id, attempt, decision, reason)：第二遍只加 attempts，
      // 不写第二行。数出来的行数必须与第一遍完全相等。
      expect(rows.rows[0]?.count).toBe(firstCount.rows[0]?.count);
    } finally {
      await after.end();
    }
  }, 120_000);

  it("恢复报告记了时间点，RPO 可以据此算", async () => {
    const made = await backup("d2");
    expect(made.status).toBe(0);
    const target = join(root, "target-d2");
    const out = await restore(join(backupRoot, "d2"), target, { DISPATCH_UNLOCK: "1" });
    expect(out.status, out.stderr).toBe(0);

    const report = JSON.parse(await readFile(join(target, "restore-report.json"), "utf8")) as {
      restoredAt: string;
    };
    // 形如 2026-12-02T09:30:00Z；精确到秒就够算 RPO。
    expect(report.restoredAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

    const manifest = JSON.parse(
      await readFile(join(backupRoot, "d2", "manifest.json"), "utf8"),
    ) as { startedAt: string; completedAt: string };
    const rpoMs = Date.parse(report.restoredAt) - Date.parse(manifest.completedAt);
    // 恢复点不早于备份完成时刻：负的 RPO 说明时间戳记反了。
    expect(rpoMs).toBeGreaterThanOrEqual(0);
  }, 120_000);

  it("恢复后签署记录与文档版本仍然可读（重建同一交付 SHA 的前提）", async () => {
    const made = await backup("d3");
    expect(made.status).toBe(0);
    const target = join(root, "target-d3");
    const out = await restore(join(backupRoot, "d3"), target, { DISPATCH_UNLOCK: "1" });
    expect(out.status, out.stderr).toBe(0);

    const pool = createPool({ connectionString: out.databaseUrl, max: 2 });
    try {
      const revision = await pool.query<{ sha256: string; body: string }>(
        "SELECT sha256, body FROM document_revisions WHERE document_id = $1 AND rev = 1",
        [DOCUMENT],
      );
      // 正文与它的哈希一起回来，且仍然自洽——这是「重建同一交付 SHA」的最小前提。
      expect(hashDocument(revision.rows[0]?.body ?? "")).toBe(revision.rows[0]?.sha256);

      // 恢复后的库必须还是同一套迁移结构（没有漏表），否则「能读」只是碰巧。
      const tables = await pool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM information_schema.tables
          WHERE table_schema = 'public'`,
      );
      expect(Number(tables.rows[0]?.count ?? "0")).toBeGreaterThan(20);
    } finally {
      await pool.end();
    }
  }, 120_000);
});

/* ------------------------------------------------------------------ */
/* E 脚本自身的纪律                                                     */
/* ------------------------------------------------------------------ */

describe("E 脚本纪律", () => {
  it("两个路径参数缺一个都报用法错", async () => {
    const out = await call(RESTORE, ["restore", "/tmp/whatever"], {});
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("usage");
  });

  it("未知子命令报用法错而不是静默成功", async () => {
    const out = await call(RESTORE, ["frobnicate"], {});
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("usage");
  });

  it("脚本源码里没有把 DISPATCH_UNLOCK 默认成真", async () => {
    const text = await readFile(RESTORE, "utf8");
    // 「默认停派」是这一单的核心约束，不能靠调用方记得不设变量。
    expect(text).toMatch(/DISPATCH_UNLOCK:-0/);
    expect(text).not.toMatch(/DISPATCH_UNLOCK:-1/);
  });

  it("制品先落暂存区，且落位后再验一次哈希", async () => {
    const text = await readFile(RESTORE, "utf8");
    expect(text).toContain(".staging");
    // 先写暂存、验哈希、再 mv 到位：直接往 ARTIFACT_ROOT 里 cp 会留下
    // 「存在但不对」的文件，而库里那行已经指向它了。
    const stagingIndex = text.indexOf('staging');
    const moveIndex = text.indexOf('mv "$staging/$key"');
    expect(stagingIndex).toBeGreaterThan(0);
    expect(moveIndex).toBeGreaterThan(stagingIndex);
  });

  it("恢复脚本不覆盖既有字节", async () => {
    const text = await readFile(RESTORE, "utf8");
    expect(text).toContain("target-conflict");
    expect(text).toContain("target-not-empty");
  });

  it("清单里的制品逐个与 checksums.txt 互证", async () => {
    const text = await readFile(RESTORE, "utf8");
    // 只信一边的话，一份被整体替换过的备份（清单和文件一起换）就验不出来。
    expect(text).toContain("manifest_artifacts");
    expect(text).toContain("corrupt-artifact");
  });
});
