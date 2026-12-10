/**
 * 权限请求登记：把「Agent 半路要人点头」变成一条可查的请求行。
 *
 * 原生 Agent 跑到一半会停下来问：「我要执行这条命令 / 改这个文件，允许吗」。
 * 这句话在原生协议里是一个带 requestId 的请求，在控制面里必须变成三样东西：
 *
 *  1. **一条请求行**（`run_permission_requests`），带上原生给的选项、截止时刻，
 *     以及「谁在什么租约下报的」。没有这一行，人事后就查不到「当时问的是什么」。
 *  2. **工单切到 `waiting_input`**，这样排期与派工都看得见这条工单卡在人身上，
 *     而不是卡在机器身上。
 *  3. **一条项目事件**，让时间线里出现「它在等一个人」这个转折点。
 *
 * 四件容易做错的事，每件决定了下面的一段代码：
 *
 *  1. **重复上报必须是同一行。**
 *     原生会重发同一个 requestId——网络抖动、runner 重启后回放、两条连接
 *     同时收到同一个事件。所以幂等键是
 *     `(run_id, native_session_id, native_request_id)` 上的唯一键：
 *     第二次上报撞索引，读回原来那行并标 `replayed`，而不是多出一条
 *     「同一个问题问了两次」。
 *
 *  2. **别的会话不能替这条请求插队。**
 *     一条 run 的某次尝试只有一个原生会话（那是 RP-Q04 写下的事实）。
 *     如果上报方声明的 sessionId 与已登记的会话不一致，说明它不是这条运行
 *     的那个进程——拒绝，而不是「反正都是同一台机器」。
 *
 *  3. **没有审批入口时，这是一条诊断，不是一次成功。**
 *     实例的冻结配置里 `approval.request` 为 false 时，原生 Agent 根本无法
 *     中途提问。此时收到一条权限请求，说明 runner 与配置对不上。把它记成
 *     `diagnostic`（不驱动工单状态），运维才看得见「有人试过、但这条路没通」。
 *     这与 RP-Q04 用 `diagnostic` 处理停止意图优先级是同一种做法。
 *
 *  4. **选项原样保存，永久批准类不登记。**
 *     `options` 存原生真的给出的那几个；`acceptForSession` 这类「本次会话内
 *     一直允许」即使原生给了也拒收——永久批准等于一次没人看过的授权，
 *     而这张表的整个意义就是「有人看过」。
 *
 * 本模块不做的事：
 *  - 不保存答复（RP-Q10 写 `run_inbox_messages`）。
 *  - 不投递、不收回执（RP-Q11）。
 *  - 不判过期转态（到点由 RP-Q11 / G05 收尾）。
 */

import type { Pool, PoolClient } from "pg";

import { ApiError, apiError } from "../http/errors.ts";
import { lockRunByOrder } from "../db/lock-order.ts";
import type { Principal } from "../auth/principal.ts";
import { withTransaction } from "../db/pool.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { requireProjectRole, type ServiceGrant } from "../auth/project-guard.ts";
import { requireLease, type LeaseGuard, type LeaseScope } from "./lease.ts";
import { assertTransition } from "@rotaryphone/domain";
import { findForbiddenFields, type ApprovalScope } from "@rotaryphone/contracts";

/** 权限请求只由 Runner 上报。人有浏览器，但没有 run。 */
export const PERMISSION_REPORTER_KIND = "runner";

/** 一条请求的六种状态。与 054 的 `..._state_known` 对齐。 */
export const INBOX_REQUEST_STATES = [
  "pending",
  "answered",
  "delivered",
  "unknown",
  "expired",
  "diagnostic",
] as const;
export type InboxRequestState = (typeof INBOX_REQUEST_STATES)[number];

/**
 * 登记之后这条请求会不会推动工单。
 *
 * `waiting` 是正常路径；另外三种都不动工单，但理由完全不同，所以分开记：
 * 停止意图优先（`suppressed`）、原生说不必（`expired`）、根本没有入口（`diagnostic`）。
 */
export const PERMISSION_DISPOSITIONS = ["waiting", "expired", "diagnostic", "suppressed"] as const;
export type PermissionDisposition = (typeof PERMISSION_DISPOSITIONS)[number];

