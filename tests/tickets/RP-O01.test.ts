import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createPool, DEFAULT_DATABASE_URL } from "@rotaryphone/api/db/pool";
import { migrate, readMigrations } from "@rotaryphone/api/db/migrate";

const run = promisify(execFile);

const REPO_ROOT = process.cwd();
const SCRIPT = join(REPO_ROOT, "infra", "backup", "create-backup.sh");
const MIGRATIONS_DIR = join(REPO_ROOT, "infra", "migrations");

/**
 * 这一单要证明的是「备份这件事本身对不对」，而备份的定义里就写着
 * 「pg_dump 与制品清单必须来自同一个快照」。桩一个假 pg_dump，测的就只是
 * 「我以为 pg_dump 会怎么做」。所以这里一律对待真 Postgres、真 psql、
 * 真 pg_dump、真文件拷贝。
 *
 * 本机没有装 postgres 客户端也没关系：容器里有，就用同一台机器上的
 * rotaryphone-pg 镜像起一次性的 psql/pg_dump。这两种来源产出的字节是同一种
 * 东西，脚本本身不知道也不该知道区别——它只从 PSQL / PG_DUMP 环境变量里取命令。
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
  viaDocker: boolean;
}

let root: string;
let artifactRoot: string;
let backupRoot: string;
let dbName: string;
let appUrl: string;
let clients: Clients & { libraryPath?: string };
let admin: ReturnType<typeof createPool>;
let pool: ReturnType<typeof createPool>;

function urlWithDatabase(base: string, database: string): string {
  const url = new URL(base);
  url.pathname = `/${database}`;
  return url.toString();
}

/**
 * 取一对能用的 psql / pg_dump。
 *
 * 这台机器上没装 postgres 客户端（仓库的测试库跑在容器里），所以最省事的做法
 * 不是让每个开发者先 apt install，而是把容器里的客户端连同它缺的那几个共享库
 * 一起取到临时目录。取出来的东西和装在宿主上的 pg_dump 是同一种字节，脚本本身
 * 不知道也不该知道区别——它只从 PSQL / PG_DUMP 环境变量里取命令。
 *
 * 宿主上本来就有客户端时直接用，不碰容器。
 */
async function prepareClients(into: string): Promise<Clients & { libraryPath?: string }> {
  if (commandExists("psql") && commandExists("pg_dump")) {
    return { psql: "psql", pgDump: "pg_dump", viaDocker: false };
  }
  if (!dockerUsable()) {
    throw new Error(
      "RP-O01 需要 psql/pg_dump：要么装 postgres 客户端，要么让 docker 可用（本仓库的测试库就跑在容器里）",
    );
  }

  const source = containerWithClients();
  await mkdir(into, { recursive: true });

  const copy = async (remote: string, local: string): Promise<void> => {
    await run("docker", ["cp", `${source}:${remote}`, local]);
  };
  await copy("/usr/lib/postgresql/18/bin/psql", join(into, "psql"));
  await copy("/usr/lib/postgresql/18/bin/pg_dump", join(into, "pg_dump"));
  await chmod(join(into, "psql"), 0o755);
  await chmod(join(into, "pg_dump"), 0o755);

  // 查出还缺哪些共享库，逐个从容器里补齐。宿主机已有的（libc、libm）不动：
  // 把另一份 libc 塞进 LD_LIBRARY_PATH 比缺库更容易出怪事。
  for (let round = 0; round < 6; round += 1) {
    const missing = await missingLibraries(join(into, "pg_dump"), join(into, "psql"), into);
    if (missing.length === 0) break;
    for (const library of missing) {
      // 容器里的 libpq.so.5 是符号链接，直接 docker cp 会给宿主留一个指向自己的环。
      // 所以先问出真实路径再拷内容，本地仍用 soname 命名——动态链接器按 soname 找。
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
      await copy(real, local);
      await chmod(local, 0o644);
    }
  }

  return { psql: join(into, "psql"), pgDump: join(into, "pg_dump"), viaDocker: true, libraryPath: into };
}

