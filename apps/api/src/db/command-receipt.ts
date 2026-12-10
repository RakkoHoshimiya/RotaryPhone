import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { ApiError, apiError } from "../http/errors.ts";

/**
 * Command receipts make a mutating command safe to retry.
 *
 * The problem they solve is narrow and real: the browser sends "approve this
 * work order", the network drops the response, the client retries, and the
 * second request must not approve twice. A receipt row is written in the *same
 * transaction* as the business change, so there is no window where one landed
 * and the other did not: either both commit or neither does.
 *
 * The contract, in the order the plan fixes it:
 *
 *   1. authorization happens before the receipt is read — an unauthorized
 *      caller must not learn whether a key was used;
 *   2. the receipt check happens before the business version check — a replay
 *      returns the original answer rather than a STALE_VERSION for state the
 *      first call already moved;
 *   3. same key + same request hash → replay the stored result;
 *      same key + different hash → 409 IDEMPOTENCY_MISMATCH.
 */

/** The full scope of a command key. */
export interface ReceiptScope {
  projectId: string;
  /** Who ran it. Part of the key: two people may pick the same key by accident. */
  principalId: string;
  /** What was run, e.g. `workOrder.approve`. */
  operation: string;
  /** What it was run against; empty for commands that create a new resource. */
  resourceId?: string;
}

/** What a caller gets back: the original value and whether it was recomputed. */
export interface ReceiptOutcome<T> {
  value: T;
  /** True when the command had already run and this result was replayed. */
  replayed: boolean;
  receiptId: string;
}

/** The stored shape, exposed for diagnostics and tests. */
export interface StoredReceipt {
  id: string;
  scope: Required<ReceiptScope>;
  idempotencyKey: string;
  requestHash: string;
  status: "pending" | "completed";
  result: unknown;
  createdAt: string;
  completedAt: string | null;
}

const MAX_KEY_LENGTH = 200;
const HASH_PATTERN = /^[0-9a-f]{64}$/;

function requireText(value: unknown, field: string, max = MAX_KEY_LENGTH): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw apiError.validation(`${field} 不能为空`, { field });
  }
  if (value.length > max) {
    throw apiError.validation(`${field} 最长为 ${max} 个字符`, { field });
  }
  return value;
}

/**
 * A key is opaque to the server, but it still has to be bounded: it is part of
 * a unique index, and an unbounded key is an easy way to fill a table.
 */
export function assertIdempotencyKey(key: unknown): string {
  const value = requireText(key, "idempotencyKey");
  if (/[\u0000-\u001f]/.test(value)) {
    throw apiError.validation("idempotencyKey 不能包含控制字符", { field: "idempotencyKey" });
  }
  return value;
}

export function assertRequestHash(hash: unknown): string {
  if (typeof hash !== "string" || !HASH_PATTERN.test(hash)) {
    throw apiError.validation("requestHash 必须是 64 位十六进制摘要", { field: "requestHash" });
  }
  return hash;
}

function normalizeScope(scope: ReceiptScope): Required<ReceiptScope> {
  return {
    projectId: requireText(scope.projectId, "scope.projectId"),
    principalId: requireText(scope.principalId, "scope.principalId"),
    operation: requireText(scope.operation, "scope.operation"),
    // Empty string, never null: PostgreSQL treats NULLs as distinct in a unique
    // index, so a nullable column would let two concurrent creates slip through.
    resourceId: scope.resourceId ?? "",
  };
}

/**
 * Canonical JSON: keys sorted, `undefined` dropped.
 *
 * Two requests that mean the same thing must hash the same, otherwise a client
 * that serializes its body slightly differently on retry would trip
 * IDEMPOTENCY_MISMATCH against its own earlier request.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
  return `{${entries.join(",")}}`;
}

/** SHA-256 of the canonical JSON of the request, ready for `withReceipt`. */
export function hashRequest(request: unknown): string {
  return createHash("sha256").update(canonicalJson(request)).digest("hex");
}

interface ReceiptRow {
  id: string;
  project_id: string;
  principal_id: string;
  operation: string;
  resource_id: string;
  idempotency_key: string;
  request_hash: string;
  status: "pending" | "completed";
  result_json: unknown;
  created_at: Date;
  completed_at: Date | null;
}

