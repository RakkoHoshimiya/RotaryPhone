/**
 * 收件箱：把「人已经答了」送到 Agent 手上，并且只在确认送到之后才继续。
 *
 * RP-Q10 写下答复时工单停在 `waiting_input`。中间隔着一次投递：
 *
 *   queued     人答了，等 runner 来取
 *   → 取走     runner 拿到这条答复，正在交给原生会话
 *   delivered  原生确认收到了，工单回到 running
 *   unknown    送没送到不知道（连接断了、回复没回来），保留待对账
 *   expired    还没送到，请求就过期了
 *
 * 五件事，每件决定了下面的一段代码：
 *
 *  1. **取走不等于送到。**
 *     `pullInbox` 只把答复标记成「已经交出去过一次」，不改工单、不改请求。
 *     runner 拿到之后可能崩在把答案写进原生的那一刻，那时谁也说不清到底
 *     送到没有。所以推进只能在 `recordReceipt` 里发生，而且只在
 *     `delivered` 那一条分支上。
 *
 *  2. **送达未知不能自动重发。**
 *     `unknown` 保留待对账：再送一次，原生可能把同一条命令执行两遍。
 *     要重来必须由人先把它关掉（RP-Q06 的对账），而不是靠超时重试。
 *
 *  3. **同一份答复不能被当成两件新活。**
 *     第二次拉取会把还在 `queued` 的答复再交出去一次（runner 崩了要能恢复），
 *     但它是同一条 `messageId`，并且带 `redelivered: true` 和已经交出去过的
 *     次数。把它当成一条新指令执行，就会放行两次。
 *
 *  4. **旧会话送不回答案。**
 *     答复挂在某一次尝试（`attempt`）上。重试之后新会话去取旧答复，等于让
 *     一个已经不存在的进程收到一条命令——原生会把它当成新指令执行。所以
 *     取件与回执都要求 `attempt` 等于当前租约那一次。
 *
 *  5. **只有最后一条答复落地，工单才动。**
 *     一张工单上可能同时挂着两条请求。第一条送到就恢复 running，会让第二条
 *     变成「在跑的时候还在等人」。所以恢复条件里有一条：没有别的未决请求。
 *
 * 到期收尾（把请求关掉、把工单推走）不在本模块：那是 RP-G05 的事，它需要
 * 一次带理由的写，和这里「确认投递」是两种不同的决定。
 */

import type { Pool, PoolClient } from "pg";

import { ApiError, apiError } from "../http/errors.ts";
import { lockRunByOrder } from "../db/lock-order.ts";
import type { Principal } from "../auth/principal.ts";
import { withTransaction } from "../db/pool.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { requireProjectRole } from "../auth/project-guard.ts";
import { assertTransition, IllegalTransitionError } from "@rotaryphone/domain";
import { requireLease } from "./lease.ts";
import {
  INBOX_REQUEST_STATES,
  type InboxRequestState,
  type PermissionOptionKind,
} from "./register-permission.ts";
import type { InboxDeliveryState } from "./answer-permission.ts";

/** 只有 runner 取件、只有 runner 交回执。 */
export const INBOX_REPORTER_KIND = "runner";

/** 回执能报的三种结果。`queued` 不是结果，它是还没结果。 */
export const RECEIPT_OUTCOMES = ["delivered", "unknown", "expired"] as const;
export type ReceiptOutcome = (typeof RECEIPT_OUTCOMES)[number];

/** 请求表与答复表各自的终态，用来分桶「五种状态分别可查」。 */
export const INBOX_BUCKETS = [
  /** 在等人：请求 `pending`。 */
  "awaiting",
  /** 人已答、等 runner 来取：答复 `queued`。 */
  "delivering",
  /** 已经送到原生：答复 `delivered`。 */
  "delivered",
  /** 送达未知，待对账：答复 `unknown`。 */
  "unknown",
  /** 没有送到就过期了：请求或答复 `expired`。 */
  "expired",
] as const;

export type InboxBucket = (typeof INBOX_BUCKETS)[number];

/** 回执被拒的几种情况。挂在 `CONFLICT` 的 `details.reason` 上。 */
export const INBOX_REJECTION_CODES = [
  /** 这条答复不在等回执（已经送到，或者从来没交出去过）。 */
  "not-awaiting-receipt",
  /** 答复属于另一次尝试，旧会话不能送。 */
  "stale-session",
  /** 回执上的原生请求 id 与这条答复对不上。 */
  "request-mismatch",
  /** 已经有一份不同的回执。 */
  "receipt-conflict",
  /** 运行已经结束。 */
  "run-terminal",
] as const;