/**
 * 可以登记的选项语义。与契约的 `HarnessApprovalDecision` 对齐，
 * 外加一个 `deny_and_interrupt`（原生 ADAPTER 里已有这一档）。
 */
export const PERMISSION_OPTION_KINDS = ["allow", "deny", "deny_and_interrupt"] as const;
export type PermissionOptionKind = (typeof PERMISSION_OPTION_KINDS)[number];

/**
 * 明确拒收的「永久批准」类选项。
 *
 * 单独列出来而不是靠「不在允许表里」隐式拒绝，是为了让错误信息说出
 * **为什么**：不是拼错了，而是这类选项不该出现在这张表里。
 */
export const WIDENING_OPTION_KINDS = [
  "acceptForSession",
  "acceptWithExecpolicyAmendment",
  "applyNetworkPolicyAmendment",
] as const;

/** 拒绝留痕的代码。与 054 的诊断分支对齐。 */
export const PERMISSION_REJECTION_CODES = [
  "run-terminal",
  "session-conflict",
  "request-conflict",
  "work-order-not-running",
] as const;
export type PermissionRejectionCode = (typeof PERMISSION_REJECTION_CODES)[number];

export const RUN_PERMISSION_REQUESTED_EVENT = "run.permission_requested";

/** 原生 Agent 无法中途提问时，配置里缺的那个能力位。 */
export const APPROVAL_CAPABILITY = "approval.request" as const;

const MAX_WORKER_ID_LENGTH = 200;
const MAX_NATIVE_ID_LENGTH = 200;
const MAX_SUMMARY_LENGTH = 500;
const MAX_OPTION_ID_LENGTH = 200;
const MAX_OPTION_LABEL_LENGTH = 200;
const MAX_OPTIONS = 16;
const MAX_CLOCK_SKEW_MS = 60_000;

const WORK_ORDER_RUNNING = "running";
const WORK_ORDER_WAITING_INPUT = "waiting_input";

/* ================================================================== */
/* 类型                                                                */
/* ================================================================== */

export interface PermissionOption {
  /** 原生给出的选项标识。答复只能引用它。 */
  id: string;
  /** 给人看的按钮文字。 */
  label: string;
  /** 这个选项等于什么决定。 */
  kind: PermissionOptionKind;
}

export interface RegisterPermissionInput {
  /** 租约持有者，与 fence 一起证明这次上报属于当前 owner。 */
  workerId: string;
  /** 见 RP-Q03；JSON 里可能是数字。 */
  fence: string | number;
  /** 上报方声明的原生会话。必须与已登记的那个一致。 */
  sessionId: string;
  /** 原生请求标识。幂等键的一部分。 */
  requestId: string;
  /** 原生真的给出的选项，顺序原样保留。 */
  options: ReadonlyArray<PermissionOption>;
  /** 原生声明的截止时刻。控制面不改写它。 */
  expiresAt: Date | string;
  /** 原生上报的时刻；省略时用控制面时钟。 */
  observedAt?: Date | string | null;
  /** 这次请求想动什么；省略按 `other`。 */
  scope?: ApprovalScope | null;
  /** 给人看的一句话。**必须已脱敏**：含敏感键的整个请求会被拒。 */
  summary: string;
}

export interface PermissionRegistration {
  requestId: string;
  runId: string;
  projectId: string;
  workOrderId: string;
  attempt: number;
  instanceId: string;
  nativeSessionId: string;
  nativeRequestId: string;
  scope: ApprovalScope;
  summary: string;
  options: PermissionOption[];
  state: InboxRequestState;
  disposition: PermissionDisposition;
  /** 不动工单时，为什么不动。 */
  dispositionReason: string | null;
  expiresAt: string;
  observedAt: string | null;
  recordedAt: string;
  workOrderStateBefore: string | null;
  workOrderStateAfter: string | null;
  /** 同一个原生请求重发：读回原来那行，没有写第二行。 */
  replayed: boolean;
}

export interface RegisterPermissionDeps {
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
  instance_id: string;
  instance_config_version: number;
  state: string;
}

