/**
 * 权限答复：把「人点了允许」变成一条待投递的答复，而不是一次立刻生效的放行。
 *
 * 一条权限请求被登记之后（RP-Q09），人在界面上从原生发布的那几个选项里挑一个。
 * 这个动作在控制面里必须落成三样东西：
 *
 *  1. **一行答复**（`run_inbox_messages`），带上选中的选项、它等于什么决定，
 *     以及是谁在什么时候答的。一次授权必须能追到一个人。
 *  2. **请求行从 `pending` 走到 `answered`**，从此不再是「在等人」。
 *  3. **一条项目事件**，让时间线里出现「人已经答了」。
 *
 * 四件容易做错的事，每件决定了下面的一段代码：
 *
 *  1. **答复不等于送达，所以工单不动。**
 *     控制面写好一行答复时，runner 可能正好断线。如果此时就把工单推回
 *     `running`，界面上会显示「在跑」，而 Agent 其实还在原地等一个永远
 *     不会到的答案。推进是 RP-Q11 拿到投递收据之后的事，不是这里的事。
 *     这条是整个模块最要紧的一条：本函数**不碰工单状态**。
 *
 *  2. **只能从原生发布的选项里挑。**
 *     一个不在 `options` 里的值，意味着控制面凭空造了一次授权。这比拒绝
 *     更糟：界面上看起来一切正常，而原生侧收到一个它没发过的决定。
 *     所以 `decision` 必须先解析成那次请求里的某一个选项，解析不上就拒。
 *
 *  3. **过期、越权、重复都不能取得额外授权。**
 *     过期：原生声明的截止时刻已过，人答的是一道已经撤掉的题。
 *     越权：答复等于允许机器执行命令，是与派工同一类的权力。
 *     重复：一次请求只有一个授权边界，第二次答复撞唯一键。
 *
 *  4. **同一个人重发同一份答复不是冲突。**
 *     双击、刷新后重提交、两条连接同时返回，都会让同一份答复到达两次。
 *     这不是第二份授权，读回原来那一行并标 `replayed` 即可；但换了选项
 *     或换了人，就是真的第二次决定，必须拒。
 *
 * 本模块不做的事：
 *  - 不登记请求（RP-Q09）。
 *  - 不投递、不收回执、不推进工单（RP-Q11）。
 *  - 不把过期请求转态（交给对账 / watchdog，见 RP-Q06 与 G05）。
 */

import type { Pool, PoolClient } from "pg";

import { ApiError, apiError } from "../http/errors.ts";
import { lockRunByOrder } from "../db/lock-order.ts";
import type { Principal } from "../auth/principal.ts";
import { withTransaction } from "../db/pool.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { requireProjectRole } from "../auth/project-guard.ts";
import type { ProjectPermission } from "../auth/project-guard.ts";
import {
  INBOX_REQUEST_STATES,
  PERMISSION_OPTION_KINDS,
  WIDENING_OPTION_KINDS,
  type InboxRequestState,
  type PermissionOption,
  type PermissionOptionKind,
} from "./register-permission.ts";

/**
 * 答复权限请求是一项派工侧的权力。
 *
 * 「允许这条命令在这台机器上跑」与「把这张工单派到这台机器上」是同一类
 * 权力：两者都决定机器接下来做什么，而不是决定文档里写了什么。
 * 用 `workOrder.write` 会让任何能改一段文字的人也能放行一条命令。
 */
export const ANSWER_PERMISSION: ProjectPermission = "workOrder.dispatch";

/** 只有人能答复。机器与协调者没有「看过」这件事。 */
export const ANSWERER_KIND = "human";

/** 只有处于这个状态的请求可以答复。 */
export const ANSWERABLE_REQUEST_STATES: readonly InboxRequestState[] = ["pending"];

/** 答复的投递状态。与 054 的 `run_inbox_messages_delivery_known` 对齐。 */
export const INBOX_DELIVERY_STATES = ["queued", "delivered", "unknown", "expired"] as const;