export type InboxRejectionCode = (typeof INBOX_REJECTION_CODES)[number];

/** 交付事件与回执事件。 */
export const INBOX_DELIVERED_EVENT = "run.permission_delivered" as const;
export const INBOX_RECEIPT_EVENT = "run.inbox_receipt" as const;

export const MAX_RECEIPT_DETAIL_LENGTH = 500;
export const MAX_HAND_OFFS = 1000;
export const DEFAULT_INBOX_PAGE_SIZE = 50;
export const MAX_INBOX_PAGE_SIZE = 200;

const WORK_ORDER_WAITING_INPUT = "waiting_input";
const WORK_ORDER_RUNNING = "running";
const TERMINAL_RUN_STATES = ["finished", "lost", "canceled"] as const;

/* ================================================================== */
/* 类型                                                                */
/* ================================================================== */

export interface InboxMessage {
  messageId: string;
  requestId: string;
  nativeRequestId: string;
  runId: string;
  projectId: string;
  workOrderId: string;
  attempt: number;
  optionId: string;
  decision: PermissionOptionKind;
  deliveryState: InboxDeliveryState;
  /** 这条答复已经交出去过几次。第二次看见它一定大于 0。 */
  handOffs: number;
  /** 交出去过不止一次：它是同一条答复，不是一条新指令。 */
  redelivered: boolean;
  answeredBy: string;
  answeredAt: string;
  deliveredAt: string | null;
  /** 回执原文（已脱敏），人看的一小段。 */
  receiptDetail: string | null;
}

export interface InboxView {
  runId: string;
  projectId: string;
  workOrderId: string;
  runState: string;
  workOrderState: string;
  /** 有未决的请求（还在等人）。 */
  awaiting: InboxMessage[];
  /** 人已答、等 runner 取。 */
  delivering: InboxMessage[];
  /** 已送到。 */
  delivered: InboxMessage[];
  /** 送达未知，待对账，不会自动重发。 */
  unknown: InboxMessage[];
  /** 没送到就过期了。 */
  expired: InboxMessage[];
  /** 工单还要不要等人：还有没答的、没送到的、送没送到不知道的，都得等。 */
  waiting: boolean;
}

export interface PullInboxInput {
  workerId: string;
  fence: string | number;
  /** 可选：确认自己就是这条运行当前的会话。 */
  sessionId?: string | null;
}

export interface PullInboxResult {
  runId: string;
  attempt: number;
  /** 这次交出去的答复，按提出顺序。 */
  messages: InboxMessage[];
  /** 还要不要继续等（还有没答的请求）。 */
  stillWaiting: boolean;
}

export interface ReceiptInput {
  workerId: string;
  fence: string | number;
  outcome: ReceiptOutcome;
  /** 原生这一侧的请求 id，用来确认回执说的是同一条。 */
  nativeRequestId?: string | null;
  /** 回执里带回来的细节，脱敏后留一段。 */
  detail?: string | null;
}

export interface ReceiptRecord {
  messageId: string;
  requestId: string;
  runId: string;
  projectId: string;
  workOrderId: string;
  outcome: ReceiptOutcome;
  deliveryState: InboxDeliveryState;
  requestState: InboxRequestState;
  deliveredAt: string | null;
  /** 送达确认之后工单是否被推回 running。 */
  workOrderStateBefore: string;
  workOrderStateAfter: string;
  workOrderVersion: number;
  /** 同一个人重发了同一份回执：读回原来那条，没有写第二次。 */
  replayed: boolean;
}

export interface InboxDeliveryDeps {
  pool: Pool;
  now?: () => Date;
  newId?: () => string;
  services?: Parameters<typeof requireProjectRole>[0]["services"];
  integrations?: Parameters<typeof requireProjectRole>[0]["integrations"];
}

export interface InboxReadDeps {
  pool: Pool;
  services?: Parameters<typeof requireProjectRole>[0]["services"];
  integrations?: Parameters<typeof requireProjectRole>[0]["integrations"];
}

interface RunRow {
  id: string;
  project_id: string;
  work_order_id: string;
  state: string;
}

interface OrderRow {
  state: string;
  version: number;
}

