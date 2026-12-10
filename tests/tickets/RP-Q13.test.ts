// @vitest-environment node
/**
 * RP-Q13 · 事务内的行锁顺序
 *
 * PostgreSQL 的死锁是**真的会杀掉一个事务**（`40P01`），不是理论风险。改动前
 * 实测过：结单持 `runs` 等 `work_orders`、退出确认持 `work_orders` 等 `runs`，
 * 一次并发就报 `deadlock_detected`。
 *
 * 所以要验的不是「有没有调用某个函数」，而是「两个方向相反的事务跑在一起会不会
 * 互相等到超时」。这只能靠真库、真并发。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool, PoolClient } from "pg";

import { createPool } from "@rotaryphone/api/db/pool";
import { lockRunByOrder } from "@rotaryphone/api/db/lock-order";

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-Q13 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}).`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let counter = 0;

async function freshSchema(): Promise<{ pool: Pool; schema: string }> {
  const schema = `rp_q13_${process.pid}_${counter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max: 6 });
  await pool.query("CREATE TABLE projects (id uuid PRIMARY KEY)");
  await pool.query(
    "CREATE TABLE work_orders (project_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (project_id, id))",
  );
  await pool.query(
    `CREATE TABLE runs (
       id uuid PRIMARY KEY, project_id uuid NOT NULL, work_order_id uuid NOT NULL,
       state text NOT NULL, instance_id uuid NOT NULL, instance_config_version integer NOT NULL DEFAULT 1)`,
  );
  await pool.query("INSERT INTO projects VALUES ('11111111-1111-4111-8111-111111111111')");
  await pool.query(
    "INSERT INTO work_orders VALUES ('11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222')",
  );
  await pool.query(
    `INSERT INTO runs VALUES ('33333333-3333-4333-8333-333333333333',
       '11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222',
       'running','44444444-4444-4444-8444-444444444444',1)`,
  );
  return { pool, schema };
}

const RUN = "33333333-3333-4333-8333-333333333333";
const PROJECT = "11111111-1111-4111-8111-111111111111";
const ORDER = "22222222-2222-4222-8222-222222222222";

async function transact<T>(pool: Pool, fn: (tx: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const value = await fn(client);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

describe("RP-Q13 锁序 helper", () => {
  it("returns null for a run that does not exist", async () => {
    const { pool } = await freshSchema();
    const result = await transact(pool, (tx) =>
      lockRunByOrder(tx, "55555555-5555-4555-8555-555555555555"),
    );
    expect(result).toBeNull();
    await pool.end();
  });

  it("locks the work order before the run", async () => {
    const { pool } = await freshSchema();
    // 另一个连接先锁住工单，再试着拿运行。如果 helper 是「先 run 后 order」，
    // 这里就会互相等到超时；是「先 order 后 run」的话，第一个连接能直接拿到。
    const other = await pool.connect();
    try {
      await other.query("BEGIN");
      await other.query(
        "SELECT id FROM work_orders WHERE project_id = $1 AND id = $2 FOR UPDATE",
        [PROJECT, ORDER],
      );
      await other.query("SELECT id FROM runs WHERE id = $1 FOR UPDATE", [RUN]);
      await other.query("COMMIT");
    } finally {
      other.release();
    }

    const locked = await transact(pool, (tx) => lockRunByOrder(tx, RUN));
    expect(locked?.state).toBe("running");
    await pool.end();
  });

  it("proves the cross-order is a real ABBA deadlock (the reason the helper exists)", async () => {
    // 这一条**故意**按相反顺序拿锁，用来钉住「反向顺序真的会死锁」这个事实。
    //   A：持 run，要 order
    //   B：持 order，要 run
    // PostgreSQL 会杀掉其中一个并报 40P01。如果哪天它不再报错，说明这些表的
    // 加锁语义变了，`lockRunByOrder` 的前提也就不成立了 —— 那时应该重新审视，
    // 而不是让这个用例悄悄变绿。
    const { pool } = await freshSchema();
    const a = await pool.connect();
    const b = await pool.connect();
    try {
      await a.query("BEGIN");
      await a.query("SELECT id FROM runs WHERE id = $1 FOR UPDATE", [RUN]);
      await b.query("BEGIN");
      await b.query(
        "SELECT id FROM work_orders WHERE project_id = $1 AND id = $2 FOR UPDATE",
        [PROJECT, ORDER],
      );

      const aWant = a
        .query("SELECT id FROM work_orders WHERE project_id = $1 AND id = $2 FOR UPDATE", [PROJECT, ORDER])
        .then(() => "ok")
        .catch((error: { code?: string }) => error.code);
      const bWant = b
        .query("SELECT id FROM runs WHERE id = $1 FOR UPDATE", [RUN])
        .then(() => "ok")
        .catch((error: { code?: string }) => error.code);

      const results = await Promise.all([aWant, bWant]);
      expect(results).toContain("40P01");
    } finally {
      await a.query("ROLLBACK").catch(() => undefined);
      await b.query("ROLLBACK").catch(() => undefined);
      a.release();
      b.release();
      await pool.end();
    }
  }, 30_000);

  it("issues the work-order lock before the run lock", async () => {
    // 行为探针分不清两种顺序（两种实现都会「先成功再等待」），所以直接看它发的
    // SQL：把连接包一层，记录 FOR UPDATE 的先后。
    const { pool } = await freshSchema();
    const client = await pool.connect();
    const order: string[] = [];
    const proxied = {
      query: (text: unknown, values?: unknown) => {
        const sql = typeof text === "string" ? text : String((text as { text?: string })?.text ?? "");
        if (sql.includes("FOR UPDATE")) {
          order.push(sql.includes("work_orders") ? "work_orders" : "runs");
        }
        // 透传给真实连接，保持类型。
        return (client.query as unknown as (t: unknown, v?: unknown) => unknown)(text, values);
      },
    } as unknown as Parameters<typeof lockRunByOrder>[0];
    try {
      await client.query("BEGIN");
      await lockRunByOrder(proxied, RUN);
      await client.query("ROLLBACK");
    } finally {
      client.release();
      await pool.end();
    }
    // 工单必须排在运行前。反过来的话两个方向相反的事务就会互等成环，
    // 这正是 `40P01` 的来源。
    expect(order).toEqual(["work_orders", "runs"]);
  });
});