export type InboxDeliveryState = (typeof INBOX_DELIVERY_STATES)[number];

/** 答复被拒的几种情况。挂在 `CONFLICT` 的 `details.reason` 上。 */
export const ANSWER_REJECTION_CODES = [
  /** 请求已经被答过了。 */
  "request-not-pending",
  /** 请求到点时还没有人答。 */
  "request-expired",
  /** 请求从来没在等人（诊断 / 已被抑制）。 */
  "request-inert",
  /** 运行已经结束，答了也没有进程会收到。 */
  "run-terminal",
  /** 运行正在停止，停止优先于人答。 */
  "run-stopping",
  /** 挑的选项不在原生发布的那几个里。 */
  "unknown-option",
  /** 挑的是永久批准类选项。 */
  "widening-option",
  /** 已经有一份不同的答复存在。 */
  "answer-conflict",
  /** 工单不在等待输入，或版本对不上。 */
  "work-order-moved",
] as const;

export type AnswerRejectionCode = (typeof ANSWER_REJECTION_CODES)[number];

/** 答复被接受时追加的项目事件。 */
export const PERMISSION_ANSWERED_EVENT = "run.permission_answered" as const;

export const MAX_ANSWER_NOTE_LENGTH = 500;
export const MAX_OPTION_ID_LENGTH = 200;
export const DEFAULT_ANSWER_PAGE_SIZE = 20;
export const MAX_ANSWER_PAGE_SIZE = 100;

const WORK_ORDER_WAITING_INPUT = "waiting_input";
const TERMINAL_RUN_STATES = ["finished", "lost", "canceled"] as const;

/* ================================================================== */
/* 类型                                                                */
/* ================================================================== */

export interface AnswerPermissionInput {
  /** 请求 id（本系统的 uuid）。 */
  requestId: string;
  /**
   * 人选的那一个。优先按原生发布的 `option.id` 解析；也接受一个
   * `kind`（`allow` / `deny` / `deny_and_interrupt`），但那一类必须唯一。
   */
  decision: string;
  /** 人看到的工单版本。工单已经不在等待输入时这个值会过期。 */
  expectedVersion: number;
  /** 可选的一句话，给人看的，会脱敏。 */
  note?: string | null;
}

export interface PermissionAnswer {
  messageId: string;
  requestId: string;
  nativeRequestId: string;
  runId: string;
  projectId: string;
  workOrderId: string;
  attempt: number;
  /** 人点的那一个按钮。 */
  optionId: string;
  /** 那个按钮等于什么。 */
  decision: PermissionOptionKind;
  deliveryState: InboxDeliveryState;
  answeredBy: string;
  answeredAt: string;
  deliveredAt: string | null;
  /** 答复之后请求行所处的状态。 */
  requestState: InboxRequestState;
  /** 工单状态——答复**不**改它，所以这里永远是 `waiting_input`。 */
  workOrderState: string;
  workOrderVersion: number;
  /** 同一个人重发了同一份答复：读回原来那行，没有写第二行。 */
  replayed: boolean;
}

export interface AnswerPermissionDeps {
  pool: Pool;
  now?: () => Date;
  newId?: () => string;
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

interface RequestRow {
  id: string;
  project_id: string;
  run_id: string;
  work_order_id: string;
  attempt: number;
  native_request_id: string;
  options: unknown;
  state: string;
  expires_at: Date;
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
}

const REQUEST_COLUMNS = `id, project_id, run_id, work_order_id, attempt,
       native_request_id, options, state, expires_at`;

const MESSAGE_COLUMNS = `id, project_id, run_id, request_id, attempt, option_id, decision,
       delivery_state, answered_by, answered_at, delivered_at`;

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

function nonBlank(raw: unknown, field: string, maxLength: number): string {
  if (typeof raw !== "string") {
    throw apiError.validation(`${field} 必须是字符串`, { field });
  }
  const value = raw.trim();
  if (value === "") throw apiError.validation(`${field} 不能为空`, { field });
  if (value.length > maxLength) {
    throw apiError.validation(`${field} 不能超过 ${maxLength} 个字符`, { field });
  }
  return value;
}

function optionalNote(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw apiError.validation("note 必须是字符串", { field: "note" });
  }
  const value = raw.trim();
  if (value === "") return null;
  if (value.length > MAX_ANSWER_NOTE_LENGTH) {
    throw apiError.validation(`note 不能超过 ${MAX_ANSWER_NOTE_LENGTH} 个字符`, { field: "note" });
  }
  return value;
}