interface MessageRow {
  id: string;
  project_id: string;
  run_id: string;
  request_id: string;
  attempt: number;
  option_id: string;
  decision: string;
  delivery_state: string;
  answered_by: string;
  answered_at: Date;
  delivered_at: Date | null;
  receipt: unknown;
  receipt_at: Date | null;
  native_request_id: string;
  request_state: string;
  work_order_id: string;
}

interface AwaitingRow {
  id: string;
  project_id: string;
  run_id: string;
  work_order_id: string;
  attempt: number;
  native_request_id: string;
  recorded_at: Date;
}

const MESSAGE_COLUMNS = `m.id, m.project_id, m.run_id, m.request_id, m.attempt, m.option_id,
       m.decision, m.delivery_state, m.answered_by, m.answered_at, m.delivered_at,
       m.receipt, m.receipt_at,
       r.native_request_id, r.state AS request_state, r.work_order_id`;
const MESSAGE_JOIN = `FROM run_inbox_messages m
       JOIN run_permission_requests r ON r.id = m.request_id`;

/* ================================================================== */
/* 校验                                                                */
/* ================================================================== */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !UUID_PATTERN.test(raw.trim())) {
    throw apiError.validation(`${field} 必须是 UUID`, { field });
  }
  return raw.trim();
}

function assertOutcome(raw: unknown): ReceiptOutcome {
  if (typeof raw !== "string" || !(RECEIPT_OUTCOMES as readonly string[]).includes(raw)) {
    throw apiError.validation(`outcome 必须是 ${RECEIPT_OUTCOMES.join(" / ")} 之一`, {
      field: "outcome",
      allowed: [...RECEIPT_OUTCOMES],
    });
  }
  return raw as ReceiptOutcome;
}

function optionalDetail(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw apiError.validation("detail 必须是字符串", { field: "detail" });
  }
  const value = raw.trim();
  if (value === "") return null;
  if (value.length > MAX_RECEIPT_DETAIL_LENGTH) {
    throw apiError.validation(`detail 不能超过 ${MAX_RECEIPT_DETAIL_LENGTH} 个字符`, {
      field: "detail",
    });
  }
  return value;
}

function optionalNativeId(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw apiError.validation("nativeRequestId 必须是字符串", { field: "nativeRequestId" });
  }
  const value = raw.trim();
  if (value === "") return null;
  if (value.length > 200) {
    throw apiError.validation("nativeRequestId 不能超过 200 个字符", {
      field: "nativeRequestId",
    });
  }
  return value;
}

/* ================================================================== */
/* 投影                                                                */
/* ================================================================== */

/**
 * 交出去过几次。
 *
 * 没有专门的列：`receipt` 里的 `handOffs` 就是那本账。第一次取走之前它是
 * null——那时答复还压在控制面，谁也没见过。
 */
function handOffsOf(receipt: unknown): number {
  if (typeof receipt !== "object" || receipt === null) return 0;
  const value = (receipt as { handOffs?: unknown }).handOffs;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return Math.min(Math.floor(value), MAX_HAND_OFFS);
}

function detailOf(receipt: unknown): string | null {
  if (typeof receipt !== "object" || receipt === null) return null;
  const value = (receipt as { detail?: unknown }).detail;
  return typeof value === "string" && value !== "" ? value : null;
}

function bucketOf(row: MessageRow): InboxBucket {
  switch (row.delivery_state) {
    case "delivered":
      return "delivered";
    case "unknown":
      return "unknown";
    case "expired":
      return "expired";
    default:
      return "delivering";
  }
}

function toMessage(row: MessageRow): InboxMessage {
  const handOffs = handOffsOf(row.receipt);
  return {
    messageId: row.id,
    requestId: row.request_id,
    nativeRequestId: row.native_request_id,
    runId: row.run_id,
    projectId: row.project_id,
    workOrderId: row.work_order_id,
    attempt: row.attempt,
    optionId: row.option_id,
    decision: row.decision as PermissionOptionKind,
    deliveryState: row.delivery_state as InboxDeliveryState,
    handOffs,
    // 交出去过一次以上就标出来：它是同一条答复，不是一条新指令。
    redelivered: handOffs > 1,
    answeredBy: row.answered_by,
    answeredAt: row.answered_at.toISOString(),
    deliveredAt: row.delivered_at === null ? null : row.delivered_at.toISOString(),
    receiptDetail: detailOf(row.receipt),
  };
}

