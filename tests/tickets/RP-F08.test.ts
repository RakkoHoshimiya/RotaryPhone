import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Pool, PoolClient } from "pg";
import { migrate, type MigrationFile } from "@rotaryphone/api/db/migrate";
import { createPool } from "@rotaryphone/api/db/pool";
import {
  assertIdempotencyKey,
  assertRequestHash,
  canonicalJson,
  findReceipt,
  hashRequest,
  withReceipt,
  type ReceiptScope,
} from "@rotaryphone/api/db/command-receipt";
import { ApiError } from "@rotaryphone/api/http/errors";

/**
 * Real PostgreSQL, because every guarantee this ticket promises is a property
 * of a transaction and a unique index. A mocked client would happily claim that
 * a rolled back receipt left nothing behind while the real database kept it.
 */
const MIGRATION_PATH = fileURLToPath(
  new URL("../../infra/migrations/011-command-receipts.sql", import.meta.url),
);
// 唯一键在 078 里补上了 `project_id`；两张都装，才能测到真实的键形状。
const SCOPE_MIGRATION_PATH = fileURLToPath(
  new URL("../../infra/migrations/078-command-receipt-scope.sql", import.meta.url),
);

const admin = createPool();

beforeAll(async () => {
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new Error(
      `RP-F08 needs PostgreSQL at ${process.env.ROTARYPHONE_DATABASE_URL ?? "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone"}; start it with: docker run -d --name rotaryphone-pg -e POSTGRES_USER=rotary -e POSTGRES_PASSWORD=rotary -e POSTGRES_DB=rotaryphone --shm-size=1g -p 55433:5432 postgres:18 (${(error as Error).message}). The 1g shm is required: the full suite runs the migrator in parallel and PostgreSQL's default 64m /dev/shm runs out with 'could not resize shared memory segment ... No space left on device'.`,
    );
  }
});

afterAll(async () => {
  await admin.end();
});

let schemaCounter = 0;

async function freshSchema(): Promise<{ pool: Pool; schema: string }> {
  const schema = `rp_f08_${process.pid}_${schemaCounter++}`;
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = createPool({ searchPath: `${schema},public`, max: 6 });
  const sql = await readFile(MIGRATION_PATH, "utf8");
  const scopeSql = await readFile(SCOPE_MIGRATION_PATH, "utf8");
  const files: MigrationFile[] = [
    { id: "011-command-receipts", sql },
    { id: "078-command-receipt-scope", sql: scopeSql },
  ];
  await migrate(pool, files);
  return { pool, schema };
}

const PROJECT = "11111111-1111-4111-8111-111111111111";
const scope = (overrides: Partial<ReceiptScope> = {}): ReceiptScope => ({
  projectId: PROJECT,
  principalId: "alice@example.test",
  operation: "workOrder.approve",
  resourceId: "wo-1",
  ...overrides,
});

async function inTransaction<T>(pool: Pool, fn: (tx: PoolClient) => Promise<T>): Promise<T> {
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

async function receiptCount(pool: Pool): Promise<number> {
  const { rows } = await pool.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM command_receipts",
  );
  return Number(rows[0]?.n ?? "0");
}

