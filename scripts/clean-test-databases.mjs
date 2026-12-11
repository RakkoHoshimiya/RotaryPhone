#!/usr/bin/env node
/**
 * 清掉测试留下的 schema 与数据库。
 *
 * 为什么需要它：每个票证用例都建一个独立 schema 跑 39 份迁移，跑完各自 `pool.end()`
 * 但大部分**没有 DROP**（drop 要在 afterAll 里写，很多人写漏）。一次全量跑 152 个文件
 * 能留几百个；一年多下来这台库上攒了 16,000+ 个 `rp_*` schema。
 *
 * 后果不是「磁盘占点地方」——`information_schema` 与 `pg_indexes` 是**跨全库的视图**，
 * 任何一次 `WHERE table_name = 'x'` 都要扫遍所有 schema。实测 `pg_indexes` 单次
 * 3.4 秒、`information_schema.columns` 更慢，本该 20ms 的断言直接被拖过超时，
 * 于是「产品坏了」和「库太脏」在日志里长得一模一样。
 *
 * 用法：
 *
 *     node scripts/clean-test-databases.mjs --dry-run     # 先看会删什么
 *     node scripts/clean-test-databases.mjs               # 真删
 *     node scripts/clean-test-databases.mjs --keep-hours 24   # 保留 24 小时内建的（排查中）
 *
 * 只删两类，别的一概不碰：
 *   - schema 名匹配 `^rp_[a-z0-9]+_\d+_\d+$`（票证与联调用的命名，`rp_<tag>_<pid>_<n>`）
 *   - 数据库名匹配 `^rp_(o02|o01)_` （备份恢复单会建独立库）
 *
 * 「别的一概不碰」是硬的：正则里带了 PID 段，手工建的 `rp_手动测试` 之类不会被误删。
 */

import { createPool } from "../apps/api/src/db/pool.ts";

const SCHEMA_PATTERN = /^rp_[a-z0-9_]*?_(?:\d+_\d+|order_\d+|probe_?[a-z]*_\d+|probe_\d+)$/;
// 前缀之后只允许安全字符。原来只校验前缀，一个名字里带双引号的库就能把
// `DROP DATABASE "…"` 拼成任意 SQL。
const DATABASE_PATTERN = /^rp_(?:o01|o02)_[a-z0-9_]+$/;

function parseArgs(argv) {
  const options = { dryRun: false, keepHours: 0 };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--keep-hours") {
      const value = Number(argv[index + 1]);
      if (!Number.isFinite(value) || value < 0) {
        throw new Error("--keep-hours 需要一个非负数字");
      }
      options.keepHours = value;
      index += 1;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else {
      throw new Error(`认不出的参数：${arg}`);
    }
  }
  return options;
}

/**
 * 判断一个 schema 是不是「旧到可以删」。
 *
 * pg_namespace 没有创建时间。这里用该 schema 里**最新的**对象修改时间近似：
 * 全是刚建的说明有进程正在用它，删了会把正在跑的测试打断。
 *
 * 拿不到任何对象时间时按「旧」处理——空 schema 本来就该清掉。
 */
async function newestActivity(pool, schema) {
  const { rows } = await pool.query(
    // `pg_relation_filepath` 返回形如 `base/16384/16400`。原来取的是
    // `split_part(…, '/', 1)`，那恒为字符串 `'base'` —— 等于每次都去读整个
    // `$PGDATA/base` 目录的修改时间，于是只要库里有任何活动，`--keep-hours`
    // 就会把所有非空 schema 都判成「活跃」并跳过清理。
    // `missing_ok = true` 让刚建好、还没落盘的对象不报错。
    `SELECT max(greatest(
              COALESCE(pg_stat_file(pg_relation_filepath(c.oid), true).modification, to_timestamp(0)),
              to_timestamp(0)
            )) AS newest
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1`,
    [schema],
  );
  const newest = rows[0]?.newest;
  return newest instanceof Date ? newest : null;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help === true) {
    process.stdout.write(
      "用法：node scripts/clean-test-databases.mjs [--dry-run] [--keep-hours N]\n",
    );
    return 0;
  }

  const pool = createPool({ max: 2 });
  try {
    const { rows: schemas } = await pool.query(
      "SELECT nspname FROM pg_namespace WHERE nspname LIKE 'rp\\_%' ORDER BY nspname",
    );
    const candidates = schemas
      .map((row) => row.nspname)
      .filter((name) => SCHEMA_PATTERN.test(name));

    const cutoff = options.keepHours > 0 ? Date.now() - options.keepHours * 3_600_000 : 0;
    const doomed = [];
    for (const name of candidates) {
      if (cutoff > 0) {
        const newest = await newestActivity(pool, name);
        if (newest !== null && newest.getTime() > cutoff) continue;
      }
      doomed.push(name);
    }

    process.stdout.write(
      `匹配 ${candidates.length} 个测试 schema，其中 ${doomed.length} 个待删` +
        (options.keepHours > 0 ? `（保留 ${options.keepHours} 小时内活动过的）` : "") +
        "\n",
    );

    if (options.dryRun) {
      for (const name of doomed.slice(0, 40)) process.stdout.write(`  会删 ${name}\n`);
      if (doomed.length > 40) process.stdout.write(`  ……还有 ${doomed.length - 40} 个\n`);
    } else {
      // 分批：一条 DROP 语句带几百个名字会把解析器压住，也让失败时难以定位。
      const BATCH = 50;
      let dropped = 0;
      for (let index = 0; index < doomed.length; index += BATCH) {
        const batch = doomed.slice(index, index + BATCH);
        try {
          await pool.query(`DROP SCHEMA ${batch.map((name) => `"${name}"`).join(", ")} CASCADE`);
          dropped += batch.length;
        } catch {
          // 整批失败时逐个来：某个 schema 被别的连接锁住不该连累同批的其他。
          for (const name of batch) {
            try {
              await pool.query(`DROP SCHEMA "${name}" CASCADE`);
              dropped += 1;
            } catch {
              // 删不掉就留着——下一次再来。这里不打印，避免上千行噪音。
            }
          }
        }
        process.stdout.write(`  已删 ${Math.min(index + BATCH, doomed.length)}/${doomed.length}\n`);
      }
      process.stdout.write(`共删除 ${dropped} 个 schema\n`);
    }

    const { rows: databases } = await pool.query(
      "SELECT datname FROM pg_database WHERE datname LIKE 'rp\\_%' ORDER BY datname",
    );
    const databasesToDrop = databases
      .map((row) => row.datname)
      .filter((name) => DATABASE_PATTERN.test(name));

    if (databasesToDrop.length === 0) {
      process.stdout.write("没有待删的测试数据库\n");
    } else if (options.dryRun) {
      for (const name of databasesToDrop) process.stdout.write(`  会删数据库 ${name}\n`);
    } else {
      // DROP DATABASE 不能在事务里，也不能删当前连着的那个；WITH (FORCE) 断开残留连接。
      let dropped = 0;
      for (const name of databasesToDrop) {
        try {
          // 标识符里的双引号要成对才能安全嵌进带引号的标识符。
          await pool.query(`DROP DATABASE IF EXISTS "${name.replaceAll('"', '""')}" WITH (FORCE)`);
          dropped += 1;
        } catch {
          process.stdout.write(`  跳过 ${name}（还有连接或权限不足）\n`);
        }
      }
      // 只数真正删掉的：旧版按「打算删」的数量报，跳过一条也照报全删。
      process.stdout.write(`共删除 ${dropped} 个测试数据库\n`);
    }

    return 0;
  } finally {
    await pool.end();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