/* ================================================================== */
/* 锁与读                                                              */
/* ================================================================== */

async function lockRun(client: PoolClient, runId: string): Promise<RunRow | null> {
  const result = await client.query<RunRow>(
    `SELECT id, project_id, work_order_id, state FROM runs WHERE id = $1 FOR UPDATE`,
    [runId],
  );
  return result.rows[0] ?? null;
}

async function lockOrder(
  client: PoolClient,
  projectId: string,
  workOrderId: string,
): Promise<OrderRow | null> {
  const result = await client.query<OrderRow>(
    "SELECT state, version FROM work_orders WHERE project_id = $1 AND id = $2 FOR UPDATE",
    [projectId, workOrderId],
  );
  return result.rows[0] ?? null;
}

async function lockMessage(client: PoolClient, messageId: string, runId: string): Promise<MessageRow | null> {
  const result = await client.query<MessageRow>(
    `SELECT ${MESSAGE_COLUMNS} ${MESSAGE_JOIN}
      WHERE m.id = $1 AND m.run_id = $2
      FOR UPDATE OF m`,
    [messageId, runId],
  );
  return result.rows[0] ?? null;
}

async function readRunRow(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
): Promise<RunRow | null> {
  const result = await reader.query<RunRow>(
    "SELECT id, project_id, work_order_id, state FROM runs WHERE id = $1",
    [runId],
  );
  return result.rows[0] ?? null;
}

/* ================================================================== */
/* 读：五种状态分别可查                                                  */
/* ================================================================== */

/**
 * 一条运行的收件箱全景。
 *
 * 五个桶互不重叠，合起来就是「这条运行手上与权限有关的一切」：
 * 在等人、人已答待取、已送到、送达未知、未送达就过期。
 */
export async function readInbox(
  deps: InboxReadDeps,
  principal: Principal,
  runId: string,
): Promise<InboxView> {
  const id = assertUuid(runId, "runId");
  const run = await readRunRow(deps.pool, id);
  if (run === null) throw apiError.notFound("这条运行不存在或无权访问");
  await requireProjectRole(deps, principal, run.project_id, "workOrder.read");

  const order = await deps.pool.query<OrderRow>(
    "SELECT state, version FROM work_orders WHERE project_id = $1 AND id = $2",
    [run.project_id, run.work_order_id],
  );

  const messages = await deps.pool.query<MessageRow>(
    `SELECT ${MESSAGE_COLUMNS} ${MESSAGE_JOIN}
      WHERE m.run_id = $1
      ORDER BY m.answered_at, m.id`,
    [id],
  );

  const buckets: Record<InboxBucket, InboxMessage[]> = {
    awaiting: [],
    delivering: [],
    delivered: [],
    unknown: [],
    expired: [],
  };

  const answeredByRequest = new Set<string>();
  for (const row of messages.rows) {
    const message = toMessage(row);
    answeredByRequest.add(row.request_id);
    buckets[bucketOf(row)].push(message);
  }

  // 「在等人」不只是「有 pending 行」：已经答过的不算在等，否则同一张单子
  // 会同时出现在 awaiting 和 delivering 两个桶里。
  const awaitingRows = await deps.pool.query<AwaitingRow>(
    `SELECT r.id, r.project_id, r.run_id, r.work_order_id, r.attempt,
            r.native_request_id, r.recorded_at
       FROM run_permission_requests r
      WHERE r.run_id = $1 AND r.state = 'pending'
      ORDER BY r.recorded_at, r.id`,
    [id],
  );
  for (const row of awaitingRows.rows) {
    if (answeredByRequest.has(row.id)) continue;
    buckets.awaiting.push({
      messageId: "",
      requestId: row.id,
      nativeRequestId: row.native_request_id,
      runId: row.run_id,
      projectId: row.project_id,
      workOrderId: row.work_order_id,
      attempt: row.attempt,
      optionId: "",
      decision: "allow",
      deliveryState: "queued",
      handOffs: 0,
      redelivered: false,
      answeredBy: "",
      answeredAt: row.recorded_at.toISOString(),
      deliveredAt: null,
      receiptDetail: null,
    });
  }

  return {
    runId: run.id,
    projectId: run.project_id,
    workOrderId: run.work_order_id,
    runState: run.state,
    workOrderState: order.rows[0]?.state ?? "",
    ...buckets,
    // 还有人要回答、答案还没送到，或者送没送到不知道：工单都还在等人。
    // `unknown` 也算在内——它没送到也没作废，只是没人说得清。
    waiting:
      buckets.awaiting.length > 0 ||
      buckets.delivering.length > 0 ||
      buckets.unknown.length > 0,
  };
}

