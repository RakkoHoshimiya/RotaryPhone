import { Pool, type PoolConfig, type PoolClient } from "pg";

/** Connection string the app and the tests both default to. */
export const DEFAULT_DATABASE_URL =
  process.env.ROTARYPHONE_DATABASE_URL ??
  "postgres://rotary:rotary@127.0.0.1:55433/rotaryphone";

export interface CreatePoolOptions extends PoolConfig {
  /** Schema search path applied to every connection in the pool. */
  searchPath?: string;
}

/**
 * One pool per process. Every caller that talks to Postgres goes through a pool
 * like this one rather than opening a connection per request, so a stuck query
 * costs a pooled slot, not a file descriptor storm.
 */
export function createPool(options: CreatePoolOptions = {}): Pool {
  const { searchPath, ...rest } = options;
  const pool = new Pool({
    connectionString: DEFAULT_DATABASE_URL,
    application_name: "rotaryphone-api",
    // A migration or report that hangs must fail loudly instead of pinning a
    // connection until the process is killed.
    statement_timeout: 30_000,
    connectionTimeoutMillis: 5_000,
    max: 10,
    ...rest,
    ...(searchPath === undefined ? {} : { options: `-c search_path=${searchPath}` }),
  });
  // An idle client erroring (server restart, killed backend) must not crash the
  // process as an unhandled 'error' event.
  pool.on("error", (error) => {
    console.error("postgres pool error", error.message);
  });
  return pool;
}

/** Run `fn` inside a transaction, rolling back on any throw. */
export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