function assertExpectedVersion(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1) {
    throw apiError.validation("expectedVersion 必须是正整数", { field: "expectedVersion" });
  }
  return raw;
}

/* ================================================================== */
/* 选项解析                                                            */
/* ================================================================== */

function publishedOptions(raw: unknown): PermissionOption[] {
  if (!Array.isArray(raw)) return [];
  const out: PermissionOption[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const candidate = item as { id?: unknown; label?: unknown; kind?: unknown };
    if (typeof candidate.id !== "string" || typeof candidate.label !== "string") continue;
    if (!(PERMISSION_OPTION_KINDS as readonly string[]).includes(candidate.kind as string)) continue;
    out.push({
      id: candidate.id,
      label: candidate.label,
      kind: candidate.kind as PermissionOptionKind,
    });
  }
  return out;
}

/**
 * 把人选的那个值解析成原生发布的一个选项。
 *
 * 先按 `id` 精确匹配——那是按钮本身。匹配不上再试 `kind`，但只允许唯一
 * 的那个：两个 `allow` 并存时「允许」是有歧义的，歧义不能变成一次授权。
 * 永久批准类（`acceptForSession` 等）即使出现在选项里也一律拒：RP-Q09
 * 不该让它们进来，这里再挡一次是因为「不该发生」不等于「不会发生」。
 */
function resolveOption(options: readonly PermissionOption[], decision: string): PermissionOption {
  if ((WIDENING_OPTION_KINDS as readonly string[]).includes(decision)) {
    throw new ApiError("CONFLICT", "永久批准类选项不构成一次授权，控制面不接受", {
      reason: "widening-option" satisfies AnswerRejectionCode,
      decision,
      allowed: options.map((option) => option.id),
    });
  }

  const byId = options.find((option) => option.id === decision);
  if (byId !== undefined) return byId;

  if ((PERMISSION_OPTION_KINDS as readonly string[]).includes(decision)) {
    const sameKind = options.filter((option) => option.kind === decision);
    if (sameKind.length === 1) return sameKind[0]!;
    if (sameKind.length > 1) {
      throw apiError.validation(
        `原生发布了 ${sameKind.length} 个 ${decision} 选项，必须按选项 id 指定是哪一个`,
        { field: "decision", candidates: sameKind.map((option) => option.id) },
      );
    }
  }

  throw new ApiError("CONFLICT", "这个选项不在原生这次发布的清单里", {
    reason: "unknown-option" satisfies AnswerRejectionCode,
    decision,
    allowed: options.map((option) => option.id),
  });
}

/* ================================================================== */
/* 锁与读                                                              */
/* ================================================================== */

async function lockOrder(client: PoolClient, projectId: string, workOrderId: string): Promise<OrderRow | null> {
  const result = await client.query<OrderRow>(
    "SELECT state, version FROM work_orders WHERE project_id = $1 AND id = $2 FOR UPDATE",
    [projectId, workOrderId],
  );
  return result.rows[0] ?? null;
}

async function lockRun(client: PoolClient, runId: string): Promise<RunRow | null> {
  const result = await client.query<RunRow>(
    `SELECT id, project_id, work_order_id, state FROM runs WHERE id = $1 FOR UPDATE`,
    [runId],
  );
  return result.rows[0] ?? null;
}