interface RequestRow {
  id: string;
  project_id: string;
  run_id: string;
  work_order_id: string;
  attempt: number;
  instance_id: string;
  worker_id: string;
  fence: string;
  native_session_id: string;
  native_request_id: string;
  scope: string;
  summary: string;
  options: unknown;
  state: string;
  expires_at: Date;
  observed_at: Date | null;
  work_order_state_before: string | null;
  work_order_state_after: string | null;
  recorded_by: string;
  recorded_at: Date;
}

const REQUEST_COLUMNS = `id, project_id, run_id, work_order_id, attempt, instance_id, worker_id, fence,
       native_session_id, native_request_id, scope, summary, options, state, expires_at,
       observed_at, work_order_state_before, work_order_state_after, recorded_by, recorded_at`;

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
    throw apiError.validation(`${field} 必须是非空字符串`, { field });
  }
  const value = raw.trim();
  if (value === "") throw apiError.validation(`${field} 不能为空`, { field });
  if (value.length > maxLength) {
    throw apiError.validation(`${field} 最长 ${maxLength} 个字符`, { field, maxLength });
  }
  return value;
}

function asDate(raw: unknown, field: string): Date {
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) throw apiError.validation(`${field} 不是有效时间`, { field });
    return raw;
  }
  if (typeof raw !== "string") throw apiError.validation(`${field} 必须是时间戳`, { field });
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) throw apiError.validation(`${field} 不是有效时间`, { field });
  return parsed;
}

function optionalDate(raw: unknown, field: string): Date | null {
  if (raw === undefined || raw === null) return null;
  return asDate(raw, field);
}

function asScope(raw: unknown): ApprovalScope {
  if (raw === undefined || raw === null) return "other";
  if (
    raw === "read" ||
    raw === "write" ||
    raw === "execute" ||
    raw === "network" ||
    raw === "other"
  ) {
    return raw;
  }
  throw apiError.validation("scope 必须是 read / write / execute / network / other 之一", {
    field: "scope",
  });
}

/**
 * 校验并归一选项列表。
 *
 * 三条硬规则：至少一个、id 不重复、kind 必须是我们认得的那三档。
 * 永久批准类单独报错，因为这个拒绝本身就是本工单的主张。
 */
function assertOptions(raw: unknown): PermissionOption[] {
  if (!Array.isArray(raw)) {
    throw apiError.validation("options 必须是数组", { field: "options" });
  }
  if (raw.length === 0) {
    throw apiError.validation("options 至少要有一个可选项；没有选项的请求无从裁决", {
      field: "options",
    });
  }
  if (raw.length > MAX_OPTIONS) {
    throw apiError.validation(`options 最多 ${MAX_OPTIONS} 个`, {
      field: "options",
      maxItems: MAX_OPTIONS,
    });
  }

  const seen = new Set<string>();
  const options: PermissionOption[] = [];
  raw.forEach((item, index) => {
    const field = `options[${index}]`;
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw apiError.validation(`${field} 必须是对象`, { field });
    }
    const candidate = item as { id?: unknown; label?: unknown; kind?: unknown };
    const id = nonBlank(candidate.id, `${field}.id`, MAX_OPTION_ID_LENGTH);
    const label = nonBlank(candidate.label, `${field}.label`, MAX_OPTION_LABEL_LENGTH);
    if (seen.has(id)) {
      // 两个同 id 的按钮，答复就指向不明了。
      throw apiError.validation(`${field}.id 与前面的选项重复：${id}`, { field: `${field}.id` });
    }
    seen.add(id);

    if ((WIDENING_OPTION_KINDS as readonly string[]).includes(candidate.kind as string)) {
      throw apiError.validation(
        `${field}.kind=${String(candidate.kind)} 是永久批准类选项，不接受：它等于一次没人看过的授权`,
        { field: `${field}.kind`, rejected: String(candidate.kind) },
      );
    }
    if (!(PERMISSION_OPTION_KINDS as readonly string[]).includes(candidate.kind as string)) {
      throw apiError.validation(`${field}.kind 必须是 ${PERMISSION_OPTION_KINDS.join(" / ")} 之一`, {
        field: `${field}.kind`,
        allowed: [...PERMISSION_OPTION_KINDS],
      });
    }
    options.push({ id, label, kind: candidate.kind as PermissionOptionKind });
  });
  return options;
}