function toStored(row: ReceiptRow): StoredReceipt {
  return {
    id: row.id,
    scope: {
      projectId: row.project_id,
      principalId: row.principal_id,
      operation: row.operation,
      resourceId: row.resource_id,
    },
    idempotencyKey: row.idempotency_key,
    requestHash: row.request_hash,
    status: row.status,
    result: row.result_json,
    createdAt: row.created_at.toISOString(),
    completedAt: row.completed_at === null ? null : row.completed_at.toISOString(),
  };
}

/**
 * Read a receipt without running anything. Used by diagnostics and by callers
 * that want to check before doing expensive work.
 */
export async function findReceipt(
  tx: PoolClient,
  scope: ReceiptScope,
  key: string,
): Promise<StoredReceipt | null> {
  const scoped = normalizeScope(scope);
  // `project_id` 在键里，所以也在查询里。少了它，同一个人在两个项目里用同一个
  // 幂等键会互相命中对方的收据。
  const result = await tx.query<ReceiptRow>(
    `SELECT id, project_id, principal_id, operation, resource_id, idempotency_key,
            request_hash, status, result_json, created_at, completed_at
       FROM command_receipts
      WHERE project_id = $1 AND principal_id = $2 AND operation = $3
        AND resource_id = $4 AND idempotency_key = $5`,
    [
      scoped.projectId,
      scoped.principalId,
      scoped.operation,
      scoped.resourceId,
      assertIdempotencyKey(key),
    ],
  );
  const row = result.rows[0];
  return row === undefined ? null : toStored(row);
}

/**
 * Run `execute` at most once per (principal, operation, resource, key).
 *
 * Must be called inside the transaction that also applies the business change;
 * the receipt is committed or rolled back with it. That is the whole point — a
 * receipt committed separately would claim success for a change that vanished.
 *
 * Concurrency works through the unique index rather than through a separate
 * lock: the second concurrent insert blocks on the first transaction's
 * speculative insert, and only finds out after the first commits (replay) or
 * rolls back (it becomes the executor).
 */
export async function withReceipt<T>(
  tx: PoolClient,
  scope: ReceiptScope,
  key: string,
  requestHash: string,
  execute: () => Promise<T>,
): Promise<ReceiptOutcome<T>> {
  const scoped = normalizeScope(scope);
  const idempotencyKey = assertIdempotencyKey(key);
  const hash = assertRequestHash(requestHash);

  const reserved = await tx.query<{ id: string }>(
    `INSERT INTO command_receipts
       (id, project_id, principal_id, operation, resource_id, idempotency_key,
        request_hash, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending')
     ON CONFLICT (project_id, principal_id, operation, resource_id, idempotency_key) DO NOTHING
     RETURNING id`,
    [
      randomUUID(),
      scoped.projectId,
      scoped.principalId,
      scoped.operation,
      scoped.resourceId,
      idempotencyKey,
      hash,
    ],
  );

  const reservedRow = reserved.rows[0];
  if (reservedRow === undefined) {
    // Somebody else owns this key. Their transaction has finished by now —
    // either it committed (readable below) or it rolled back (in which case our
    // insert would have succeeded, so we would not be here).
    const existing = await findReceipt(tx, scoped, idempotencyKey);
    if (existing === null) {
      throw apiError.internal("幂等收据在冲突后消失");
    }
    if (existing.requestHash !== hash) {
      // Not a replay: the caller reused its key for different content. Returning
      // the old result would answer a question it did not ask, so this is a
      // conflict the client has to resolve by choosing a new key.
      throw new ApiError(
        "IDEMPOTENCY_MISMATCH",
        `同一幂等键已用于不同内容：${idempotencyKey}`,
        { idempotencyKey, operation: scoped.operation },
      );
    }
    if (existing.status === "pending") {
      // Only reachable if the owning transaction is still open after its insert
      // became visible, i.e. it is mid-flight. Telling the caller to retry is
      // honest; executing twice is not.
      throw apiError.conflict("同一命令正在执行，请稍后重试");
    }
    return { value: existing.result as T, replayed: true, receiptId: existing.id };
  }

  // From here the receipt exists but only as `pending` inside this transaction.
  // If `execute` throws, the whole transaction rolls back and the pending row
  // disappears — which is exactly the "business failure leaves no success
  // receipt" requirement.
  const value = await execute();
  await tx.query(
    `UPDATE command_receipts
        SET status = 'completed', result_json = $2::jsonb, completed_at = now()
      WHERE id = $1`,
    [reservedRow.id, JSON.stringify(value ?? null)],
  );
  return { value, replayed: false, receiptId: reservedRow.id };
}
