/**
 * 原生接收确认：唯一能把一条 run 推到 `running` 的入口。
 *
 * ## 这个模块要解决的问题
 *
 * 「容器起来了」与「原生侧接下了这活」是两件不同的事，而只有后者能让工单
 * 进入 running。把两者混起来的代价很具体：进程因为参数错误立刻退出，工单
 * 却以「运行中」的姿态悬着，没人知道它其实一行代码都没跑。
 *
 * 所以这里的判定不是「进程在不在」，而是「原生侧有没有给出会话」。
 *
 * ## 四条规则
 *
 * 1. **推进的依据是证据，不是存活。** `evidence` 只认三种原生形态：
 *    原生回执、同一会话内可归属的活动、原生立即给出的终态。只报「进程已启动」
 *    的回执在写路径就被拒，而且被拒这件事本身会落到 `run_start_rejections`。
 *
 * 2. **回执按 attempt 记。** 同一条 run 可能被领取多次，每次都有自己的会话。
 *    只留「最新一行」会让上次尝试的证据消失，而「这条 run 起过几次」正是
 *    对账要回答的问题。
 *
 * 3. **停止意图优先。** 回执到达时若 run 已经在 stopping，它不能把状态拽回
 *    running——取消是人的决定，迟到的好消息不能撤销它。这一行仍然写，因为
 *    「原生其实收到了」是判断「到底停没停」的关键事实；它只是不驱动状态。
 *
 * 4. **重试回执不回退。** 同一个 attempt 的同一会话重复上报是正常的网络重试，
 *    返回同一条记录；换了会话 id 再报才是真冲突。
 *
 * ## 本模块不做的事
 *
 * - 不改 `generation`（重发布才推进代次）。
 * - 不续租（心跳是 RP-Q03）。
 * - 不处理超时后转 lost 的对账（RP-Q06）——本模块只记 `late`，不下结论。
 * - 不发停止（RP-Q05）。
 */

import type { Pool, PoolClient } from "pg";
import { ApiError, apiError } from "../http/errors.ts";
import { lockRunByOrder } from "../db/lock-order.ts";
import type { Principal } from "../auth/principal.ts";
import { withTransaction } from "../db/pool.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { assertTransition, type WorkOrderEvent } from "@rotaryphone/domain";
import { requireLease, type LeaseGuard } from "./lease.ts";

/** 接收确认只对 Runner 开放。人没有 run，协调层不执行。 */
export const START_REPORTER_KIND = "runner";

/** 一条回执能声称的三种原生证据。 */
export const START_EVIDENCE = [
  "native-receipt",
  "native-turn-activity",
  "native-immediate-terminal",
] as const;
export type StartEvidence = (typeof START_EVIDENCE)[number];

/**
 * 「进程起来了」这一类证据。它们本身不是错，只是不足以推进状态。
 *
 * 单独列出来是因为它最常被误当成接收证据：容器 running、进程在 `ps` 里、
 * supervisor 报了个 exit 0 就退出——这三种都不等于原生侧接下了这活。
 */
export const INSUFFICIENT_EVIDENCE = ["process-start", "container-started", "spawned"] as const;

export const START_DISPOSITIONS = ["running", "diagnostic"] as const;
export type StartDisposition = (typeof START_DISPOSITIONS)[number];

/**
 * 启动总限时。超过它才到的回执仍然算「接下了」，但要标 `late`——
 * 因为它之后的进度时间线已经不可信了。
 */
export const START_TIMEOUT_SECONDS = 120;

/** 允许在回执里出现的 run 状态；别的状态下回执没有意义。 */
export const STARTABLE_RUN_STATES = ["claimed", "running", "stopping"] as const;

/** 会被拒绝、并且留痕的回执形态。 */
const TERMINAL_RUN_STATES: ReadonlySet<string> = new Set(["finished", "lost", "canceled"]);