/**
 * 原始协议字段脱敏检查。
 *
 * 契约里的 `FORBIDDEN_WIRE_FIELDS` 是「任何序列化事件里都不许出现的键」。
 * 上报方如果把整包原生事件原样递上来（带着 reasoning / apiKey / token），
 * 这里会把路径逐个指出来，而不是悄悄存进库。
 */
function assertNoForbiddenFields(payload: Record<string, unknown>): void {
  const leaked = findForbiddenFields(payload);
  if (leaked.length > 0) {
    throw apiError.validation(
      `请求里含有不允许落库的敏感字段：${leaked.join("、")}；请先脱敏再上报`,
      { field: "body", forbidden: leaked },
    );
  }
}

/* ================================================================== */
/* 行投影                                                              */
/* ================================================================== */

function toOptions(raw: unknown): PermissionOption[] {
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

function toRegistration(
  row: RequestRow,
  extras: {
    disposition: PermissionDisposition;
    dispositionReason: string | null;
    replayed: boolean;
  },
): PermissionRegistration {
  return {
    requestId: row.id,
    runId: row.run_id,
    projectId: row.project_id,
    workOrderId: row.work_order_id,
    attempt: row.attempt,
    instanceId: row.instance_id,
    nativeSessionId: row.native_session_id,
    nativeRequestId: row.native_request_id,
    scope: row.scope as ApprovalScope,
    summary: row.summary,
    options: toOptions(row.options),
    state: row.state as InboxRequestState,
    disposition: extras.disposition,
    dispositionReason: extras.dispositionReason,
    expiresAt: row.expires_at.toISOString(),
    observedAt: row.observed_at === null ? null : row.observed_at.toISOString(),
    recordedAt: row.recorded_at.toISOString(),
    workOrderStateBefore: row.work_order_state_before,
    workOrderStateAfter: row.work_order_state_after,
    replayed: extras.replayed,
  };
}

/* ================================================================== */
/* 锁与留痕                                                            */
/* ================================================================== */

async function lockRun(client: PoolClient, runId: string): Promise<RunRow | null> {
  const result = await client.query<RunRow>(
    `SELECT id, project_id, work_order_id, instance_id, instance_config_version, state
       FROM runs WHERE id = $1 FOR UPDATE`,
    [runId],
  );
  return result.rows[0] ?? null;
}

async function readRunRow(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
): Promise<RunRow | null> {
  const result = await reader.query<RunRow>(
    `SELECT id, project_id, work_order_id, instance_id, instance_config_version, state
       FROM runs WHERE id = $1`,
    [runId],
  );
  return result.rows[0] ?? null;
}

async function lockWorkOrder(
  client: PoolClient,
  projectId: string,
  workOrderId: string,
): Promise<string | null> {
  const result = await client.query<{ state: string }>(
    "SELECT state FROM work_orders WHERE project_id = $1 AND id = $2 FOR UPDATE",
    [projectId, workOrderId],
  );
  return result.rows[0]?.state ?? null;
}

/**
 * 这条运行当前登记的原生会话。
 *
 * RP-Q04 保证「一次尝试只有一个会话」，所以到这里来比对而不是另立一张表。
 */
async function readSessionId(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
  attempt: number,
): Promise<string | null> {
  const result = await reader.query<{ native_session_id: string }>(
    "SELECT native_session_id FROM run_sessions WHERE run_id = $1 AND attempt = $2",
    [runId, attempt],
  );
  return result.rows[0]?.native_session_id ?? null;
}

async function readRequestByIdentity(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
  nativeSessionId: string,
  nativeRequestId: string,
): Promise<RequestRow | null> {
  const result = await reader.query<RequestRow>(
    `SELECT ${REQUEST_COLUMNS} FROM run_permission_requests
      WHERE run_id = $1 AND native_session_id = $2 AND native_request_id = $3`,
    [runId, nativeSessionId, nativeRequestId],
  );
  return result.rows[0] ?? null;
}

/**
 * 实例的冻结配置里有没有「中途可以提问」这个能力位。
 *
 * 读的是派工时冻结的那个版本（`runs.instance_config_version`），不是实例
 * 当前的配置——否则运维事后再关掉它，历史运行的判断就变了。
 */
async function approvalCapable(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  instanceId: string,
  configVersion: number,
): Promise<boolean> {
  const result = await reader.query<{ capable: boolean }>(
    `SELECT COALESCE((capabilities ->> $3)::boolean, false) AS capable
       FROM harness_instance_versions
      WHERE instance_id = $1::uuid AND version = $2`,
    [instanceId, configVersion, APPROVAL_CAPABILITY],
  );
  return result.rows[0]?.capable === true;
}

function assertTransitionOrThrow(from: string, event: "request_input", detail: string): string {
  try {
    const result = assertTransition({
      from: from as Parameters<typeof assertTransition>[0]["from"],
      event,
      mode: "agent",
      actorKind: "system",
    });
    return result.next;
  } catch (error) {
    throw apiError.validation(`${detail}：${(error as Error).message}`, { field: "state", from });
  }
}

/* ================================================================== */
/* 写路径                                                              */
/* ================================================================== */

/**
 * 登记一次原生权限请求。
 *
 * 三条验收都在返回值上看得见：
 *  - 重复上报 → `replayed: true`，库里仍只有一行；
 *  - 会话不符 → 抛 `CONFLICT`（`details.reason = "session-conflict"`）；
 *  - 没有审批入口 → `disposition: "diagnostic"`，工单状态一个字没动。
 */
export async function registerPermissionRequest(
  deps: RegisterPermissionDeps,
  principal: Principal,
  runId: string,
  input: RegisterPermissionInput,
): Promise<PermissionRegistration> {
  if (principal.kind !== PERMISSION_REPORTER_KIND) {
    throw apiError.forbidden("只有 Runner 身份可以登记权限请求");
  }

  const id = assertUuid(runId, "runId");
  const workerId = nonBlank(input.workerId, "workerId", MAX_WORKER_ID_LENGTH);
  const nativeSessionId = nonBlank(input.sessionId, "sessionId", MAX_NATIVE_ID_LENGTH);
  const nativeRequestId = nonBlank(input.requestId, "requestId", MAX_NATIVE_ID_LENGTH);
  const summary = nonBlank(input.summary, "summary", MAX_SUMMARY_LENGTH);
  const options = assertOptions(input.options);
  const scope = asScope(input.scope);
  const expiresAt = asDate(input.expiresAt, "expiresAt");
  const observedAt = optionalDate(input.observedAt, "observedAt");

  // 脱敏检查放在最前面：敏感字段不该有任何一条路径能走到写库。
  assertNoForbiddenFields({
    workerId,
    sessionId: nativeSessionId,
    requestId: nativeRequestId,
    summary,
    options,
    ...(input as unknown as Record<string, unknown>),
  });

  const now = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) throw apiError.internal("now 不是有效的时间点");
  if (observedAt !== null && observedAt.getTime() > now.getTime() + MAX_CLOCK_SKEW_MS) {
    throw apiError.validation("observedAt 超远了控制面时钟；请检查容器时间", {
      field: "observedAt",
      observedAt: observedAt.toISOString(),
      now: now.toISOString(),
    });
  }

  const newId = deps.newId ?? (() => crypto.randomUUID());
  const expiredOnArrival = expiresAt.getTime() <= now.getTime();

  return withTransaction(deps.pool, async (client) => {
    const run = await lockRunByOrder(client, id);
    if (run === null) throw apiError.notFound("这条运行不存在或无权访问");

    if (run.state === "finished" || run.state === "lost" || run.state === "canceled") {
      throw new ApiError("CONFLICT", `这条运行已结束（${run.state}），权限请求不再有效`, {
        runId: run.id,
        state: run.state,
        reason: "run-terminal" satisfies PermissionRejectionCode,
      });
    }

    const workOrderState = await lockWorkOrder(client, run.project_id, run.work_order_id);

    // 用途按运行当前状态挑：claimed 时只有 start 成立；running/stopping 用
    // progress。用错用途会被租约层直接拒掉，那是它的职责，不是这里的。
    const leaseScope: LeaseScope =
      run.state === "claimed" ? "start" : run.state === "stopping" ? "stop" : "progress";
    const guard: LeaseGuard = await requireLease(client, {
      runId: run.id,
      workerId,
      fence: input.fence,
      scope: leaseScope,
      now,
    });

    // 幂等：同一个原生请求的重发读回原行，不写第二行。
    const existing = await readRequestByIdentity(client, run.id, nativeSessionId, nativeRequestId);
    if (existing !== null) {
      return toRegistration(existing, {
        disposition: dispositionOfRow(existing),
        dispositionReason: null,
        replayed: true,
      });
    }

    // 会话绑定：别的会话不能替这条运行的请求插队。
    const registeredSession = await readSessionId(client, run.id, guard.attempt);
    if (registeredSession === null) {
      throw new ApiError("CONFLICT", "这条运行还没有登记原生会话，无法对上来的是哪个会话", {
        runId: run.id,
        attempt: guard.attempt,
        reason: "session-conflict" satisfies PermissionRejectionCode,
      });
    }
    if (registeredSession !== nativeSessionId) {
      throw new ApiError("CONFLICT", "这次请求的会话不是这条运行登记的会话；别的会话不能替它提要求", {
        runId: run.id,
        attempt: guard.attempt,
        registeredSessionId: registeredSession,
        reason: "session-conflict" satisfies PermissionRejectionCode,
      });
    }

    // 两种「不驱动工单」的分支：停止意图优先，或者原生根本没有审批入口。
    const stopping = run.state === "stopping";
    const capable = await approvalCapable(client, run.instance_id, run.instance_config_version);

    let disposition: PermissionDisposition;
    let dispositionReason: string | null = null;
    if (stopping) {
      disposition = "suppressed";
      dispositionReason = "这条运行正在停止，请求只登记不驱动工单";
    } else if (!capable) {
      disposition = "diagnostic";
      dispositionReason = `实例冻结配置里 ${APPROVAL_CAPABILITY} 不为 true，原生无法中途提问`;
    } else if (expiredOnArrival) {
      disposition = "expired";
      dispositionReason = "原生送达时这条请求已经过期，没有可裁决的内容";
    } else {
      disposition = "waiting";
    }

    let workOrderAfter: string | null = workOrderState;
    if (disposition === "waiting") {
      if (workOrderState === null) throw apiError.internal("运行指向的工单不存在");
      if (workOrderState === WORK_ORDER_RUNNING) {
        const next = assertTransitionOrThrow(
          workOrderState,
          "request_input",
          "工单不在可以等待输入的状态",
        );
        await client.query(
          `UPDATE work_orders
              SET state = $3, version = version + 1, updated_at = now()
            WHERE project_id = $1 AND id = $2`,
          [run.project_id, run.work_order_id, next],
        );
        workOrderAfter = next;
      } else if (workOrderState === WORK_ORDER_WAITING_INPUT) {
        // 同一个工单上的第二条请求：已经在等，不再推版本。
        workOrderAfter = workOrderState;
      } else {
        throw new ApiError(
          "CONFLICT",
          `工单当前处于 ${workOrderState}，无法进入等待输入`,
          {
            runId: run.id,
            workOrderId: run.work_order_id,
            state: workOrderState,
            reason: "work-order-not-running" satisfies PermissionRejectionCode,
          },
        );
      }
    }

    const state: InboxRequestState =
      disposition === "waiting"
        ? "pending"
        : disposition === "expired"
          ? "expired"
          : "diagnostic";

    const inserted = await client.query<RequestRow>(
      `INSERT INTO run_permission_requests
              (id, project_id, run_id, work_order_id, attempt, instance_id, worker_id, fence,
               native_session_id, native_request_id, scope, summary, options, state,
               expires_at, observed_at, work_order_state_before, work_order_state_after,
               recorded_by, recorded_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14,
               $15, $16, $17, $18, $19, now())
       RETURNING ${REQUEST_COLUMNS}`,
      [
        newId(),
        run.project_id,
        run.id,
        run.work_order_id,
        guard.attempt,
        guard.instanceId,
        workerId,
        guard.fence,
        nativeSessionId,
        nativeRequestId,
        scope,
        summary,
        JSON.stringify(options),
        state,
        expiresAt,
        observedAt,
        workOrderState,
        workOrderAfter,
        workerId,
      ],
    );
    const row = inserted.rows[0];
    if (row === undefined) throw apiError.internal("刚写入的权限请求无法读回");

    await appendProjectEvent(client, {
      projectId: run.project_id,
      type: RUN_PERMISSION_REQUESTED_EVENT,
      resourceId: run.id,
      version: 1,
      summary: {
        runId: run.id,
        workOrderId: run.work_order_id,
        requestId: row.id,
        nativeRequestId,
        attempt: guard.attempt,
        scope,
        optionCount: options.length,
        state,
        disposition,
        workOrderState: workOrderAfter,
      },
    });

    return toRegistration(row, { disposition, dispositionReason, replayed: false });
  });
}