describe("RP-F08 migration shape", () => {
  it("is a migration root", async () => {
    const sql = await readFile(MIGRATION_PATH, "utf8");
    expect(sql).toMatch(/^-- depends-on:\s*$/m);
  });

  it("declares no foreign key, so receipts outlive the aggregate they name", async () => {
    const { pool, schema } = await freshSchema();
    const { rows } = await pool.query<{ constraint_name: string }>(
      `SELECT constraint_name FROM information_schema.table_constraints
        WHERE table_schema = $1 AND table_name = 'command_receipts'
          AND constraint_type = 'FOREIGN KEY'`,
      [schema],
    );
    expect(rows).toEqual([]);
    await pool.end();
  });

  it("makes the key unique per project, principal, operation, resource and idempotency key", async () => {
    const { pool, schema } = await freshSchema();
    const { rows } = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
        WHERE schemaname = $1 AND tablename = 'command_receipts'`,
      [schema],
    );
    const unique = rows.find(
      (row) => row.indexdef.includes("UNIQUE") && row.indexdef.includes("principal_id"),
    );
    // `project_id` 是键的一部分：没有它，同一个人在项目 A 用过的幂等键会在
    // 项目 B 命中项目 A 的收据。收据里一直存着 project_id，只是没进键。
    expect(unique?.indexdef).toContain(
      "(project_id, principal_id, operation, resource_id, idempotency_key)",
    );
    await pool.end();
  });

  it("stores resource_id as a non-null string so NULLs cannot defeat the unique index", async () => {
    const { pool } = await freshSchema();
    const { rows } = await pool.query<{ is_nullable: string; data_type: string }>(
      `SELECT is_nullable, data_type FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'command_receipts' AND column_name = 'resource_id'`,
    );
    expect(rows[0]).toMatchObject({ is_nullable: "NO", data_type: "text" });
    await pool.end();
  });

  it("rejects a request hash that is not a sha256 hex digest", async () => {
    const { pool } = await freshSchema();
    await expect(
      pool.query(
        `INSERT INTO command_receipts
           (id, project_id, principal_id, operation, idempotency_key, request_hash, status)
         VALUES (gen_random_uuid(), $1, 'p', 'op', 'k', 'not-a-hash', 'pending')`,
        [PROJECT],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await pool.end();
  });
});

describe("RP-F08 request hashing", () => {
  it("hashes the same content the same way regardless of key order", () => {
    const a = { name: "发布", slug: "release", nested: { x: 1, y: 2 } };
    const b = { nested: { y: 2, x: 1 }, slug: "release", name: "发布" };
    expect(hashRequest(a)).toBe(hashRequest(b));
  });

  it("treats an absent field and an explicit null differently", () => {
    // A client that sends `note: null` asked for something different from one
    // that omitted `note`; collapsing them would accept a changed request as a
    // replay.
    expect(hashRequest({ a: 1 })).not.toBe(hashRequest({ a: 1, note: null }));
  });

  it("ignores undefined members, which JSON drops anyway", () => {
    expect(hashRequest({ a: 1, b: undefined })).toBe(hashRequest({ a: 1 }));
  });

  it("produces a sha256-shaped digest", () => {
    expect(canonicalJson({ a: 1 })).toBe('{"a":1}');
    expect(hashRequest({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects an empty or control-character key", () => {
    expect(() => assertIdempotencyKey("")).toThrow(ApiError);
    expect(() => assertIdempotencyKey("   ")).toThrow(ApiError);
    expect(() => assertIdempotencyKey("key\u0000")).toThrow(ApiError);
    expect(() => assertIdempotencyKey("k".repeat(201))).toThrow(ApiError);
    expect(assertIdempotencyKey("browser-1234")).toBe("browser-1234");
  });

  it("rejects a malformed request hash", () => {
    expect(() => assertRequestHash("ABC")).toThrow(ApiError);
    expect(() => assertRequestHash(42)).toThrow(ApiError);
  });
});

describe("RP-F08 execution and replay", () => {
  it("runs the command once and stores its result", async () => {
    const { pool } = await freshSchema();
    let calls = 0;

    const outcome = await inTransaction(pool, (tx) =>
      withReceipt(tx, scope(), "key-1", hashRequest({ decision: "approve" }), async () => {
        calls += 1;
        return { workOrderId: "wo-1", version: 2 };
      }),
    );

    expect(calls).toBe(1);
    expect(outcome.replayed).toBe(false);
    expect(outcome.value).toEqual({ workOrderId: "wo-1", version: 2 });
    expect(await receiptCount(pool)).toBe(1);
    await pool.end();
  });

  it("replays the stored result instead of executing again", async () => {
    const { pool } = await freshSchema();
    let calls = 0;
    const run = () =>
      inTransaction(pool, (tx) =>
        withReceipt(tx, scope(), "key-1", hashRequest({ decision: "approve" }), async () => {
          calls += 1;
          return { workOrderId: "wo-1", version: 2 + calls };
        }),
      );

    const first = await run();
    const second = await run();

    expect(calls).toBe(1);
    expect(second.replayed).toBe(true);
    // The replayed value is the original answer, not a recomputed one.
    expect(second.value).toEqual(first.value);
    expect(await receiptCount(pool)).toBe(1);
    await pool.end();
  });

  it("returns 409 for the same key with different content", async () => {
    const { pool } = await freshSchema();
    let calls = 0;

    await inTransaction(pool, (tx) =>
      withReceipt(tx, scope(), "key-1", hashRequest({ decision: "approve" }), async () => {
        calls += 1;
        return { ok: true };
      }),
    );

    const error = await inTransaction(pool, (tx) =>
      withReceipt(tx, scope(), "key-1", hashRequest({ decision: "reject" }), async () => {
        calls += 1;
        return { ok: true };
      }),
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("IDEMPOTENCY_MISMATCH");
    expect((error as ApiError).status).toBe(409);
    expect(calls).toBe(1);
    await pool.end();
  });

  it("does not replay one project's receipt into another project", async () => {
    // 唯一键里的 `principal_id` 相同、`operation` 相同、`resource_id` 都是空串
    // （创建类命令没有资源 id）、幂等键相同 —— 于是一个人在项目 A 用过的
    // commandKey，在项目 B 会直接命中 A 的收据：请求哈希一致时静默返回 A 的
    // 对象，不一致时抛 409。两种都是错的，而 receipt 里本来就存了 project_id。
    const { pool } = await freshSchema();
    const projectB = "22222222-2222-4222-8222-222222222222";
    let calls = 0;
    const create = (projectId: string) =>
      inTransaction(pool, (tx) =>
        withReceipt(
          tx,
          scope({ projectId, operation: "document.create", resourceId: "" }),
          "init-overview",
          hashRequest({ title: "overview", body: "# 概览" }),
          async () => {
            calls += 1;
            return { documentId: `doc-${projectId}`, projectId };
          },
        ),
      );

    const first = await create(PROJECT);
    const second = await create(projectB);

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(false);
    expect(calls).toBe(2);
    expect(second.value.projectId).toBe(projectB);
    expect(await receiptCount(pool)).toBe(2);
    await pool.end();
  });

  it("leaves no receipt when the business change fails", async () => {
    const { pool } = await freshSchema();

    await expect(
      inTransaction(pool, (tx) =>
        withReceipt(tx, scope(), "key-1", hashRequest({}), async () => {
          throw new Error("业务校验失败");
        }),
      ),
    ).rejects.toThrow("业务校验失败");

    expect(await receiptCount(pool)).toBe(0);
    await pool.end();
  });

  it("does not record success when the update to the receipt itself fails", async () => {
    const { pool } = await freshSchema();
    await pool.query("ALTER TABLE command_receipts RENAME TO command_receipts_gone");

    await expect(
      inTransaction(pool, (tx) =>
        withReceipt(tx, scope(), "key-1", hashRequest({}), async () => ({ ok: true })),
      ),
    ).rejects.toBeTruthy();

    await pool.query("ALTER TABLE command_receipts_gone RENAME TO command_receipts");
    expect(await receiptCount(pool)).toBe(0);
    await pool.end();
  });

  it("keeps different keys, principals and resources apart", async () => {
    const { pool } = await freshSchema();
    const executed: string[] = [];

    const runOnce = (overrides: Partial<ReceiptScope>, key: string) =>
      inTransaction(pool, (tx) =>
        withReceipt(tx, scope(overrides), key, hashRequest({ same: "body" }), async () => {
          executed.push(`${overrides.operation ?? "default"}:${overrides.principalId ?? "alice"}`);
          return { ok: true };
        }),
      );

    await runOnce({}, "key-1");
    await runOnce({}, "key-2");
    await runOnce({ principalId: "bob@example.test" }, "key-1");
    await runOnce({ operation: "workOrder.reject" }, "key-1");
    await runOnce({ resourceId: "wo-2" }, "key-1");

    expect(executed).toHaveLength(5);
    expect(await receiptCount(pool)).toBe(5);
    await pool.end();
  });

  it("exposes the stored receipt for diagnostics", async () => {
    const { pool } = await freshSchema();
    await inTransaction(pool, (tx) =>
      withReceipt(tx, scope(), "key-1", hashRequest({ a: 1 }), async () => ({ done: true })),
    );

    const client = await pool.connect();
    try {
      const stored = await findReceipt(client, scope(), "key-1");
      expect(stored).toMatchObject({
        status: "completed",
        result: { done: true },
        scope: { projectId: PROJECT, principalId: "alice@example.test" },
        idempotencyKey: "key-1",
      });
      expect(stored?.completedAt).not.toBeNull();
      expect(await findReceipt(client, scope(), "missing")).toBeNull();
    } finally {
      client.release();
    }
    await pool.end();
  });
});

describe("RP-F08 concurrency", () => {
  it("executes once when two transactions race on the same key", async () => {
    const { pool } = await freshSchema();
    let calls = 0;

    const first = await pool.connect();
    const second = await pool.connect();
    try {
      await first.query("BEGIN");
      await second.query("BEGIN");

      // The first transaction reserves the key and then works for a while.
      const firstOutcome = await withReceipt(
        first,
        scope(),
        "race-1",
        hashRequest({ decision: "approve" }),
        async () => {
          calls += 1;
          return { workOrderId: "wo-1", version: 2 };
        },
      );
      expect(firstOutcome.replayed).toBe(false);

      // The second blocks on the unique index until the first commits.
      const secondPromise = withReceipt(
        second,
        scope(),
        "race-1",
        hashRequest({ decision: "approve" }),
        async () => {
          calls += 1;
          return { workOrderId: "wo-1", version: 99 };
        },
      );

      await first.query("COMMIT");
      const secondOutcome = await secondPromise;
      await second.query("COMMIT");

      expect(calls).toBe(1);
      expect(secondOutcome.replayed).toBe(true);
      // The loser of the race gets the winner's answer, not its own guess.
      expect(secondOutcome.value).toEqual({ workOrderId: "wo-1", version: 2 });
      expect(await receiptCount(pool)).toBe(1);
    } finally {
      first.release();
      second.release();
    }
    await pool.end();
  });

  it("lets the waiting transaction execute when the first one rolls back", async () => {
    const { pool } = await freshSchema();
    let calls = 0;

    const first = await pool.connect();
    const second = await pool.connect();
    try {
      await first.query("BEGIN");
      await second.query("BEGIN");

      await withReceipt(first, scope(), "race-2", hashRequest({ a: 1 }), async () => {
        calls += 1;
        return { from: "first" };
      });

      const secondPromise = withReceipt(second, scope(), "race-2", hashRequest({ a: 1 }), async () => {
        calls += 1;
        return { from: "second" };
      });

      // The first attempt dies; its pending receipt disappears with it, so the
      // second must take over rather than report a phantom replay.
      await first.query("ROLLBACK");
      const outcome = await secondPromise;
      await second.query("COMMIT");

      expect(calls).toBe(2);
      expect(outcome.replayed).toBe(false);
      expect(outcome.value).toEqual({ from: "second" });
      expect(await receiptCount(pool)).toBe(1);
    } finally {
      first.release();
      second.release();
    }
    await pool.end();
  });
});

describe("RP-F08 migration ordering", () => {
  it("can be applied together with the projects root", async () => {
    const schema = `rp_f08_order_${process.pid}`;
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = createPool({ searchPath: `${schema},public`, max: 2 });
    try {
      const projectsSql = await readFile(
        fileURLToPath(new URL("../../infra/migrations/010-projects.sql", import.meta.url)),
        "utf8",
      );
      const receiptsSql = await readFile(MIGRATION_PATH, "utf8");
      const result = await migrate(pool, [
        { id: "011-command-receipts", sql: receiptsSql },
        { id: "010-projects", sql: projectsSql },
      ]);
      expect(result.applied.sort()).toEqual(["010-projects", "011-command-receipts"]);
    } finally {
      await pool.end();
      // 这个 schema 名只带 PID，同一台机器上每跑一次就多一个。
      // 不删的话它会一直留在库里，而 information_schema / pg_indexes 是跨全库视图——
      // 留得多了，别人的断言就会因为「扫一遍要几秒」而超时。
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    }
  });
});
