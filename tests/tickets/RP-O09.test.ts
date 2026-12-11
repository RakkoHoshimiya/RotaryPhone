// @vitest-environment node
/**
 * RP-O09 · 只追加的表与它的外键必须说同一句话
 *
 * 035 / 044 / 077 给审计表加了无条件拒绝 DELETE / UPDATE 的触发器，可同一批表的
 * 外键又是 `ON DELETE CASCADE` / `ON DELETE SET NULL`。两者不可能同时成立：
 * 删父行会去动子行，触发器就报 `42501`。实测复刻过这个组合，确实失败。
 *
 * 079 把外键统一改成 `RESTRICT`，让「有证据就不许删」在引用检查阶段就被挡住，
 * 报的是清楚的 `23503`。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { join } from "node:path";
import type { Pool } from "pg";

import { migrate, readMigrations } from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";
import { createProject } from "@rotaryphone/api/projects/create";
import { createFeature } from "@rotaryphone/api/features/mutations";
import { createPackage } from "@rotaryphone/api/packages/draft";
import { createWorkOrder } from "@rotaryphone/api/work-orders/draft";
import { publishPackage } from "@rotaryphone/api/packages/publish";
import type { Principal } from "@rotaryphone/api/auth/principal";

const alice: Principal = { kind: "human", id: "alice@example.test" };

const MIGRATIONS_DIR = join(process.cwd(), "infra", "migrations");
const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-O09 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let counter = 0;

async function freshSchema(): Promise<{ pool: Pool; schema: string }> {
  const schema = `rp_o06_${process.pid}_${counter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max: 4 });
  await migrate(pool, await readMigrations(MIGRATIONS_DIR));
  return { pool, schema };
}

const AUDIT_TABLES = [
  "work_order_replacements",
  "package_freezes",
  "acceptance_signatures",
  "acceptance_signature_revocations",
] as const;

describe("RP-O09 只追加的审计表", () => {
  it("no longer carries a foreign key that would touch the child row", async () => {
    const { pool, schema } = await freshSchema();
    try {
      const { rows } = await pool.query<{ table_name: string; constraint_name: string; delete_rule: string }>(
        `SELECT t.relname AS table_name, c.conname AS constraint_name, c.confdeltype::text AS delete_rule
           FROM pg_constraint c
           JOIN pg_class t ON t.oid = c.conrelid
           JOIN pg_namespace n ON n.oid = t.relnamespace
          WHERE c.contype = 'f' AND n.nspname = $1 AND t.relname = ANY($2)`,
        [schema, AUDIT_TABLES as unknown as string[]],
      );
      expect(rows.length).toBeGreaterThan(0);
      // `c` = cascade，`n` = set null，`d` = set default。这三种都会在删父行时
      // 去改子行，而子行上的触发器无条件拒绝。
      const offending = rows.filter((row) => ["c", "n", "d"].includes(row.delete_rule));
      expect(offending, `仍在累及子行的外键：${offending.map((r) => `${r.table_name}.${r.constraint_name}`).join(", ")}`).toEqual([]);
    } finally {
      await pool.end();
    }
  });

  it("refuses to delete a project that has audit evidence, with a foreign key error", async () => {
    const { pool } = await freshSchema();
    try {
      // 造证据。这里刻意绕开完整的发布链路（那要先批准需求、方案、再发布），
      // 本用例只关心「有审计行时父行能不能删」，不关心审计行是怎么来的。
      const project = await createProject(
        alice,
        { slug: "audit-proj", name: "审计项目", timeZone: "Asia/Shanghai" },
        { pool },
      );
      const feature = await createFeature({ pool }, alice, project.id, {
        title: "功能",
        ownerId: alice.id,
        summary: "",
      });
      const design = await createWorkOrder({ pool }, alice, project.id, {
        type: "design",
        title: "设计单",
        goal: "给出设计",
        scope: "范围",
        deliverables: ["说明"],
        criteria: ["标准"],
        featureId: feature.id,
        commandKey: "wo-1",
      });
      const pkg = await createPackage({ pool }, alice, project.id, {
        featureId: feature.id,
        kind: "planning",
        workOrderIds: [design.id],
        commandKey: "pkg-1",
      });
      await pool.query(
        `INSERT INTO package_freezes (id, project_id, package_id, revision, sha256, reason, frozen_by)
         VALUES (gen_random_uuid(), $1, $2, 1, repeat('a', 64), '停止第一版', $3)`,
        [project.id, pkg.id, alice.id],
      );

      // 要的是「引用检查阶段就挡住」，而不是触发器抛的 42501：
      //   23001 = restrict_violation（ON DELETE RESTRICT）
      //   23503 = foreign_key_violation（NO ACTION 在语句末尾检查）
      // 两者都说明父行删不掉、证据还在；42501 才是那个让人去翻触发器的码。
      const failure = await pool
        .query("DELETE FROM projects WHERE id = $1", [project.id])
        .then(() => null)
        .catch((error: { code?: string }) => error.code);
      expect(["23001", "23503"]).toContain(failure);

      // 证据还在。
      const still = await pool.query<{ n: string }>(
        "SELECT count(*)::text AS n FROM package_freezes WHERE project_id = $1",
        [project.id],
      );
      expect(still.rows[0]?.n).toBe("1");
    } finally {
      await pool.end();
    }
  });
});