function dispositionOfRow(row: RequestRow): PermissionDisposition {
  if (row.state === "pending" || row.state === "answered") return "waiting";
  if (row.state === "expired") return "expired";
  return "diagnostic";
}

/* ================================================================== */
/* 读路径                                                              */
/* ================================================================== */

export async function readPermissionRequest(
  deps: RegisterPermissionDeps,
  principal: Principal,
  runId: string,
  requestId: string,
): Promise<PermissionRegistration> {
  const id = assertUuid(runId, "runId");
  const requestUuid = assertUuid(requestId, "requestId");

  const run = await readRunRow(deps.pool, id);
  if (run === null) throw apiError.notFound("这条运行不存在或无权访问");
  await requireProjectRole(deps, principal, run.project_id, "workOrder.read");

  const result = await deps.pool.query<RequestRow>(
    `SELECT ${REQUEST_COLUMNS} FROM run_permission_requests WHERE id = $1 AND run_id = $2`,
    [requestUuid, id],
  );
  const row = result.rows[0];
  if (row === undefined) throw apiError.notFound("这条权限请求不存在");
  return toRegistration(row, {
    disposition: dispositionOfRow(row),
    dispositionReason: null,
    replayed: false,
  });
}

export interface ListPermissionsOptions {
  state?: InboxRequestState;
  limit?: number;
}