/** 一条答复本身，给界面单独刷新它用。 */
export async function readInboxMessage(
  deps: InboxReadDeps,
  principal: Principal,
  runId: string,
  messageId: string,
): Promise<InboxMessage | null> {
  const id = assertUuid(runId, "runId");
  const messageUuid = assertUuid(messageId, "messageId");

  const run = await readRunRow(deps.pool, id);
  if (run === null) throw apiError.notFound("这条运行不存在或无权访问");
  await requireProjectRole(deps, principal, run.project_id, "workOrder.read");

  const result = await deps.pool.query<MessageRow>(
    `SELECT ${MESSAGE_COLUMNS} ${MESSAGE_JOIN}
      WHERE m.id = $1 AND m.run_id = $2`,
    [messageUuid, id],
  );
  const row = result.rows[0];
  return row === undefined ? null : toMessage(row);
}

/* ================================================================== */
/* 取件                                                                */
/* ================================================================== */

/**
 * runner 来取答复。
 *
 * 只交出 `queued` 的那些；`unknown` 与 `delivered` 不再出现，`expired` 也不会。
 * 每次交出去都把 `handOffs` 加一——第二次拿着同一条 `messageId` 回来时，
 * `redelivered` 会是 true，它是一条重发的答复，不是一件新活。
 *
 * 本函数不动工单：取走只是取走。
 */