async function lockRequest(client: PoolClient, requestId: string, runId: string): Promise<RequestRow | null> {
  const result = await client.query<RequestRow>(
    `SELECT ${REQUEST_COLUMNS} FROM run_permission_requests
      WHERE id = $1 AND run_id = $2 FOR UPDATE`,
    [requestId, runId],
  );
  return result.rows[0] ?? null;
}

async function readMessageForRequest(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  requestId: string,
): Promise<MessageRow | null> {
  const result = await reader.query<MessageRow>(
    `SELECT ${MESSAGE_COLUMNS} FROM run_inbox_messages WHERE request_id = $1`,
    [requestId],
  );
  return result.rows[0] ?? null;
}

function toAnswer(
  row: MessageRow,
  extras: {
    requestState: InboxRequestState;
    workOrderState: string;
    workOrderVersion: number;
    workOrderId: string;
    replayed: boolean;
    nativeRequestId: string;
  },
): PermissionAnswer {
  return {
    messageId: row.id,
    requestId: row.request_id,
    nativeRequestId: extras.nativeRequestId,
    runId: row.run_id,
    projectId: row.project_id,
    workOrderId: extras.workOrderId,
    attempt: row.attempt,
    optionId: row.option_id,
    decision: row.decision as PermissionOptionKind,
    deliveryState: row.delivery_state as InboxDeliveryState,
    answeredBy: row.answered_by,
    answeredAt: row.answered_at.toISOString(),
    deliveredAt: row.delivered_at === null ? null : row.delivered_at.toISOString(),
    requestState: extras.requestState,
    workOrderState: extras.workOrderState,
    workOrderVersion: extras.workOrderVersion,
    replayed: extras.replayed,
  };
}

/* ================================================================== */
/* 写                                                                  */
/* ================================================================== */

/**
 * 人对一条权限请求的答复。
 *
 * 成功之后：请求行 `pending → answered`、写一行 `queued` 的答复、
 * 追加一条项目事件。**工单状态不动**——它还在等人，只是「等的人已经答了，
 * 等的是 runner 来取」。
 */