export const START_REJECTION_CODES = [
  "process-start-only",
  "run-terminal",
  "run-not-claimed",
  "session-conflict",
] as const;
export type StartRejectionCode = (typeof START_REJECTION_CODES)[number];

export const RUN_STARTED_EVENT = "run.started";

/** 项目事件里的状态名，与 `work_orders.state` 对齐。 */
const WORK_ORDER_QUEUED = "queued";
const WORK_ORDER_RUNNING = "running";

const MAX_NATIVE_ID_LENGTH = 200;
const MAX_ACCEPTED_BY_LENGTH = 200;
/** observedAt 允许比控制面时钟超前的上限：容器时钟漂移不是无穷的。 */
const MAX_CLOCK_SKEW_MS = 60_000;

/* ================================================================== */
/* 类型                                                                */
/* ================================================================== */

export interface StartConfirmationInput {
  /** 租约持有者。与 fence 一起证明「这次回执属于当前 owner」。 */
  workerId: string;
  /** 见 RP-Q03；JSON 里可能是数字。 */
  fence: string | number;
  nativeSessionId: string;
  nativeTurnId?: string | null;
  /** 原生侧接下的时刻；省略时用控制面时钟。 */
  observedAt?: Date | string | null;
  /** 审计用的接受者标识；省略时取 `workerId`。 */
  acceptedBy?: string | null;
  /**
   * 证据形态；省略按 `native-receipt` 处理。
   *
   * 传 `INSUFFICIENT_EVIDENCE` 里的值不会报「未知取值」——它会被当成一次
   * 明确的「只起了进程」上报，留痕之后拒绝，这样运维看得见有人试过。
   */
  evidence?: StartEvidence | (typeof INSUFFICIENT_EVIDENCE)[number];
  /** 证据细节，原样落库，便于排障。 */
  evidenceDetail?: Record<string, unknown> | null;
}

export interface StartConfirmation {
  runId: string;
  projectId: string;
  workOrderId: string;
  attempt: number;
  nativeSessionId: string;
  nativeTurnId: string | null;
  evidence: StartEvidence;
  evidenceDetail: Record<string, unknown>;
  acceptedBy: string;
  observedAt: string;
  recordedAt: string;
  late: boolean;
  disposition: StartDisposition;
  runStateAfter: string;
  workOrderStateAfter: string | null;
  /** 同一个 attempt、同一个会话的回执重放。 */
  replayed: boolean;
}

export interface StartConfirmationDeps {
  pool: Pool;
  now?: () => Date;
  newId?: () => string;
}

export interface StartRejection {
  runId: string;
  code: StartRejectionCode;
  detail: string | null;
  attempts: number;
  lastSeenAt: string;
}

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

function optionalBlank(raw: unknown, field: string, maxLength: number): string | null {
  if (raw === undefined || raw === null) return null;
  return nonBlank(raw, field, maxLength);
}

function classifyEvidence(
  raw: unknown,
): { kind: "accepted"; evidence: StartEvidence } | { kind: "insufficient"; evidence: string } {
  if (raw === undefined || raw === null) return { kind: "accepted", evidence: "native-receipt" };
  if (typeof raw === "string" && (INSUFFICIENT_EVIDENCE as readonly string[]).includes(raw)) {
    return { kind: "insufficient", evidence: raw };
  }
  if (typeof raw === "string" && (START_EVIDENCE as readonly string[]).includes(raw)) {
    return { kind: "accepted", evidence: raw as StartEvidence };
  }
  // 这里刻意不把 "process-start" 之类当作「差不多也算」：它正是本工单
  // 要拒掉的那种证据。
  throw apiError.validation(`evidence 必须是 ${START_EVIDENCE.join(" / ")} 之一`, {
    field: "evidence",
    allowed: [...START_EVIDENCE],
  });
}