export async function pullInbox(
  deps: InboxDeliveryDeps,
  principal: Principal,
  runId: string,
  input: PullInboxInput,
): Promise<PullInboxResult> {
  if (principal.kind !== INBOX_REPORTER_KIND) {
    throw apiError.forbidden("只有运行方可以领取权限答复");
  }

  const id = assertUuid(runId, "runId");
  const sessionId = input.sessionId === undefined || input.sessionId === null
    ? null
    : (() => {
        if (typeof input.sessionId !== "string" || input.sessionId.trim() === "") {
          throw apiError.validation("sessionId 必须是非空字符串", { field: "sessionId" });
        }
        return input.sessionId.trim();
      })();

  const now = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) throw apiError.internal("now 不是有效的时间点");

  return withTransaction(deps.pool, async (client) => {
    const run = await lockRunByOrder(client, id);
    if (run === null) throw apiError.notFound("这条运行不存在或无权访问");

    // 取件属于「正在跑」这件事的一部分：scope=progress 已经覆盖 running/stopping。
    const guard = await requireLease(client, {
      runId: run.id,
      workerId: input.workerId,
      fence: input.fence,
      scope: "progress",
      now,
    });

    if (sessionId !== null) {
      const sessions = await client.query<{ native_session_id: string }>(
        `SELECT native_session_id FROM run_sessions
          WHERE run_id = $1 AND attempt = $2`,
        [run.id, guard.attempt],
      );
      const current = sessions.rows[0]?.native_session_id ?? null;
      if (current !== null && current !== sessionId) {
        throw new ApiError("CONFLICT", "这次取件来自一个不是当前会话的身份", {
          runId: run.id,
          attempt: guard.attempt,
          reason: "stale-session" satisfies InboxRejectionCode,
        });
      }
    }

    // `AND m.attempt = $2`：取件必须只认当前这一次尝试。少了它，新尝试的
    // runner 会领到上一次尝试留下的答复，交回执时又被 `stale-session` 拒掉，
    // 于是每次轮询都重复投递同一条旧答复。
    const queued = await client.query<MessageRow>(
      `SELECT ${MESSAGE_COLUMNS} ${MESSAGE_JOIN}
        WHERE m.run_id = $1 AND m.attempt = $2 AND m.delivery_state = 'queued'
        ORDER BY m.answered_at, m.id
        FOR UPDATE OF m`,
      [run.id, guard.attempt],
    );

    const handed: InboxMessage[] = [];
    for (const row of queued.rows) {
      // 过期先于交货：请求的截止时刻已过，这条答复已经没有可裁决的内容了。
      const expires = await client.query<{ expires_at: Date }>(
        "SELECT expires_at FROM run_permission_requests WHERE id = $1",
        [row.request_id],
      );
      const expiresAt = expires.rows[0]?.expires_at;
      if (expiresAt !== undefined && expiresAt.getTime() <= now.getTime()) {
        await client.query(
          `UPDATE run_inbox_messages
              SET delivery_state = 'expired',
                  receipt = $2::jsonb,
                  receipt_at = $3
            WHERE id = $1 AND delivery_state = 'queued'`,
          [
            row.id,
            JSON.stringify({ handOffs: handOffsOf(row.receipt), outcome: "expired", detail: "请求在投递之前就已经过期" }),
            now,
          ],
        );
        // 请求本身也要落定为 expired。只标消息的话，`recordReceipt` 之后仍会
        // 查到这条 `answered` 的请求，工单永远回不到 running。
        await settleRequest(client, row.request_id, "expired");
        continue;
      }

      const handOffs = Math.min(handOffsOf(row.receipt) + 1, MAX_HAND_OFFS);
      const receipt = {
        ...(typeof row.receipt === "object" && row.receipt !== null ? (row.receipt as Record<string, unknown>) : {}),
        handOffs,
        lastHandOffAt: now.toISOString(),
      };
      const updated = await client.query<MessageRow>(
        `UPDATE run_inbox_messages
            SET receipt = $2::jsonb, receipt_at = $3
          WHERE id = $1 AND delivery_state = 'queued'
          RETURNING id`,
        [row.id, JSON.stringify(receipt), now],
      );
      if ((updated.rowCount ?? 0) === 0) continue;
      handed.push(
        toMessage({
          ...row,
          receipt,
          receipt_at: now,
        }),
      );
    }

    const pending = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM run_permission_requests
        WHERE run_id = $1 AND state = 'pending'`,
      [run.id],
    );

    return {
      runId: run.id,
      attempt: guard.attempt,
      messages: handed,
      stillWaiting: Number(pending.rows[0]?.count ?? "0") > 0,
    };
  });
}

/* ================================================================== */
/* 回执                                                                */
/* ================================================================== */

/**
 * runner 交回执：这条答复到底送到没有。
 *
 * 只有 `delivered` 会推工单——而且只在「没有别的未决请求」时推。`unknown`
 * 与 `expired` 都留在原地等人对账：前者不能自动重发，后者交给 RP-G05 收尾。
 */
export async function recordReceipt(
  deps: InboxDeliveryDeps,
  principal: Principal,
  runId: string,
  messageId: string,
  input: ReceiptInput,
): Promise<ReceiptRecord> {
  if (principal.kind !== INBOX_REPORTER_KIND) {
    throw apiError.forbidden("只有运行方可以交回执");
  }

  const id = assertUuid(runId, "runId");
  const messageUuid = assertUuid(messageId, "messageId");
  const outcome = assertOutcome(input.outcome);
  const detail = optionalDetail(input.detail);
  const nativeRequestId = optionalNativeId(input.nativeRequestId);

  const now = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) throw apiError.internal("now 不是有效的时间点");

  return withTransaction(deps.pool, async (client) => {
    const run = await lockRunByOrder(client, id);
    if (run === null) throw apiError.notFound("这条运行不存在或无权访问");

    const order = await lockOrder(client, run.project_id, run.work_order_id);
    if (order === null) throw apiError.internal("运行指向的工单不存在");

    // 运行已经结束就不必再看租约：那时租约多半也已经因用途不符被拒，
    // 用「租约用途不对」去回答「运行已经结束」会把人引到错误的方向。
    if ((TERMINAL_RUN_STATES as readonly string[]).includes(run.state) && input.outcome === "delivered") {
      throw new ApiError("CONFLICT", `这条运行已经结束（${run.state}），送到也无处可跑`, {
        runId: run.id,
        state: run.state,
        reason: "run-terminal" satisfies InboxRejectionCode,
      });
    }

    const guard = await requireLease(client, {
      runId: run.id,
      workerId: input.workerId,
      fence: input.fence,
      scope: "progress",
      now,
    });

    const message = await lockMessage(client, messageUuid, run.id);
    if (message === null) throw apiError.notFound("这条答复不存在");

    // 旧会话送不回答案：答复属于另一次尝试，新会话拿到它就是一条新指令。
    if (message.attempt !== guard.attempt) {
      throw new ApiError("CONFLICT", "这条答复属于另一次尝试，当前会话不能替它交回执", {
        messageId: message.id,
        attempt: message.attempt,
        currentAttempt: guard.attempt,
        reason: "stale-session" satisfies InboxRejectionCode,
      });
    }

    if (nativeRequestId !== null && nativeRequestId !== message.native_request_id) {
      throw new ApiError("CONFLICT", "回执说的原生请求与这条答复对不上", {
        messageId: message.id,
        expected: message.native_request_id,
        received: nativeRequestId,
        reason: "request-mismatch" satisfies InboxRejectionCode,
      });
    }

    // 重复回执：同一条结果读回原来那条，不写第二次。
    if (message.delivery_state !== "queued") {
      const settled = message.delivery_state as InboxDeliveryState;
      if (settled === outcome) {
        const requestState = await readRequestState(client, message.request_id);
        return {
          messageId: message.id,
          requestId: message.request_id,
          runId: run.id,
          projectId: run.project_id,
          workOrderId: run.work_order_id,
          outcome,
          deliveryState: settled,
          requestState,
          deliveredAt: message.delivered_at === null ? null : message.delivered_at.toISOString(),
          workOrderStateBefore: order.state,
          workOrderStateAfter: order.state,
          workOrderVersion: order.version,
          replayed: true,
        };
      }
      throw new ApiError("CONFLICT", "这条答复已经有一份不同的回执", {
        messageId: message.id,
        settled,
        incoming: outcome,
        reason: "receipt-conflict" satisfies InboxRejectionCode,
      });
    }

    // 还没被取走就交回执：说明 runner 在报告一件它没被交办的事。
    const handOffs = handOffsOf(message.receipt);
    if (handOffs === 0) {
      throw new ApiError("CONFLICT", "这条答复还没被取走，谈不上送达结果", {
        messageId: message.id,
        handOffs,
        reason: "not-awaiting-receipt" satisfies InboxRejectionCode,
      });
    }

    const receipt = {
      ...(typeof message.receipt === "object" && message.receipt !== null
        ? (message.receipt as Record<string, unknown>)
        : {}),
      handOffs,
      outcome,
      detail,
      settledAt: now.toISOString(),
    };

    const deliveredAt = outcome === "delivered" ? now : null;
    const updated = await client.query(
      `UPDATE run_inbox_messages
          SET delivery_state = $2,
              delivered_at = $3,
              receipt = $4::jsonb,
              receipt_at = $5
        WHERE id = $1 AND delivery_state = 'queued'`,
      [message.id, outcome, deliveredAt, JSON.stringify(receipt), now],
    );
    if ((updated.rowCount ?? 0) === 0) {
      throw new ApiError("CONFLICT", "这条答复在你交回执的同时被别人处理了", {
        messageId: message.id,
        reason: "receipt-conflict" satisfies InboxRejectionCode,
      });
    }

    const requestState = outcome === "delivered"
      ? await settleRequest(client, message.request_id, "delivered")
      : outcome === "expired"
        ? await settleRequest(client, message.request_id, "expired")
        : await readRequestState(client, message.request_id);

    let workOrderStateAfter = order.state;
    let workOrderVersion = order.version;

    // 只有确认送到才推工单，而且只在没有别的未决请求时推。
    if (outcome === "delivered" && order.state === WORK_ORDER_WAITING_INPUT) {
      const open = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM run_permission_requests
          WHERE run_id = $1 AND state IN ('pending', 'answered')`,
        [run.id],
      );
      const outstanding = Number(open.rows[0]?.count ?? "0");
      if (outstanding > 0) {
        // 还有一条没落地。工单继续等，否则第二条就成了「在跑的时候还在等人」。
      } else {
        try {
          assertTransition({
            from: order.state,
            event: "answer",
            mode: "agent",
            actorKind: "system",
          });
        } catch (error) {
          if (!(error instanceof IllegalTransitionError)) throw error;
          // 状态机说这一步不成立：工单在取件与回执之间被别的写推走了。
          throw new ApiError(
            "CONFLICT",
            `工单当前处于 ${order.state}，送到答复也无法把它推回 running`,
            {
              workOrderId: run.work_order_id,
              state: order.state,
              event: "answer",
              reason: error.reason,
            },
          );
        }
        const moved = await client.query(
          `UPDATE work_orders SET state = $3, version = version + 1, updated_at = $4
            WHERE project_id = $1 AND id = $2`,
          [run.project_id, run.work_order_id, WORK_ORDER_RUNNING, now],
        );
        if ((moved.rowCount ?? 0) > 0) {
          workOrderStateAfter = WORK_ORDER_RUNNING;
          workOrderVersion = order.version + 1;
        }
      }
    }

    await appendProjectEvent(client, {
      projectId: run.project_id,
      type: outcome === "delivered" ? INBOX_DELIVERED_EVENT : INBOX_RECEIPT_EVENT,
      resourceId: message.id,
      version: 1,
      summary: {
        outcome,
        requestId: message.native_request_id,
        deliveryState: outcome,
        requestState,
        workOrderStateBefore: order.state,
        workOrderStateAfter,
        workOrderVersion,
        handOffs,
        detail,
      },
    });

    return {
      messageId: message.id,
      requestId: message.request_id,
      runId: run.id,
      projectId: run.project_id,
      workOrderId: run.work_order_id,
      outcome,
      deliveryState: outcome,
      requestState,
      deliveredAt: deliveredAt === null ? null : deliveredAt.toISOString(),
      workOrderStateBefore: order.state,
      workOrderStateAfter,
      workOrderVersion,
      replayed: false,
    };
  });
}