export async function answerPermissionRequest(
  deps: AnswerPermissionDeps,
  principal: Principal,
  runId: string,
  input: AnswerPermissionInput,
): Promise<PermissionAnswer> {
  if (principal.kind !== ANSWERER_KIND) {
    throw apiError.forbidden("只有登录的人可以答复权限请求");
  }

  const id = assertUuid(runId, "runId");
  const requestUuid = assertUuid(input.requestId, "requestId");
  const decision = nonBlank(input.decision, "decision", MAX_OPTION_ID_LENGTH);
  const expectedVersion = assertExpectedVersion(input.expectedVersion);
  const note = optionalNote(input.note);

  const now = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) throw apiError.internal("now 不是有效的时间点");

  const newId = deps.newId ?? (() => globalThis.crypto.randomUUID());

  // 先读一眼运行，只为拿到项目——鉴权要在任何写之前完成。
  const probe = await deps.pool.query<RunRow>(
    `SELECT id, project_id, work_order_id, state FROM runs WHERE id = $1`,
    [id],
  );
  const probeRun = probe.rows[0];
  if (probeRun === undefined) throw apiError.notFound("这条运行不存在或无权访问");
  await requireProjectRole(deps, principal, probeRun.project_id, ANSWER_PERMISSION);

  return withTransaction(deps.pool, async (client) => {
    const run = await lockRunByOrder(client, id);
    if (run === null) throw apiError.notFound("这条运行不存在或无权访问");

    const order = await lockOrder(client, run.project_id, run.work_order_id);
    if (order === null) throw apiError.internal("运行指向的工单不存在");

    const request = await lockRequest(client, requestUuid, id);
    if (request === null) throw apiError.notFound("这条权限请求不存在");

    // 同一份答复重发：读回原行。换选项或换人则是第二次决定，往下走会撞唯一键。
    const existing = await readMessageForRequest(client, request.id);
    if (existing !== null) {
      if (existing.answered_by === principal.id && existing.option_id === decision) {
        return toAnswer(existing, {
          requestState: request.state as InboxRequestState,
          workOrderState: order.state,
          workOrderVersion: order.version,
          workOrderId: run.work_order_id,
          replayed: true,
          nativeRequestId: request.native_request_id,
        });
      }
      throw new ApiError("CONFLICT", "这条请求已经有一份不同的答复，改主意要重新提问", {
        requestId: request.id,
        reason: "answer-conflict" satisfies AnswerRejectionCode,
        answeredBy: existing.answered_by,
        answeredOptionId: existing.option_id,
      });
    }

    // 运行侧的两个前提：结束了的运行没有进程收答复，正在停止的运行不该再放行。
    if ((TERMINAL_RUN_STATES as readonly string[]).includes(run.state)) {
      throw new ApiError("CONFLICT", `这条运行已经结束（${run.state}），答复无处投递`, {
        runId: run.id,
        state: run.state,
        reason: "run-terminal" satisfies AnswerRejectionCode,
      });
    }
    if (run.state === "stopping") {
      throw new ApiError("CONFLICT", "这条运行正在停止，停止优先于放行", {
        runId: run.id,
        state: run.state,
        reason: "run-stopping" satisfies AnswerRejectionCode,
      });
    }

    // 请求侧的两个前提：还得在等人，而且还没到点。
    if (!(ANSWERABLE_REQUEST_STATES as readonly string[]).includes(request.state as InboxRequestState)) {
      const inert = request.state === "diagnostic" || request.state === "expired";
      throw new ApiError(
        "CONFLICT",
        inert
          ? `这条请求从来没有在等人（${request.state}），答复无意义`
          : `这条请求已经不在等待（${request.state}）`,
        {
          requestId: request.id,
          state: request.state,
          reason: inert
            ? ("request-inert" satisfies AnswerRejectionCode)
            : ("request-not-pending" satisfies AnswerRejectionCode),
        },
      );
    }
    if (request.expires_at.getTime() <= now.getTime()) {
      throw new ApiError("CONFLICT", "这条请求在原生侧已经过期，没有可裁决的内容了", {
        requestId: request.id,
        expiresAt: request.expires_at.toISOString(),
        now: now.toISOString(),
        reason: "request-expired" satisfies AnswerRejectionCode,
      });
    }

    // 工单必须还在等人，而且是人看到的那个版本。
    if (order.state !== WORK_ORDER_WAITING_INPUT) {
      throw new ApiError("CONFLICT", `工单当前处于 ${order.state}，已经不在等待输入`, {
        state: order.state,
        reason: "work-order-moved" satisfies AnswerRejectionCode,
      });
    }
    if (order.version !== expectedVersion) {
      throw new ApiError("STALE_VERSION", "工单在你答复之前变过了，请刷新后重新确认", {
        expectedVersion,
        actualVersion: order.version,
        reason: "work-order-moved" satisfies AnswerRejectionCode,
      });
    }

    const option = resolveOption(publishedOptions(request.options), decision);

    // 条件更新：只有还在 pending 的那一行能变成 answered。
    const parked = await client.query(
      `UPDATE run_permission_requests
          SET state = 'answered'
        WHERE id = $1 AND run_id = $2 AND state = 'pending'`,
      [request.id, id],
    );
    if ((parked.rowCount ?? 0) === 0) {
      throw new ApiError("CONFLICT", "这条请求在你答复的同时被别人处理了", {
        requestId: request.id,
        reason: "request-not-pending" satisfies AnswerRejectionCode,
      });
    }

    const inserted = await client.query<MessageRow>(
      `INSERT INTO run_inbox_messages
         (id, project_id, run_id, request_id, attempt, option_id, decision,
          delivery_state, answered_by, answered_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', $8, $9)
       RETURNING ${MESSAGE_COLUMNS}`,
      [
        newId(),
        run.project_id,
        run.id,
        request.id,
        request.attempt,
        option.id,
        option.kind,
        principal.id,
        now,
      ],
    );
    const row = inserted.rows[0];
    if (row === undefined) throw apiError.internal("答复行没有写进去");

    await appendProjectEvent(client, {
      projectId: run.project_id,
      type: PERMISSION_ANSWERED_EVENT,
      resourceId: request.id,
      version: 1,
      summary: {
        decision: option.kind,
        optionId: option.id,
        requestId: request.native_request_id,
        deliveryState: row.delivery_state,
        answeredBy: principal.id,
        note,
        workOrderState: order.state,
        // 工单版本没变：答复不动工单。
        workOrderVersion: order.version,
      },
    });

    return toAnswer(row, {
      requestState: "answered",
      workOrderState: order.state,
      workOrderVersion: order.version,
      workOrderId: run.work_order_id,
      replayed: false,
      nativeRequestId: request.native_request_id,
    });
  });
}