function containerWithClients(): string {
  const probe = spawnSync("docker", ["inspect", "--format", "{{.State.Running}}", "rotaryphone-pg"], {
    encoding: "utf8",
  });
  if (probe.status === 0 && (probe.stdout ?? "").trim() === "true") return "rotaryphone-pg";

  const created = spawnSync("docker", ["run", "-d", "--rm", "--entrypoint", "sh", "postgres:18", "-c", "sleep 600"], {
    encoding: "utf8",
  });
  if (created.status !== 0) throw new Error("起不来一个临时的 postgres 容器来取客户端");
  const id = (created.stdout ?? "").trim();
  process.on("exit", () => {
    spawnSync("docker", ["rm", "-f", id], { encoding: "utf8" });
  });
  return id;
}

function missingLibraries(pgDump: string, psql: string, libraryPath: string): string[] {
  const probe = spawnSync("ldd", [pgDump, psql], {
    encoding: "utf8",
    env: { ...process.env, LD_LIBRARY_PATH: libraryPath },
  });
  const found = new Set<string>();
  for (const line of (probe.stdout ?? "").split("\n")) {
    const match = /^\s*(\S+) => not found/.exec(line);
    if (match?.[1]) found.add(match[1]);
    const direct = /^\s*(\S+): cannot open shared object file/.exec(line);
    if (direct?.[1]) found.add(direct[1]);
    const soname = /^\s*(\S+)\.so/.exec(line);
    if (soname && line.includes("cannot open")) found.add(`${soname[1]}.so`);
  }
  return [...found];
}

interface ScriptResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

async function backup(
  command: "create" | "verify" | "list",
  extraArgs: readonly string[] = [],
  env: Record<string, string | undefined> = {},
): Promise<ScriptResult> {
  const fullEnv: Record<string, string> = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: root,
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
    PSQL: clients.psql,
    PG_DUMP: clients.pgDump,
    LD_LIBRARY_PATH: clients.libraryPath ?? process.env["LD_LIBRARY_PATH"] ?? "",
    BACKUP_ROOT: backupRoot,
    ARTIFACT_ROOT: artifactRoot,
    DATABASE_URL: appUrl,
  };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete fullEnv[key];
    else fullEnv[key] = value;
  }
  try {
    const { stdout, stderr } = await run("bash", [SCRIPT, command, ...extraArgs], {
      env: fullEnv,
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

interface Seeded {
  projectId: string;
  workOrderId: string;
}

async function seed(): Promise<Seeded> {
  const projectId = "11111111-1111-4111-8111-111111111111";
  const workOrderId = "22222222-2222-4222-8222-222222222222";
  await pool.query(
    `INSERT INTO projects (id, slug, name, time_zone, created_by)
     VALUES ($1, 'p1', '项目一', 'UTC', 'alice@example.test')`,
    [projectId],
  );
  await pool.query(
    `INSERT INTO work_orders
       (id, project_id, number, work_order_key, type, title, goal, scope, mode, created_by)
     VALUES ($1, $2, 1, 'WO-001', 'design', '标题', '目标', '范围', 'manual', 'alice@example.test')`,
    [workOrderId, projectId],
  );
  return { projectId, workOrderId };
}

interface ArtifactSpec {
  key: string;
  body: string;
  /** 写进库里的 sha；不给则用真实字节的 sha。 */
  sha?: string;
  bytes?: number;
}

async function putArtifact(
  seeded: Seeded,
  spec: ArtifactSpec,
): Promise<{ id: string; sha: string }> {
  const { createHash } = await import("node:crypto");
  const realSha = createHash("sha256").update(spec.body, "utf8").digest("hex");
  const realBytes = Buffer.byteLength(spec.body, "utf8");
  const id = randomUUID();
  const target = join(artifactRoot, spec.key);
  await mkdir(join(target, ".."), { recursive: true });
  await writeFile(target, spec.body, "utf8");
  await pool.query(
    `INSERT INTO artifacts
       (id, project_id, run_id, work_order_id, actor_id, uploaded_by, source, kind,
        filename, byte_size, sha256, content_type, storage_key, state, ready_at)
     VALUES ($1, $2, NULL, $3, 'alice@example.test', 'alice@example.test', 'human',
             'attachment', $4, $5, $6, 'text/plain', $7, 'ready', now())`,
    [
      id,
      seeded.projectId,
      seeded.workOrderId,
      spec.key.split("/").pop() ?? "file.txt",
      spec.bytes ?? realBytes,
      spec.sha ?? realSha,
      spec.key,
    ],
  );
  return { id, sha: spec.sha ?? realSha };
}

async function manifestOf(dir: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
}

async function freshBackupRoot(name: string): Promise<string> {
  const path = join(root, name);
  await mkdir(path, { recursive: true });
  return path;
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "rp-o01-"));
  artifactRoot = join(root, "artifacts");
  backupRoot = join(root, "backups");
  await mkdir(artifactRoot, { recursive: true });
  await mkdir(backupRoot, { recursive: true });

  clients = await prepareClients(join(root, "client"));

  // 自己一个库。备份要 pg_dump 整个 database，若与其它用例共用，导出的就是
  // 几十个 rp_xxx schema 的联合体——那既慢又会让人误以为备份「包含了一切」。
  dbName = `rp_o01_${process.pid}_${Math.floor(Math.random() * 1e6)}`;
  admin = createPool({ connectionString: urlWithDatabase(DB_URL, "postgres"), max: 2 });
  await admin.query(`CREATE DATABASE ${dbName}`);
  appUrl = urlWithDatabase(DB_URL, dbName);

  pool = createPool({ connectionString: appUrl, max: 4 });
  await migrate(pool, await readMigrations(MIGRATIONS_DIR));
  const seeded = await seed();
  await putArtifact(seeded, { key: "p1/r1/aaa.txt", body: "hello-bundle" });
  await putArtifact(seeded, { key: "p1/r1/bbb.txt", body: "report-bytes" });
}, 120_000);