function asDate(raw: unknown, field: string): Date | null {
  if (raw === undefined || raw === null) return null;
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) throw apiError.validation(`${field} 不是有效时间`, { field });
    return raw;
  }
  if (typeof raw !== "string") throw apiError.validation(`${field} 必须是时间戳`, { field });
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) throw apiError.validation(`${field} 不是有效时间`, { field });
  return parsed;
}

function assertEvidenceDetail(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw apiError.validation("evidenceDetail 必须是对象", { field: "evidenceDetail" });
  }
  return raw as Record<string, unknown>;
}

/* ================================================================== */
/* 行                                                                  */
/* ================================================================== */

interface RunRow {
  id: string;
  project_id: string;
  work_order_id: string;
  state: string;
}

interface SessionRow {
  id: string;
  project_id: string;
  run_id: string;
  attempt: number;
  native_session_id: string;
  native_turn_id: string | null;
  evidence: string;
  evidence_detail: Record<string, unknown>;
  accepted_by: string;
  observed_at: Date;
  recorded_at: Date;
  late: boolean;
  disposition: string;
  run_state_after: string;
}

const SESSION_COLUMNS = `id, project_id, run_id, attempt, native_session_id, native_turn_id,
                        evidence, evidence_detail, accepted_by, observed_at, recorded_at,
                        late, disposition, run_state_after`;

function toConfirmation(row: SessionRow, workOrderState: string | null, replayed: boolean): StartConfirmation {
  return {
    runId: row.run_id,
    projectId: row.project_id,
    workOrderId: "",
    attempt: row.attempt,
    nativeSessionId: row.native_session_id,
    nativeTurnId: row.native_turn_id,
    evidence: row.evidence as StartEvidence,
    evidenceDetail: row.evidence_detail,
    acceptedBy: row.accepted_by,
    observedAt: row.observed_at.toISOString(),
    recordedAt: row.recorded_at.toISOString(),
    late: row.late,
    disposition: row.disposition as StartDisposition,
    runStateAfter: row.run_state_after,
    workOrderStateAfter: workOrderState,
    replayed,
  };
}

/* ================================================================== */
/* 读路径                                                              */
/* ================================================================== */