async function readRequestState(
  reader: Pick<PoolClient, "query">,
  requestId: string,
): Promise<InboxRequestState> {
  const result = await reader.query<{ state: string }>(
    "SELECT state FROM run_permission_requests WHERE id = $1",
    [requestId],
  );
  const state = result.rows[0]?.state;
  if (state === undefined) throw apiError.internal("答复指向的请求不存在");
  return state as InboxRequestState;
}

/**
 * 把请求推到它的终态。
 *
 * 已经不在 `pending` / `answered` 的请求不动：它可能是被 G05 收掉的，也可能是
 * 诊断。这里只做「一步」推进，绝不回头。
 */
async function settleRequest(
  client: PoolClient,
  requestId: string,
  next: InboxRequestState,
): Promise<InboxRequestState> {
  const updated = await client.query<{ state: string }>(
    `UPDATE run_permission_requests
        SET state = $2
      WHERE id = $1 AND state IN ('pending', 'answered')
      RETURNING state`,
    [requestId, next],
  );
  const state = updated.rows[0]?.state;
  if (state !== undefined) return state as InboxRequestState;
  return readRequestState(client, requestId);
}

/* ================================================================== */
/* 给别的模块用的判定                                                    */
/* ================================================================== */

/** 这条运行还有没有「人答了但没送到」的东西。 */
export async function pendingDelivery(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
): Promise<number> {
  const result = await reader.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM run_inbox_messages
      WHERE run_id = $1 AND delivery_state = 'queued'`,
    [runId],
  );
  return Number(result.rows[0]?.count ?? "0");
}

/** 这条运行的答复里有没有送没送不知道的：有就等对账，不能自动重发。 */
export async function uncertainDelivery(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
): Promise<number> {
  const result = await reader.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM run_inbox_messages
      WHERE run_id = $1 AND delivery_state = 'unknown'`,
    [runId],
  );
  return Number(result.rows[0]?.count ?? "0");
}

/**
 * 这条运行的收件箱是不是已经空了——「没有人在等，也没有东西在路上」。
 *
 * RP-Q06 的对账与 RP-G05 的到期收尾都问这一句：只有它成立，一条运行才算
 * 真的没有未完成的干预。
 */
export async function inboxIsQuiet(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
): Promise<boolean> {
  const result = await reader.query<{ count: string }>(
    `SELECT (
       (SELECT count(*) FROM run_permission_requests
         WHERE run_id = $1 AND state IN ('pending', 'answered')) +
       (SELECT count(*) FROM run_inbox_messages
         WHERE run_id = $1 AND delivery_state = 'queued')
     )::text AS count`,
    [runId],
  );
  return Number(result.rows[0]?.count ?? "0") === 0;
}

/** 一条答复现在能不能被取走：`queued` 且请求没过期。 */
export function pullableAt(
  message: { deliveryState: string },
  expiresAt: string | Date,
  at: Date = new Date(),
): boolean {
  if (message.deliveryState !== "queued") return false;
  const expires = typeof expiresAt === "string" ? Date.parse(expiresAt) : expiresAt.getTime();
  return Number.isFinite(expires) && expires > at.getTime();
}

export { INBOX_REQUEST_STATES };
export type { InboxRequestState };