afterAll(async () => {
  if (pool) await pool.end();
  if (admin && dbName) {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => undefined);
    await admin.end();
  }
  if (root) await rm(root, { recursive: true, force: true });
  // 收尾会 DROP 整个库：在负载高的机器上（整批套件并行时）30 秒的默认钩子超时
  // 不够用，超时会被记成「文件失败」，而实际上每条用例都过了。
}, 180_000);

describe("the vocabulary", () => {
  it("0 means done, and every failure has its own number", async () => {
    const ok = await backup("create", [], { BACKUP_ID: "v-ok" });
    expect(ok.status).toBe(0);

    const locked = await mkdir(join(backupRoot, ".freeze.lock")).catch(() => undefined);
    void locked;
    const busy = await backup("create", [], { BACKUP_ID: "v-locked" });
    expect(busy.status).toBe(2);
    expect(busy.stderr).toContain("backup-in-progress");
    await rm(join(backupRoot, ".freeze.lock"), { recursive: true, force: true });

    const noEnv = await backup("create", [], { ARTIFACT_ROOT: undefined });
    expect(noEnv.status).toBe(1);
    expect(noEnv.stderr).toContain("ARTIFACT_ROOT");
  }, 60_000);

  it("rejects a backup id that could escape the backup root", async () => {
    const out = await backup("create", [], { BACKUP_ID: "../escape" });
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("invalid-backup-id");
  }, 60_000);
});

describe("a complete backup", () => {
  let dir: string;

  beforeAll(async () => {
    backupRoot = await freshBackupRoot("complete");
    const out = await backup("create", [], { BACKUP_ID: "full" });
    expect(out.status).toBe(0);
    dir = join(backupRoot, "full");
  }, 60_000);

  it("publishes only after everything checked out", async () => {
    expect(existsSync(join(dir, "BACKUP.READY"))).toBe(true);
    const manifest = await manifestOf(dir);
    expect(manifest["complete"]).toBe(true);
    expect(manifest["schema"]).toBe(1);
  });

  it("carries the dump, the artifact bytes and the checksums", async () => {
    expect((await stat(join(dir, "database.dump"))).size).toBeGreaterThan(0);
    expect(await readFile(join(dir, "artifacts/p1/r1/aaa.txt"), "utf8")).toBe("hello-bundle");
    expect(await readFile(join(dir, "artifacts/p1/r1/bbb.txt"), "utf8")).toBe("report-bytes");
    const sums = await readFile(join(dir, "checksums.txt"), "utf8");
    expect(sums).toContain("artifacts/p1/r1/aaa.txt");
    expect(sums).toContain("database.dump");
  });

  it("records which instant it took, and that the listing came from the same one", async () => {
    const manifest = await manifestOf(dir);
    const watermark = manifest["watermark"] as Record<string, unknown>;
    expect(typeof watermark["snapshot"]).toBe("string");
    expect((watermark["snapshot"] as string).length).toBeGreaterThan(0);
    expect(watermark["readyArtifacts"]).toBe(manifest["artifactCount"]);
    expect(watermark["readyBytes"]).toBe(24);
  });

  it("says who must re-provision credentials, and what it does not carry", async () => {
    const manifest = await manifestOf(dir);
    const deps = manifest["externalDependencies"] as Array<Record<string, unknown>>;
    const roles = deps.map((dep) => dep["role"]);
    expect(roles).toContain("database");
    expect(roles).toContain("artifact-bytes");
    expect(roles).toContain("baseline-objects");
    // 凭据责任人没给就是「未指定」——这一栏空着是事实，不是错误。
    expect(manifest["credentialOwner"]).toBe("未指定");
    expect(manifest["issues"]).toEqual([]);
  });

  it("verifies clean, and lists itself", async () => {
    const verified = await backup("verify", [dir]);
    expect(verified.status).toBe(0);
    expect(verified.stdout).toContain("verified:");

    const listed = await backup("list");
    expect(listed.status).toBe(0);
    expect(listed.stdout).toContain("full");
  });
});