async function readSessionRow(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
  attempt: number,
): Promise<SessionRow | null> {
  const result = await reader.query<SessionRow>(
    `SELECT ${SESSION_COLUMNS} FROM run_sessions WHERE run_id = $1 AND attempt = $2`,
    [runId, attempt],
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

/**
 * 一条 run 的接收回执；没有就返回 null。
 *
 * 返回的是**最后一次尝试**的那一条：调用方问「这条 run 现在归哪个原生会话」，
 * 答案永远是最新那次。历史全量走 `listRunSessions`。
 */
export async function readStartConfirmation(
  deps: StartConfirmationDeps,
  _principal: Principal,
  runId: string,
): Promise<StartConfirmation | null> {
  const id = assertUuid(runId, "runId");
  const run = await readRunRow(deps.pool, id);
  if (run === null) return null;
  const result = await deps.pool.query<SessionRow>(
    `SELECT ${SESSION_COLUMNS} FROM run_sessions
      WHERE run_id = $1
      ORDER BY attempt DESC
      LIMIT 1`,
    [id],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  const order = await deps.pool.query<{ state: string }>("SELECT state FROM work_orders WHERE id = $1", [
    run.work_order_id,
  ]);
  const confirmation = toConfirmation(row, order.rows[0]?.state ?? null, false);
  return { ...confirmation, workOrderId: run.work_order_id };
}

/** 历次尝试的回执，新的在前。 */
export async function listRunSessions(
  deps: StartConfirmationDeps,
  _principal: Principal,
  runId: string,
  options: { limit?: number } = {},
): Promise<readonly StartConfirmation[]> {
  const id = assertUuid(runId, "runId");
  const limit = options.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw apiError.validation("limit 必须是 1 到 200 之间的整数", { field: "limit", limit });
  }
  const run = await readRunRow(deps.pool, id);
  if (run === null) return [];
  const result = await deps.pool.query<SessionRow>(
    `SELECT ${SESSION_COLUMNS} FROM run_sessions
      WHERE run_id = $1
      ORDER BY attempt DESC
      LIMIT $2`,
    [id, limit],
  );
  const order = await deps.pool.query<{ state: string }>("SELECT state FROM work_orders WHERE id = $1", [
    run.work_order_id,
  ]);
  const state = order.rows[0]?.state ?? null;
  return result.rows.map((row) => ({ ...toConfirmation(row, state, false), workOrderId: run.work_order_id }));
}

/** 被拒回执。运维靠它回答「为什么这条 run 一直没 running」。 */
export async function listStartRejections(
  deps: StartConfirmationDeps,
  options: { projectId?: string; limit?: number } = {},
): Promise<readonly StartRejection[]> {
  const limit = options.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw apiError.validation("limit 必须是 1 到 200 之间的整数", { field: "limit", limit });
  }
  const result =
    options.projectId === undefined
      ? await deps.pool.query<{
          run_id: string;
          code: string;
          detail: string | null;
          attempts: number;
          last_seen_at: Date;
        }>(
          `SELECT run_id, code, detail, attempts, last_seen_at FROM run_start_rejections
            ORDER BY last_seen_at DESC LIMIT $1`,
          [limit],
        )
      : await deps.pool.query<{
          run_id: string;
          code: string;
          detail: string | null;
          attempts: number;
          last_seen_at: Date;
        }>(
          `SELECT run_id, code, detail, attempts, last_seen_at FROM run_start_rejections
            WHERE project_id = $1
            ORDER BY last_seen_at DESC LIMIT $2`,
          [options.projectId, limit],
        );
  return result.rows.map((row) => ({
    runId: row.run_id,
    code: row.code as StartRejectionCode,
    detail: row.detail,
    attempts: row.attempts,
    lastSeenAt: row.last_seen_at.toISOString(),
  }));
}

/* ================================================================== */
/* 拒绝留痕                                                            */
/* ================================================================== */

async function recordRejection(
  client: PoolClient,
  run: RunRow,
  code: StartRejectionCode,
  detail: string,
): Promise<void> {
  // 拒绝也要留痕：否则「回执发了但工单一直不 running」只能靠翻 runner 日志。
  await client.query(
    `INSERT INTO run_start_rejections (run_id, project_id, code, detail, attempts, first_seen_at, last_seen_at)
     VALUES ($1, $2, $3, $4, 1, now(), now())
     ON CONFLICT (run_id, code) DO UPDATE
        SET attempts = run_start_rejections.attempts + 1,
            detail = EXCLUDED.detail,
            last_seen_at = now()`,
    [run.id, run.project_id, code, detail.slice(0, 500)],
  );
}

/**
 * 事务外的拒绝留痕。
 *
 * 用在「还没进事务就该拒」的场合：拒绝理由与状态无关，而留痕必须活下来。
 * 找不到 run 时静默——不给一个假 run 写脏记录。
 */
async function recordRejectionOutside(
  deps: StartConfirmationDeps,
  runId: string,
  code: StartRejectionCode,
  detail: string,
): Promise<void> {
  const run = await readRunRow(deps.pool, runId);
  if (run === null) return;
  await deps.pool.query(
    `INSERT INTO run_start_rejections (run_id, project_id, code, detail, attempts, first_seen_at, last_seen_at)
     VALUES ($1, $2, $3, $4, 1, now(), now())
     ON CONFLICT (run_id, code) DO UPDATE
        SET attempts = run_start_rejections.attempts + 1,
            detail = EXCLUDED.detail,
            last_seen_at = now()`,
    [run.id, run.project_id, code, detail.slice(0, 500)],
  );
}

async function clearRejections(client: PoolClient, runId: string): Promise<void> {
  // 成功推进之后旧的拒绝记录就没有意义了；留着会让人以为还在被拒。
  await client.query("DELETE FROM run_start_rejections WHERE run_id = $1", [runId]);
}

/* ================================================================== */
/* 写路径                                                              */
/* ================================================================== */

async function lockRun(client: PoolClient, runId: string): Promise<RunRow | null> {
  const result = await client.query<RunRow>(
    "SELECT id, project_id, work_order_id, state FROM runs WHERE id = $1 FOR UPDATE",
    [runId],
  );
  return result.rows[0] ?? null;
}

async function readWorkOrderState(
  client: PoolClient,
  projectId: string,
  workOrderId: string,
): Promise<string | null> {
  // 不加 FOR UPDATE：这一行已经被 `lockRunByOrder` 在同一个事务里锁住了。
  // 再加一次是重复加锁，不是更强的保证。
  const result = await client.query<{ state: string }>(
    "SELECT state FROM work_orders WHERE project_id = $1 AND id = $2",
    [projectId, workOrderId],
  );
  return result.rows[0]?.state ?? null;
}

function assertTransitionOrThrow(from: string, event: WorkOrderEvent, detail: string): string {
  try {
    const result = assertTransition({
      from: from as Parameters<typeof assertTransition>[0]["from"],
      event,
      mode: "agent",
      actorKind: "system",
    });
    return result.next;
  } catch (error) {
    // 状态机拒绝不是「服务器出错」，是「这张工单不在能开工的位置」。
    throw apiError.validation(`${detail}：${(error as Error).message}`, { field: "state", from });
  }
}

/**
 * 记录一次原生接收确认，并在允许时把 run 与工单推过 running。
 *
 * 返回里的 `replayed` 表示「同一个 attempt、同一个会话的回执重发」——网络重试
 * 不该被当成第二次启动。
 */
export async function confirmStart(
  deps: StartConfirmationDeps,
  principal: Principal,
  runId: string,
  input: StartConfirmationInput,
): Promise<StartConfirmation> {
  if (principal.kind !== START_REPORTER_KIND) {
    throw apiError.forbidden("只有 Runner 身份可以上报原生接收确认");
  }

  const id = assertUuid(runId, "runId");
  const workerId = nonBlank(input.workerId, "workerId", MAX_ACCEPTED_BY_LENGTH);
  const nativeSessionId = nonBlank(input.nativeSessionId, "nativeSessionId", MAX_NATIVE_ID_LENGTH);
  const nativeTurnId = optionalBlank(input.nativeTurnId, "nativeTurnId", MAX_NATIVE_ID_LENGTH);
  const acceptedBy = optionalBlank(input.acceptedBy, "acceptedBy", MAX_ACCEPTED_BY_LENGTH) ?? workerId;
  const classified = classifyEvidence(input.evidence);
  const evidenceDetail = assertEvidenceDetail(input.evidenceDetail);

  const now = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) throw apiError.internal("now 不是有效的时间点");

  const observed = asDate(input.observedAt, "observedAt") ?? now;
  if (observed.getTime() > now.getTime() + MAX_CLOCK_SKEW_MS) {
    throw apiError.validation("observedAt 超远了控制面时钟；请检查容器时间", {
      field: "observedAt",
      observedAt: observed.toISOString(),
      now: now.toISOString(),
    });
  }
  const late = now.getTime() - observed.getTime() > START_TIMEOUT_SECONDS * 1000;

  const newId = deps.newId ?? (() => crypto.randomUUID());

  // 终态拒绝也要留痕，而留痕必须活过这次失败的事务，所以先在外面判一次。
  // 事务里那次同样的判断仍然保留：外面的读与事务里的读之间理论上还有窗口。
  const observedRun = await readRunRow(deps.pool, id);
  if (observedRun === null) throw apiError.notFound("这条运行不存在或无权访问");
  if (TERMINAL_RUN_STATES.has(observedRun.state)) {
    await recordRejectionOutside(
      deps,
      id,
      "run-terminal",
      `run 已处于 ${observedRun.state}，回执不再有效`,
    );
    throw new ApiError("CONFLICT", `这条运行已结束（${observedRun.state}），接收回执不再有效`, {
      runId: id,
      state: observedRun.state,
    });
  }

  if (classified.kind === "insufficient") {
    // 只起了进程不算接下。这条拒绝要留痕，所以它必须发生在事务之外：
    // 事务里抛出去会把留痕一起回滚，而那正是最需要留下的一条记录。
    await recordRejectionOutside(deps, id, "process-start-only",
      `evidence=${classified.evidence} 只证明进程启动，不足以确认原生接收`);
    throw apiError.validation(
      `evidence=${classified.evidence} 只证明进程启动；需要原生回执、同会话活动或明确即时终态`,
      { field: "evidence", allowed: [...START_EVIDENCE] },
    );
  }
  const evidenceKind = classified.evidence;

  return withTransaction(deps.pool, async (client) => {
    // 锁序：工单 → 运行（`lockRunByOrder` 保证）。随后再单独读工单状态是不必要
    // 的第二次加锁，因为工单行已经在手里了。
    const run = await lockRunByOrder(client, id);
    if (run === null) throw apiError.notFound("这条运行不存在或无权访问");
    const workOrderState = await readWorkOrderState(client, run.project_id, run.work_order_id);

    if (run.state === "finished" || run.state === "lost" || run.state === "canceled") {
      await recordRejection(client, run, "run-terminal", `run 已处于 ${run.state}，回执不再有效`);
      throw new ApiError("CONFLICT", `这条运行已结束（${run.state}），接收回执不再有效`, {
        runId: run.id,
        state: run.state,
      });
    }

    // 先读当前租约拿到 attempt：判定「是不是同一次尝试的重放」必须先有它。
    //
    // 这里用 heartbeat 用途做身份校验，而不是 start：回执完全可能在上一次尝试
    // 已经把 run 推到 running 之后重发，而那种重发要回放成功而不是报「用途不符」。
    // 真正的「claimed → running」由下面的状态机与条件 UPDATE 兜住，不需要靠 scope 挡。
    const guard: LeaseGuard = await requireLease(client, {
      runId: run.id,
      workerId,
      fence: input.fence,
      scope: run.state === "stopping" ? "stop" : "heartbeat",
      now,
    });

    const evidence = evidenceKind;

    const existing = await readSessionRow(client, run.id, guard.attempt);
    if (existing !== null) {
      if (existing.native_session_id === nativeSessionId) {
        // 同一个 attempt 的同一会话：这是重试，不是第二次启动。
        // 读回工单当前状态而不是这次读到的值——重放不该假装自己改过状态。
        return { ...toConfirmation(existing, workOrderState, true), workOrderId: run.work_order_id };
      }
      await recordRejection(
        client,
        run,
        "session-conflict",
        `第 ${guard.attempt} 次尝试已登记会话 ${existing.native_session_id}`,
      );
      throw new ApiError("CONFLICT", "这次尝试已经登记过另一个原生会话；每条尝试只能有一个会话", {
        runId: run.id,
        attempt: guard.attempt,
        recordedSessionId: existing.native_session_id,
      });
    }

    const disposition: StartDisposition = run.state === "stopping" ? "diagnostic" : "running";
    let runStateAfter = run.state;
    let workOrderAfter: string | null = workOrderState;

    if (disposition === "running") {
      if (run.state === "running") {
        // claimed → running 是正常路径；已经是 running 只可能是「重启后的迟到
        // 第一次回执」，而那时 attempt 与会话都换过了。按状态机拒绝，别硬推。
        await recordRejection(client, run, "run-not-claimed", `run 已处于 ${run.state}`);
        throw new ApiError("CONFLICT", "这条运行已经处于运行中，但还没有登记会话；请核对 runner 状态", {
          runId: run.id,
          state: run.state,
        });
      }

      if (workOrderState === null) throw apiError.internal("运行指向的工单不存在");
      // 工单也要真的在 queued：native confirmation 是 system 身份的事件。
      const nextOrderState =
        workOrderState === WORK_ORDER_RUNNING
          ? WORK_ORDER_RUNNING
          : assertTransitionOrThrow(workOrderState, "start", "工单不在可以开工的状态");

      const updated = await client.query(
        "UPDATE runs SET state = 'running' WHERE id = $1 AND state = 'claimed'",
        [run.id],
      );
      if (updated.rowCount === 0) {
        // 锁在手上还被改掉，说明有人绕过了锁；宁可失败也不要用过期读数写库。
        throw apiError.conflict("这条运行刚被其他流程改动，请重新读取后再确认");
      }
      runStateAfter = "running";

      if (nextOrderState !== workOrderState) {
        await client.query(
          `UPDATE work_orders
              SET state = $3, version = version + 1, updated_at = now()
            WHERE project_id = $1 AND id = $2`,
          [run.project_id, run.work_order_id, nextOrderState],
        );
        workOrderAfter = nextOrderState;
      }
    } else {
      // 停止意图优先：只保存诊断，不动 run 与工单。
      runStateAfter = run.state;
    }

    const inserted = await client.query<SessionRow>(
      `INSERT INTO run_sessions
              (id, project_id, run_id, attempt, instance_id, native_session_id, native_turn_id,
               evidence, evidence_detail, accepted_by, observed_at, late, disposition, run_state_after)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14)
       RETURNING ${SESSION_COLUMNS}`,
      [
        newId(),
        run.project_id,
        run.id,
        guard.attempt,
        guard.instanceId,
        nativeSessionId,
        nativeTurnId,
        evidence,
        JSON.stringify(evidenceDetail),
        acceptedBy,
        observed,
        late,
        disposition,
        runStateAfter,
      ],
    );
    const row = inserted.rows[0];
    if (row === undefined) throw apiError.internal("刚写入的接收回执无法读回");

    await clearRejections(client, run.id);

    await appendProjectEvent(client, {
      projectId: run.project_id,
      type: RUN_STARTED_EVENT,
      resourceId: run.id,
      version: 1,
      summary: {
        runId: run.id,
        workOrderId: run.work_order_id,
        attempt: guard.attempt,
        instanceId: guard.instanceId,
        nativeSessionId,
        evidence,
        late,
        disposition,
        runState: runStateAfter,
        workOrderState: workOrderAfter,
        acceptedBy,
      },
    });

    return {
      ...toConfirmation(row, workOrderAfter, false),
      workOrderId: run.work_order_id,
    };
  });
}

/* ================================================================== */
/* 给别的模块用的判定                                                    */
/* ================================================================== */

/**
 * 这条 run 有没有可用的原生会话。
 *
 * 是 `confirmStart` 写进去的那一行；没有就说明原生侧从没接下这次派工，
 * 对账（RP-Q06）据此判断「该不该转 lost」，而不是看容器还在不在。
 */
export async function hasAcceptedSession(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
): Promise<boolean> {
  const result = await reader.query("SELECT 1 FROM run_sessions WHERE run_id = $1 LIMIT 1", [runId]);
  return (result.rowCount ?? 0) > 0;
}

/**
 * 停止意图是否已经写过。
 *
 * 本模块不动 `runs`，但它需要知道「这条 run 是不是被要求停了」，据此决定
 * 回执是驱动状态还是只留诊断。写在 `runs` 上的是 RP-Q05。
 */
export async function stopWasRequested(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
): Promise<boolean> {
  const result = await reader.query<{ state: string }>("SELECT state FROM runs WHERE id = $1", [runId]);
  const state = result.rows[0]?.state;
  return state === "stopping";
}