/* ================================================================== */
/* 读路径                                                              */
/* ================================================================== */

export interface AnswerPermissionDepsRead {
  pool: Pool;
  services?: Parameters<typeof requireProjectRole>[0]["services"];
  integrations?: Parameters<typeof requireProjectRole>[0]["integrations"];
}

async function readRunFor(deps: AnswerPermissionDepsRead, runId: string): Promise<RunRow> {
  const result = await deps.pool.query<RunRow>(
    `SELECT id, project_id, work_order_id, state FROM runs WHERE id = $1`,
    [runId],
  );
  const row = result.rows[0];
  if (row === undefined) throw apiError.notFound("这条运行不存在或无权访问");
  return row;
}

/** 一条请求上的答复；还没人答时返回 null。 */
export async function readPermissionAnswer(
  deps: AnswerPermissionDepsRead,
  principal: Principal,
  runId: string,
  requestId: string,
): Promise<PermissionAnswer | null> {
  const id = assertUuid(runId, "runId");
  const requestUuid = assertUuid(requestId, "requestId");

  const run = await readRunFor(deps, id);
  await requireProjectRole(deps, principal, run.project_id, "workOrder.read");

  const result = await deps.pool.query<MessageRow & { native_request_id: string; request_state: string; order_state: string; order_version: number }>(
    `SELECT m.id, m.project_id, m.run_id, m.request_id, m.attempt, m.option_id, m.decision,
            m.delivery_state, m.answered_by, m.answered_at, m.delivered_at,
            r.native_request_id, r.state AS request_state,
            o.state AS order_state, o.version AS order_version
       FROM run_inbox_messages m
       JOIN run_permission_requests r ON r.id = m.request_id
       JOIN work_orders o ON o.project_id = m.project_id AND o.id = r.work_order_id
      WHERE m.request_id = $1 AND m.run_id = $2`,
    [requestUuid, id],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  return toAnswer(row, {
    requestState: row.request_state as InboxRequestState,
    workOrderState: row.order_state,
    workOrderVersion: row.order_version,
    workOrderId: run.work_order_id,
    replayed: false,
    nativeRequestId: row.native_request_id,
  });
}

export interface ListAnswersOptions {
  deliveryState?: InboxDeliveryState;
  limit?: number;
}

/** 一条运行上的全部答复，新的在前。 */
export async function listPermissionAnswers(
  deps: AnswerPermissionDepsRead,
  principal: Principal,
  runId: string,
  options: ListAnswersOptions = {},
): Promise<PermissionAnswer[]> {
  const id = assertUuid(runId, "runId");
  const run = await readRunFor(deps, id);
  await requireProjectRole(deps, principal, run.project_id, "workOrder.read");

  const limit = options.limit ?? DEFAULT_ANSWER_PAGE_SIZE;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_ANSWER_PAGE_SIZE) {
    throw apiError.validation(`limit 必须是 1 到 ${MAX_ANSWER_PAGE_SIZE} 之间的整数`, {
      field: "limit",
    });
  }
  const deliveryState = options.deliveryState;
  if (
    deliveryState !== undefined &&
    !(INBOX_DELIVERY_STATES as readonly string[]).includes(deliveryState)
  ) {
    throw apiError.validation(`deliveryState 必须是 ${INBOX_DELIVERY_STATES.join(" / ")} 之一`, {
      field: "deliveryState",
      allowed: [...INBOX_DELIVERY_STATES],
    });
  }

  const values: unknown[] = [id];
  let where = "m.run_id = $1";
  if (deliveryState !== undefined) {
    values.push(deliveryState);
    where += ` AND m.delivery_state = $${values.length}`;
  }
  values.push(limit);

  const result = await deps.pool.query<
    MessageRow & { native_request_id: string; request_state: string; order_state: string; order_version: number }
  >(
    `SELECT m.id, m.project_id, m.run_id, m.request_id, m.attempt, m.option_id, m.decision,
            m.delivery_state, m.answered_by, m.answered_at, m.delivered_at,
            r.native_request_id, r.state AS request_state,
            o.state AS order_state, o.version AS order_version
       FROM run_inbox_messages m
       JOIN run_permission_requests r ON r.id = m.request_id
       JOIN work_orders o ON o.project_id = m.project_id AND o.id = r.work_order_id
      WHERE ${where}
      ORDER BY m.answered_at DESC, m.id
      LIMIT $${values.length}`,
    values,
  );

  return result.rows.map((row) =>
    toAnswer(row, {
      requestState: row.request_state as InboxRequestState,
      workOrderState: row.order_state,
      workOrderVersion: row.order_version,
      workOrderId: run.work_order_id,
      replayed: false,
      nativeRequestId: row.native_request_id,
    }),
  );
}