describe("a corrupt backup is detectable", () => {
  it("reports the exact file whose bytes changed", async () => {
    backupRoot = await freshBackupRoot("corrupt");
    expect((await backup("create", [], { BACKUP_ID: "bad" })).status).toBe(0);
    const dir = join(backupRoot, "bad");
    const target = join(dir, "artifacts/p1/r1/aaa.txt");
    await writeFile(target, "hello-bundlX", "utf8");

    const out = await backup("verify", [dir]);
    expect(out.status).toBe(5);
    expect(out.stderr).toContain("corrupt: artifacts/p1/r1/aaa.txt");
  }, 60_000);

  it("refuses a directory that was never published", async () => {
    backupRoot = await freshBackupRoot("notabackup");
    const dir = join(backupRoot, "half");
    await mkdir(dir, { recursive: true });
    const out = await backup("verify", [dir]);
    expect(out.status).toBe(4);
    expect(out.stderr).toContain("not-a-backup");
  });
});

describe("a missing object is not a success", () => {
  it("leaves no BACKUP.READY and keeps the previous copy intact", async () => {
    backupRoot = await freshBackupRoot("missing");
    expect((await backup("create", [], { BACKUP_ID: "good" })).status).toBe(0);

    const doomed = await putArtifact(
      { projectId: "11111111-1111-4111-8111-111111111111", workOrderId: "22222222-2222-4222-8222-222222222222" },
      { key: "p1/r1/ghost.txt", body: "will vanish" },
    );
    await rm(join(artifactRoot, "p1/r1/ghost.txt"));

    const out = await backup("create", [], { BACKUP_ID: "gone" });
    expect(out.status).toBe(4);
    expect(out.stderr).toContain("backup-incomplete");

    expect(existsSync(join(backupRoot, "gone"))).toBe(false);
    expect(existsSync(join(backupRoot, ".tmp", "gone", "BACKUP.READY"))).toBe(false);
    const manifest = await manifestOf(join(backupRoot, ".tmp", "gone"));
    expect(manifest["complete"]).toBe(false);
    const issues = manifest["issues"] as Array<Record<string, unknown>>;
    expect(issues.some((issue) => issue["kind"] === "missing-object")).toBe(true);

    // 上一份仍然可用——失败不能把能退回去的那份弄坏。
    expect((await backup("verify", [join(backupRoot, "good")])).status).toBe(0);

    await pool.query("DELETE FROM artifacts WHERE id = $1", [doomed.id]);
  }, 90_000);
});

