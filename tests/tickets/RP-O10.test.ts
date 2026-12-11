// @vitest-environment node
/**
 * RP-O10 · 索引卫生与热路径
 *
 * 两件事：删掉完全重复的索引，补上高频巡检缺的部分索引。
 *
 * 重复索引不是「多一个也无妨」：PostgreSQL 不会因为两个索引定义相同就合并，
 * 实测过 —— 一个 UNIQUE 加一个手写 CREATE INDEX，两条 indexdef 一模一样，库照样
 * 都建。代价是每次写入维护两棵 B-tree、每次 VACUUM 扫两遍，读收益为零。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { join } from "node:path";
import type { Pool } from "pg";

import { migrate, readMigrations } from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";

const MIGRATIONS_DIR = join(process.cwd(), "infra", "migrations");
const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-O10 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let counter = 0;

async function freshSchema(): Promise<{ pool: Pool; schema: string }> {
  const schema = `rp_o10_${process.pid}_${counter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max: 4 });
  await migrate(pool, await readMigrations(MIGRATIONS_DIR));
  return { pool, schema };
}

/**
 * 两个索引「同形」的判据：同一张表、同样的列序列**含排序方向**、同样的谓词。
 *
 * 只比列名是不够的 —— 主键 `(a, b)` 与手写 `(a, b)` 会撞车，但
 * `requested_at DESC` 与 `requested_at` 是两种不同的索引，`WHERE x` 与无谓词
 * 也不是一回事。判太宽会把正常设计报成缺陷。
 */
function shapeOf(indexdef: string): string | null {
  const cols = /\(([^)]*)\)/.exec(indexdef);
  if (cols === null) return null;
  const where = /WHERE\s+(.+)$/i.exec(indexdef);
  const normalisedCols = cols[1]!.replace(/\s+/g, " ").trim().toLowerCase();
  const predicate = where === null ? "" : ` WHERE ${where[1]!.trim().toLowerCase()}`;
  return `${normalisedCols}${predicate}`;
}

describe("RP-O10 索引卫生", () => {
  it("keeps no two indexes with the same table and column list", async () => {
    const { pool, schema } = await freshSchema();
    try {
      const { rows } = await pool.query<{ tablename: string; indexname: string; indexdef: string }>(
        `SELECT tablename, indexname, indexdef FROM pg_indexes
          WHERE schemaname = $1 AND indexdef LIKE '%USING btree%'`,
        [schema],
      );
      const seen = new Map<string, string[]>();
      for (const row of rows) {
        const cols = shapeOf(row.indexdef);
        if (cols === null) continue;
        const key = `${row.tablename} (${cols})`;
        const list = seen.get(key) ?? [];
        list.push(row.indexname);
        seen.set(key, list);
      }
      const duplicates = [...seen.entries()].filter(([, names]) => names.length > 1);
      expect(
        duplicates.map(([key, names]) => `${key} ← ${names.join(" / ")}`),
        "同表同列序列的重复索引",
      ).toEqual([]);
    } finally {
      await pool.end();
    }
  });

  it("has the hot-path partial indexes it promises", async () => {
    const { pool, schema } = await freshSchema();
    try {
      const { rows } = await pool.query<{ indexname: string; indexdef: string }>(
        `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1`,
        [schema],
      );
      const byName = new Map(rows.map((row) => [row.indexname, row.indexdef]));

      // 过期租约扫描：部分索引，只覆盖活动租约。
      const lease = byName.get("run_leases_active_expiry");
      expect(lease).toBeDefined();
      expect(lease).toContain("WHERE");
      expect(lease).toContain("lease_until");

      // 占座核算：只覆盖 held。
      const held = byName.get("runs_held_by_instance");
      expect(held).toBeDefined();
      expect(held).toContain("reconcile_state");
      expect(held).toContain("held");

      // 备份导出：只覆盖 ready。
      const ready = byName.get("artifacts_ready_by_key");
      expect(ready).toBeDefined();
      expect(ready).toContain("storage_key");
      expect(ready).toContain("ready");

      // 悬挂回执排查。
      expect(byName.has("command_receipts_pending")).toBe(true);
      // 按标准反查测试历史。
      expect(byName.has("run_validation_assertions_by_criterion")).toBe(true);
    } finally {
      await pool.end();
    }
  });

  it("lets the planner consider the partial index for the expiry sweep", async () => {
    const { pool } = await freshSchema();
    try {
      // 只关心「查询条件与部分索引的谓词能对上」这件事，不关心它最终选不选：
      // 空表上顺序扫描当然更便宜。把 seqscan 关掉之后能看到候选就说明谓词匹配。
      await pool.query("SET enable_seqscan = off");
      const { rows } = await pool.query<Record<string, string>>(
        "EXPLAIN SELECT count(*) FROM run_leases WHERE state = 'active' AND lease_until < now()",
      );
      const plan = rows.map((row) => Object.values(row)[0] ?? "").join("\n");
      // 断言「用上了活动租约的部分索引」，而不是「用上了我刚建的那一个」：
      // 051 已经有一条 `run_leases_active_by_instance (instance_id) WHERE state='active'`，
      // 对本查询它同样够用，计划器选它是对的。写死索引名会把一个正确选择测成失败。
      expect(plan).toMatch(/Index (Only )?Scan using run_leases_active/);
      expect(plan).not.toContain("Seq Scan");
      await pool.query("SET enable_seqscan = on");
    } finally {
      await pool.end();
    }
  });
});