/** 一个项目里登记过的权限请求，新的在前。 */
export async function listPermissionRequests(
  deps: RegisterPermissionDeps,
  principal: Principal,
  projectId: string,
  options: ListPermissionsOptions = {},
): Promise<PermissionRegistration[]> {
  const id = assertUuid(projectId, "projectId");
  await requireProjectRole(deps, principal, id, "workOrder.read");

  const limit = options.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw apiError.validation("limit 必须是 1 到 100 之间的整数", { field: "limit" });
  }
  const state = options.state;
  if (state !== undefined && !(INBOX_REQUEST_STATES as readonly string[]).includes(state)) {
    throw apiError.validation(`state 必须是 ${INBOX_REQUEST_STATES.join(" / ")} 之一`, {
      field: "state",
      allowed: [...INBOX_REQUEST_STATES],
    });
  }

  const values: unknown[] = [id];
  let where = "project_id = $1";
  if (state !== undefined) {
    values.push(state);
    where += ` AND state = $${values.length}`;
  }
  values.push(limit);

  const result = await deps.pool.query<RequestRow>(
    `SELECT ${REQUEST_COLUMNS} FROM run_permission_requests
      WHERE ${where} ORDER BY recorded_at DESC, id LIMIT $${values.length}`,
    values,
  );
  return result.rows.map((row) =>
    toRegistration(row, { disposition: dispositionOfRow(row), dispositionReason: null, replayed: false }),
  );
}

/* ================================================================== */
/* 给别的模块用的判定                                                    */
/* ================================================================== */

/**
 * 这条运行是不是正卡在一个人身上。
 *
 * RP-Q06 的对账与 RP-Q11 的收件箱都问这一句：有 pending 或 answered 的请求，
 * 就说明「它不是死了，它在等人」。不吃 principal——这是内部判定，不是接口。
 */
export async function hasOpenPermission(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
): Promise<boolean> {
  const result = await reader.query(
    "SELECT 1 FROM run_permission_requests WHERE run_id = $1 AND state IN ('pending', 'answered') LIMIT 1",
    [runId],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * 原生声明的截止时刻是否已经过去。
 *
 * 只回答「该不该收尾」，不收尾——转态是 RP-Q11 / G05 的事，而且那需要
 * 一次带版本的写。
 */
export function permissionExpired(
  request: Pick<PermissionRegistration, "expiresAt" | "state">,
  at: Date = new Date(),
): boolean {
  if (request.state !== "pending") return false;
  const expires = Date.parse(request.expiresAt);
  return Number.isFinite(expires) && expires <= at.getTime();
}