describe("a wrong hash in the database is caught before copying", () => {
  it("refuses the object rather than copying bad bytes into the backup", async () => {
    backupRoot = await freshBackupRoot("badhash");
    const seeded = {
      projectId: "11111111-1111-4111-8111-111111111111",
      workOrderId: "22222222-2222-4222-8222-222222222222",
    };
    const liar = await putArtifact(seeded, {
      key: "p1/r1/liar.txt",
      body: "real bytes",
      sha: "0".repeat(64),
    });

    const out = await backup("create", [], { BACKUP_ID: "hash" });
    expect(out.status).toBe(4);
    const manifest = await manifestOf(join(backupRoot, ".tmp", "hash"));
    const issues = manifest["issues"] as Array<Record<string, unknown>>;
    const mismatch = issues.find((issue) => issue["kind"] === "hash-mismatch");
    expect(mismatch?.["target"]).toBe("p1/r1/liar.txt");
    expect(existsSync(join(backupRoot, ".tmp", "hash", "artifacts/p1/r1/liar.txt"))).toBe(false);

    await pool.query("DELETE FROM artifacts WHERE id = $1", [liar.id]);
  }, 60_000);

  it("refuses a storage key that is not a plain relative path", async () => {
    backupRoot = await freshBackupRoot("escape");
    const seeded = {
      projectId: "11111111-1111-4111-8111-111111111111",
      workOrderId: "22222222-2222-4222-8222-222222222222",
    };
    // 库约束只挡得住 `..` 与绝对路径；带空格、带引号这类键照样写得进去
    // （它们对 shell、对 tar、对 rsync 都有别的含义）。库里出现这种键本身就是
    // 别的环节的缺陷，但备份这一侧不能顺着它把怪字符带进自己的目录树。
    const evil = await putArtifact(seeded, { key: "p1/r1/bad key;rm -rf.txt", body: "nope" });
    const out = await backup("create", [], { BACKUP_ID: "esc" });
    expect(out.status).toBe(4);
    const manifest = await manifestOf(join(backupRoot, ".tmp", "esc"));
    const issues = manifest["issues"] as Array<Record<string, unknown>>;
    expect(issues.some((issue) => issue["kind"] === "unusable-key")).toBe(true);
    await pool.query("DELETE FROM artifacts WHERE id = $1", [evil.id]);
  }, 60_000);
});

describe("a database failure is not a success either", () => {
  it("exits with the dump code and publishes nothing", async () => {
    backupRoot = await freshBackupRoot("dbfail");
    const out = await backup("create", [], {
      BACKUP_ID: "dbfail",
      DATABASE_URL: urlWithDatabase(DB_URL, "rp_o01_no_such_database"),
    });
    expect(out.status).toBe(3);
    expect(out.stderr).toContain("database-export-failed");
    expect(existsSync(join(backupRoot, "dbfail"))).toBe(false);
  }, 60_000);
});

describe("old backups are only touched after the new one lands", () => {
  it("keeps the number the operator asked for, newest first", async () => {
    backupRoot = await freshBackupRoot("keep");
    expect((await backup("create", [], { BACKUP_ID: "one", KEEP: "2" })).status).toBe(0);
    expect((await backup("create", [], { BACKUP_ID: "two", KEEP: "2" })).status).toBe(0);
    expect((await backup("create", [], { BACKUP_ID: "three", KEEP: "2" })).status).toBe(0);

    const listed = (await backup("list")).stdout.trim().split("\n").filter(Boolean);
    expect(listed).toHaveLength(2);
    expect(listed.some((line) => line.endsWith("/three"))).toBe(true);
    expect(listed.some((line) => line.endsWith("/two"))).toBe(true);
    expect(listed.some((line) => line.endsWith("/one"))).toBe(false);
  }, 120_000);

  it("treats KEEP below two as two, because one is not a backup", async () => {
    backupRoot = await freshBackupRoot("keep1");
    const first = await backup("create", [], { BACKUP_ID: "a", KEEP: "1" });
    expect(first.status).toBe(0);
    expect(first.stderr).toContain("KEEP=1");
    expect((await backup("create", [], { BACKUP_ID: "b", KEEP: "1" })).status).toBe(0);
    const listed = (await backup("list")).stdout.trim().split("\n").filter(Boolean);
    expect(listed).toHaveLength(2);
  }, 90_000);
});

describe("the lock", () => {
  it("lets exactly one backup run at a time", async () => {
    backupRoot = await freshBackupRoot("lock");
    const [first, second] = await Promise.all([
      backup("create", [], { BACKUP_ID: "p1" }),
      backup("create", [], { BACKUP_ID: "p2" }),
    ]);
    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([0, 2]);
    // 先结束的那个必须把锁还回去，否则下一次备份永远起不来。
    expect((await backup("create", [], { BACKUP_ID: "p3" })).status).toBe(0);
  }, 120_000);
});