/* ================================================================== */
/* 给别的模块用的判定                                                    */
/* ================================================================== */

/**
 * 这条运行手上有没有「人已经答了、但还没送到」的消息。
 *
 * RP-Q11 的领取接口与 RP-Q06 的对账都问这一句。不吃 principal——
 * 这是内部判定，不是接口。
 */
export async function undeliveredAnswers(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
): Promise<number> {
  const result = await reader.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM run_inbox_messages
      WHERE run_id = $1 AND delivery_state IN ('queued', 'unknown')`,
    [runId],
  );
  return Number(result.rows[0]?.count ?? "0");
}

/**
 * 这条运行是不是「人已经答了、就等 runner 来取」。
 *
 * 与 RP-Q09 的 `hasOpenPermission` 互补：那一句问「在等人」，这一句问
 * 「人在等我们」。工单在两种情况下都该停在 `waiting_input`。
 */
export async function awaitsDelivery(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
): Promise<boolean> {
  const result = await reader.query(
    `SELECT 1 FROM run_inbox_messages
      WHERE run_id = $1 AND delivery_state = 'queued' LIMIT 1`,
    [runId],
  );
  return (result.rowCount ?? 0) > 0;
}

/** 一条请求当前是不是可以答复：在等人、没过期、运行还活着。 */
export function answerableAt(
  request: { state: string; expiresAt: string | Date },
  runState: string,
  at: Date = new Date(),
): boolean {
  if (request.state !== "pending") return false;
  if ((TERMINAL_RUN_STATES as readonly string[]).includes(runState)) return false;
  if (runState === "stopping") return false;
  const expires = typeof request.expiresAt === "string" ? Date.parse(request.expiresAt) : request.expiresAt.getTime();
  return Number.isFinite(expires) && expires > at.getTime();
}

/** 状态词表完全照搬请求表，避免两处各写一份。 */
export { INBOX_REQUEST_STATES };
