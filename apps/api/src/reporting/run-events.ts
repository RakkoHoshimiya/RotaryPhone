/**
 * 运行活动事件：跑起来的 Agent 每一段「在做什么」，落地成一条可回放的流水。
 *
 * 一次上报是一个批次。控制面收到的是一个数组，写入是一个事务，读回来是
 * 一条按 `source_seq` 递增的流。四件事决定了这个模块的形状：
 *
 * 1. **序号由上报方给，不由数据库发。** 事件不是请求，是流水：runner 在本地
 *    已经知道这是第几条。如果让库发 identity，一次超时重发就会拿到新序号，
 *    同一件事在流里出现两次，而「第 7 条丢了」这种缺口永远查不出来。
 *    所以 `source_seq` 由 runner 给，`(run_id, source_seq)` 唯一——重发是回放，
 *    不是新事件。
 *
 * 2. **同一个序号第二次上报，要么一模一样，要么是冲突。**
 *    「幂等」不等于「闭眼吞掉」。同一序号但 kind/text 变了，说明上报方把两件
 *    不同的事编成了同一个号——这条流从此不可信，必须报错把它们区分开，
 *    而不是悄悄保留先到的那条。
 *
 * 3. **活动是运行私有的，共享时间线只拿摘要。** `run_events` 属于那条运行，
 *    读要按 run 授权；项目时间线（012）是给全项目看的，只放「这一批写了几条、
 *    都是什么类别」，绝不放文本本身。
 *
 * 4. **文本必须是已经脱敏的一句话。** 原生事件的原始负载属于适配层（H03/H09），
 *    到这里只剩投影后的可读文本。上报方如果把整包原生事件塞进来（带着
 *    reasoning / apiKey / token），这里会在写库之前把路径逐个指出来。
 *
 * 本模块不做的事：
 *  - 不改工单状态。活动是「它在做什么」，不是「它做到了哪一步」；进度与结单
 *    分别属于 RP-W13 与 RP-R04/R05。
 *  - 不裁决退出。`ended` 事件不是退出证明，退出证明是 RP-Q12 的 `exitProofs`。
 *  - 不存证据文件。附件走 RP-G09 的制品登记。
 */

import type { Pool, PoolClient } from "pg";

import { ACTIVITY_KINDS, findForbiddenFields, type ActivityKind } from "@rotaryphone/contracts";
import type { Principal } from "../auth/principal.ts";
import { requireProjectRole } from "../auth/project-guard.ts";
import type { ProjectGuardDeps } from "../auth/project-guard.ts";
import { withTransaction } from "../db/pool.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { requireLease } from "../dispatch/lease.ts";
import { ApiError, apiError } from "../http/errors.ts";

/* ================================================================== */
/* 词表与常量                                                          */
/* ================================================================== */

/** 活动只由 Runner 上报。人有浏览器，但没有 run。 */
export const RUN_EVENTS_REPORTER_KIND = "runner";

/** 这一批最多几条。上限存在的意义是让单次上报可以被事务包住。 */
export const MAX_EVENTS_PER_BATCH = 200;

export const MAX_EVENT_TEXT_LENGTH = 1000;
export const MAX_EVENT_TOOL_LENGTH = 200;
export const MAX_EVENT_NATIVE_TYPE_LENGTH = 200;
export const MAX_WORKER_ID_LENGTH = 200;
export const MAX_SEQUENCE = 2n ** 63n - 1n;

/** 一批活动写完后在项目时间线上留的摘要事件。 */
export const RUN_ACTIVITY_EVENT = "run.activity_recorded";

/** 默认读回条数。 */
export const DEFAULT_EVENT_PAGE_SIZE = 100;
export const MAX_EVENT_PAGE_SIZE = 500;

/**
 * 拒收的理由。全部挂在 `details.reason` 上，因为 `ERROR_CODES` 是定稿的
 * 十一项，加一项就是改契约。
 */
export const ACTIVITY_REJECTIONS = [
  "run-terminal",
  "session-conflict",
  "source-seq-conflict",
  "sequence-not-increasing",
] as const;
export type ActivityRejection = (typeof ACTIVITY_REJECTIONS)[number];

/** 只有这两类必须带工具名：没有名字的工具调用无法归因。 */
const TOOL_KINDS: ReadonlySet<string> = new Set(["tool_call", "tool_result"]);

/** 每条事件允许出现的键。多余的一律拒收——这是脱敏的物理边界。 */
const EVENT_KEYS: ReadonlySet<string> = new Set([
  "sourceSeq",
  "kind",
  "tool",
  "text",
  "nativeType",
  "observedAt",
]);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEQUENCE_PATTERN = /^\d{1,19}$/;

/* ================================================================== */
/* 类型                                                                */
/* ================================================================== */

/** 一条待写入的活动。字段全部可选值都显式写出来，方便测试构造。 */
export interface ActivityEventInput {
  /** 上报方给的序号：单调递增，重发保持不变。 */
  sourceSeq: number | string;
  kind: ActivityKind;
  /** 只有 tool_call / tool_result 需要。 */
  tool?: string | null;
  /** 已脱敏的可读文本。 */
  text?: string | null;
  /** 原生方法名，用于把没识别的事件编目。 */
  nativeType?: string | null;
  /** 原生侧发生时刻；省略时用上报时刻。 */
  observedAt?: Date | string | null;
}

export interface ReportEventsInput {
  /** 租约持有者。与 fence 一起证明这次上报属于当前 owner。 */
  workerId: string;
  fence: string | number;
  /** 上报方声明的原生会话，必须与这条尝试登记的那个一致。 */
  sessionId: string;
  events: ReadonlyArray<ActivityEventInput>;
}

export interface RecordedActivity {
  eventId: string;
  sourceSeq: string;
  kind: ActivityKind;
  tool: string | null;
  text: string | null;
  nativeType: string | null;
  observedAt: string;
  recordedAt: string;
}

export interface ReportEventsOutcome {
  runId: string;
  projectId: string;
  workOrderId: string;
  attempt: number;
  batchId: string;
  /** 这一批里真正新写进去的条数。 */
  inserted: number;
  /** 撞上已有序号且内容一致、按回放处理的条数。 */
  replayed: number;
  /** 写进去的那些事件，按 source_seq 升序。 */
  events: RecordedActivity[];
  /** 这一批之后，这条运行的流里最大的序号（没有事件时为 null）。 */
  latestSourceSeq: string | null;
}

export interface RunEventsDeps {
  pool: Pool;
  now?: () => Date;
  newId?: () => string;
  services?: ProjectGuardDeps["services"];
  integrations?: ProjectGuardDeps["integrations"];
}

export interface ReadRunEventsOptions {
  /** 只返回序号大于它的那些。 */
  after?: number | string;
  limit?: number;
}

export interface RunEventPage {
  runId: string;
  events: readonly RecordedActivity[];
  /** 传给下一页 `after` 的值；没有更多时等于最后一条的序号。 */
  nextAfter: string;
  hasMore: boolean;
}

/* ================================================================== */
/* 校验                                                                */
/* ================================================================== */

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

function optionalText(raw: unknown, field: string, maxLength: number): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw apiError.validation(`${field} 必须是字符串`, { field });
  }
  if (raw.length > maxLength) {
    throw apiError.validation(`${field} 最长 ${maxLength} 个字符`, { field, maxLength });
  }
  // 空串按「没有内容」处理：一条没有文本的 message 与一条空文本的 message
  // 在库里长得一样，存 null 让「有没有说过话」这个问题只有一个答案。
  return raw === "" ? null : raw;
}

/** 序号：正整数，上限 int8。接受字符串是因为 bigint 过了 JSON 就是字符串。 */
function assertSequence(raw: unknown, field: string): bigint {
  let value: bigint;
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw <= 0) {
      throw apiError.validation(`${field} 必须是正整数`, { field });
    }
    value = BigInt(raw);
  } else if (typeof raw === "string" && SEQUENCE_PATTERN.test(raw.trim())) {
    value = BigInt(raw.trim());
    if (value <= 0n) throw apiError.validation(`${field} 必须是正整数`, { field });
  } else {
    throw apiError.validation(`${field} 必须是正整数`, { field });
  }
  if (value > MAX_SEQUENCE) {
    throw apiError.validation(`${field} 超出可记录范围`, { field });
  }
  return value;
}

function asKind(raw: unknown, field: string): ActivityKind {
  if (typeof raw !== "string" || !(ACTIVITY_KINDS as readonly string[]).includes(raw)) {
    throw apiError.validation(`${field} 必须是 ${ACTIVITY_KINDS.join(" / ")} 之一`, {
      field,
      allowed: [...ACTIVITY_KINDS],
    });
  }
  return raw as ActivityKind;
}

function asDate(raw: unknown, field: string): Date | null {
  if (raw === undefined || raw === null) return null;
  const parsed = raw instanceof Date ? raw : typeof raw === "string" ? new Date(raw) : new Date(Number.NaN);
  if (Number.isNaN(parsed.getTime())) {
    throw apiError.validation(`${field} 不是有效时间`, { field });
  }
  return parsed;
}

/**
 * 一条事件的脱敏与形状检查。
 *
 * 未知键直接拒：这是脱敏的物理边界。上报方多带一个 `reasoning` 字段，
 * 光靠黑名单拦是拦不完的，白名单才拦得住。
 */
function assertEvent(raw: unknown, index: number): {
  sourceSeq: bigint;
  kind: ActivityKind;
  tool: string | null;
  text: string | null;
  nativeType: string | null;
  observedAt: Date | null;
} {
  const field = `events[${index}]`;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw apiError.validation(`${field} 必须是对象`, { field });
  }
  const candidate = raw as Record<string, unknown>;

  // 先查敏感键，再查多余键：两种拒绝都要发生，但「这是敏感字段」比
  // 「这不是我认识的字段」更能说明上报方做错了什么。
  const leaked = findForbiddenFields(candidate);
  if (leaked.length > 0) {
    throw apiError.validation(
      `${field} 含有不允许落库的敏感字段：${leaked.join("、")}；活动只接受已脱敏的投影`,
      { field, forbidden: leaked },
    );
  }

  const extra = Object.keys(candidate).filter((key) => !EVENT_KEYS.has(key));
  if (extra.length > 0) {
    throw apiError.validation(
      `${field} 含有多余字段：${extra.join("、")}；活动只接受 sourceSeq / kind / tool / text / nativeType / observedAt`,
      { field, unexpected: extra },
    );
  }

  const sourceSeq = assertSequence(candidate.sourceSeq, `${field}.sourceSeq`);
  const kind = asKind(candidate.kind, `${field}.kind`);
  const tool = optionalText(candidate.tool, `${field}.tool`, MAX_EVENT_TOOL_LENGTH);
  const text = optionalText(candidate.text, `${field}.text`, MAX_EVENT_TEXT_LENGTH);
  const nativeType = optionalText(
    candidate.nativeType,
    `${field}.nativeType`,
    MAX_EVENT_NATIVE_TYPE_LENGTH,
  );
  const observedAt = asDate(candidate.observedAt, `${field}.observedAt`);

  if (TOOL_KINDS.has(kind) && tool === null) {
    // 没有工具名的 tool_call 无法归因，留着就是噪声。
    throw apiError.validation(`${field}.tool 在 ${kind} 事件上不能为空`, {
      field: `${field}.tool`,
    });
  }

  return { sourceSeq, kind, tool, text, nativeType, observedAt };
}

/**
 * 整批的形状检查，外加「序号必须严格递增且不重复」。
 *
 * 严格递增是上报方的义务，不是我们可以替他修的：允许乱序会让
 * 「最后一条就是我看到的进度」这个假设失效。
 */
function assertBatch(raw: unknown): Array<ReturnType<typeof assertEvent>> {
  if (!Array.isArray(raw)) {
    throw apiError.validation("events 必须是数组", { field: "events" });
  }
  if (raw.length === 0) {
    throw apiError.validation("events 不能为空；没有活动的上报不该发出来", { field: "events" });
  }
  if (raw.length > MAX_EVENTS_PER_BATCH) {
    throw apiError.validation(`一次最多上报 ${MAX_EVENTS_PER_BATCH} 条事件`, {
      field: "events",
      maxItems: MAX_EVENTS_PER_BATCH,
    });
  }

  const events = raw.map((item, index) => assertEvent(item, index));
  for (let i = 1; i < events.length; i += 1) {
    const previous = events[i - 1] as { sourceSeq: bigint };
    const current = events[i] as { sourceSeq: bigint };
    if (current.sourceSeq <= previous.sourceSeq) {
      throw new ApiError(
        "VALIDATION_FAILED",
        `events[${i}].sourceSeq 必须严格大于前一条（${current.sourceSeq} ≤ ${previous.sourceSeq}）`,
        {
          field: `events[${i}].sourceSeq`,
          reason: "sequence-not-increasing" satisfies ActivityRejection,
        },
      );
    }
  }
  return events;
}

/* ================================================================== */
/* 行类型与投影                                                        */
/* ================================================================== */

interface RunRow {
  id: string;
  project_id: string;
  work_order_id: string;
  instance_id: string;
  state: string;
}

interface EventRow {
  id: string;
  source_seq: string;
  kind: string;
  tool: string | null;
  text: string | null;
  native_type: string | null;
  observed_at: Date;
  recorded_at: Date;
}

const EVENT_COLUMNS = `id, source_seq, kind, tool, text, native_type, observed_at, recorded_at`;

function toRecorded(row: EventRow): RecordedActivity {
  return {
    eventId: row.id,
    sourceSeq: row.source_seq,
    kind: row.kind as ActivityKind,
    tool: row.tool,
    text: row.text,
    nativeType: row.native_type,
    observedAt: row.observed_at.toISOString(),
    recordedAt: row.recorded_at.toISOString(),
  };
}

/* ================================================================== */
/* 读路径                                                              */
/* ================================================================== */

async function readRunRow(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
): Promise<RunRow | null> {
  const result = await reader.query<RunRow>(
    `SELECT id, project_id, work_order_id, instance_id, state FROM runs WHERE id = $1`,
    [runId],
  );
  return result.rows[0] ?? null;
}

async function lockRun(client: PoolClient, runId: string): Promise<RunRow | null> {
  const result = await client.query<RunRow>(
    `SELECT id, project_id, work_order_id, instance_id, state
       FROM runs WHERE id = $1 FOR UPDATE`,
    [runId],
  );
  return result.rows[0] ?? null;
}

/**
 * 先锁项目行再锁运行行。
 *
 * 全局锁序是「容量行 → 项目 → 工单 → 运行」，而 `appendProjectEvent` 自己会去
 * 拿项目行锁。所以这一批活动必须在拿 run 锁之前先把项目锁拿到，否则就成了
 * 反序，和另一个正在做派工的事务撞在一起。
 */
async function lockProject(client: PoolClient, projectId: string): Promise<void> {
  const result = await client.query<{ id: string }>(
    "SELECT id FROM projects WHERE id = $1 FOR UPDATE",
    [projectId],
  );
  if (result.rowCount === 0) throw apiError.notFound("项目不存在或无权访问");
}

/** 这条运行当前登记的原生会话。RP-Q04 保证「一次尝试只有一个会话」。 */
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

/** 这条运行的流里最大的序号。给「我上次看到第几条」用。 */
export async function latestSourceSeq(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
): Promise<string | null> {
  const result = await reader.query<{ latest: string | null }>(
    "SELECT MAX(source_seq)::text AS latest FROM run_events WHERE run_id = $1",
    [runId],
  );
  return result.rows[0]?.latest ?? null;
}

/** 这条运行有没有任何活动。给对账与「跑过没有」的判定用。 */
export async function hasActivity(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
): Promise<boolean> {
  const result = await reader.query<{ present: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM run_events WHERE run_id = $1) AS present",
    [runId],
  );
  return result.rows[0]?.present === true;
}

/**
 * 读回一条运行的活动流。
 *
 * 按 `source_seq` 升序、游标式分页：`nextAfter` 永远是「最后一条的序号」，
 * 这样一页为空时游标不会倒退，调用方也不会原地打转。
 */
export async function readRunEvents(
  deps: RunEventsDeps,
  principal: Principal,
  runId: string,
  options: ReadRunEventsOptions = {},
): Promise<RunEventPage> {
  const id = assertUuid(runId, "runId");
  const run = await readRunRow(deps.pool, id);
  if (run === null) throw apiError.notFound("这条运行不存在或无权访问");
  await requireProjectRole(deps, principal, run.project_id, "workOrder.read");

  const limit = options.limit ?? DEFAULT_EVENT_PAGE_SIZE;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EVENT_PAGE_SIZE) {
    throw apiError.validation(`limit 必须在 1 到 ${MAX_EVENT_PAGE_SIZE} 之间`, {
      field: "limit",
      max: MAX_EVENT_PAGE_SIZE,
    });
  }
  const after = options.after === undefined ? 0n : assertSequenceOrZero(options.after, "after");

  // 多读一条，用来判断还有没有下一页。
  const result = await deps.pool.query<EventRow>(
    `SELECT ${EVENT_COLUMNS} FROM run_events
      WHERE run_id = $1 AND source_seq > $2::bigint
      ORDER BY source_seq ASC
      LIMIT $3`,
    [id, after.toString(), limit + 1],
  );
  const rows = result.rows.slice(0, limit);
  const events = rows.map(toRecorded);
  const last = events[events.length - 1];
  return {
    runId: id,
    events,
    nextAfter: last === undefined ? after.toString() : last.sourceSeq,
    hasMore: result.rows.length > limit,
  };
}

function assertSequenceOrZero(raw: unknown, field: string): bigint {
  if (raw === undefined || raw === null) return 0n;
  if (raw === 0 || raw === "0") return 0n;
  return assertSequence(raw, field);
}

/* ================================================================== */
/* 写路径                                                              */
/* ================================================================== */

/**
 * 上报一批运行活动。
 *
 * 三条单独验收都在返回值与库里看得见：
 *  - 重复活动不重复写 → `inserted` 只数新行，同序号同内容进 `replayed`；
 *  - 旧 fence 或错会话拒绝 → `RUN_LEASE_EXPIRED` / `CONFLICT session-conflict`；
 *  - 敏感内容不进共享活动 → 写库前拒收，时间线上只有计数与类别。
 */
export async function reportRunEvents(
  deps: RunEventsDeps,
  principal: Principal,
  runId: string,
  input: ReportEventsInput,
): Promise<ReportEventsOutcome> {
  if (principal.kind !== RUN_EVENTS_REPORTER_KIND) {
    throw apiError.forbidden("只有 Runner 身份可以上报运行活动");
  }

  const id = assertUuid(runId, "runId");
  const workerId = nonBlank(input.workerId, "workerId", MAX_WORKER_ID_LENGTH);
  const sessionId = nonBlank(input.sessionId, "sessionId", MAX_WORKER_ID_LENGTH);
  const events = assertBatch(input.events);

  const newId = deps.newId ?? (() => crypto.randomUUID());
  const now = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) throw apiError.internal("now 不是有效的时间点");

  // 事务外先看一眼这条运行存在与否，好把项目锁改到 run 锁前面。
  const peek = await readRunRow(deps.pool, id);
  if (peek === null) throw apiError.notFound("这条运行不存在或无权访问");

  const batchId = newId();

  return withTransaction(deps.pool, async (client) => {
    await lockProject(client, peek.project_id);
    const run = await lockRun(client, id);
    if (run === null) throw apiError.notFound("这条运行不存在或无权访问");

    if (run.state === "finished" || run.state === "lost" || run.state === "canceled") {
      throw new ApiError("CONFLICT", `这条运行已结束（${run.state}），不再接收活动事件`, {
        runId: run.id,
        state: run.state,
        reason: "run-terminal" satisfies ActivityRejection,
      });
    }

    const leaseScope = run.state === "claimed" ? "start" : run.state === "stopping" ? "stop" : "progress";
    const guard = await requireLease(client, {
      runId: run.id,
      workerId,
      fence: input.fence,
      scope: leaseScope,
      now,
    });

    const registeredSession = await readSessionId(client, run.id, guard.attempt);
    if (registeredSession === null) {
      throw new ApiError("CONFLICT", "这条运行还没有登记原生会话，无法对上来的是哪个会话", {
        runId: run.id,
        attempt: guard.attempt,
        reason: "session-conflict" satisfies ActivityRejection,
      });
    }
    if (registeredSession !== sessionId) {
      throw new ApiError("CONFLICT", "这次上报的会话不是这条运行登记的会话", {
        runId: run.id,
        attempt: guard.attempt,
        registeredSessionId: registeredSession,
        reason: "session-conflict" satisfies ActivityRejection,
      });
    }

    // 同一个序号可能已经在库里。先取出来逐条比对：一模一样是回放，
    // 内容不同就是上报方把两件事编成了同一个号。
    const sequences = events.map((event) => event.sourceSeq.toString());
    const existing = await client.query<EventRow>(
      `SELECT ${EVENT_COLUMNS} FROM run_events
        WHERE run_id = $1 AND source_seq = ANY($2::bigint[])`,
      [run.id, sequences],
    );
    const bySeq = new Map<string, EventRow>();
    for (const row of existing.rows) bySeq.set(row.source_seq, row);

    const fresh: Array<{ row: (typeof events)[number]; index: number }> = [];
    let replayed = 0;
    for (let index = 0; index < events.length; index += 1) {
      const event = events[index] as (typeof events)[number];
      const found = bySeq.get(event.sourceSeq.toString());
      if (found === undefined) {
        fresh.push({ row: event, index });
        continue;
      }
      const same =
        found.kind === event.kind &&
        found.tool === event.tool &&
        found.text === event.text &&
        found.native_type === event.nativeType &&
        (event.observedAt === null ||
          found.observed_at.getTime() === event.observedAt.getTime());
      if (!same) {
        throw new ApiError(
          "CONFLICT",
          `events[${index}].sourceSeq=${event.sourceSeq} 已经有一条内容不同的事件；同一个号不能代表两件事`,
          {
            runId: run.id,
            attempt: guard.attempt,
            sourceSeq: event.sourceSeq.toString(),
            reason: "source-seq-conflict" satisfies ActivityRejection,
          },
        );
      }
      replayed += 1;
    }

    // 一条 `INSERT ... SELECT ... ON CONFLICT DO NOTHING` 代替逐条插入。
    //
    // 原来每个事件一次往返，一批最多 200 条，且整段在项目行锁之内。改成批量之后
    // 仍然保留「并发下另一个事务抢先写了同一序号」的语义：`DO NOTHING` 不返回
    // 那几行，用「返回了几行」与「送进去几行」的差就能算出回放数。
    const written: RecordedActivity[] = [];
    if (fresh.length > 0) {
      const inserted = await client.query<EventRow>(
        `INSERT INTO run_events
                (id, project_id, run_id, work_order_id, attempt, instance_id, source_seq,
                 kind, tool, text, native_type, observed_at, recorded_at, worker_id, batch_id)
         SELECT id, project_id, run_id, work_order_id, attempt, instance_id, source_seq,
                kind, tool, text, native_type, observed_at, $15::timestamptz, worker_id, batch_id
           FROM unnest(
                  $1::uuid[], $2::uuid[], $3::uuid[], $4::uuid[], $5::int[], $6::uuid[],
                  $7::bigint[], $8::text[], $9::text[], $10::text[], $11::text[],
                  $12::timestamptz[], $13::text[], $14::uuid[]
                ) AS t(id, project_id, run_id, work_order_id, attempt, instance_id, source_seq,
                       kind, tool, text, native_type, observed_at, worker_id, batch_id)
         ON CONFLICT (run_id, source_seq) DO NOTHING
         RETURNING ${EVENT_COLUMNS}`,
        [
          fresh.map(() => newId()),
          fresh.map(() => run.project_id),
          fresh.map(() => run.id),
          fresh.map(() => run.work_order_id),
          fresh.map(() => guard.attempt),
          fresh.map(() => run.instance_id),
          fresh.map(({ row }) => row.sourceSeq.toString()),
          fresh.map(({ row }) => row.kind),
          fresh.map(({ row }) => row.tool),
          fresh.map(({ row }) => row.text),
          fresh.map(({ row }) => row.nativeType),
          fresh.map(({ row }) => (row.observedAt ?? now).toISOString()),
          fresh.map(() => workerId),
          fresh.map(() => batchId),
          now.toISOString(),
        ],
      );
      for (const row of inserted.rows) written.push(toRecorded(row));
      // 并发下另一个事务抢先写了同一序号：按回放处理。
      replayed += fresh.length - inserted.rows.length;
    }

    if (written.length > 0) {
      const kinds = new Set(written.map((event) => event.kind));
      await appendProjectEvent(client, {
        projectId: run.project_id,
        type: RUN_ACTIVITY_EVENT,
        resourceId: run.id,
        version: 1,
        summary: {
          runId: run.id,
          workOrderId: run.work_order_id,
          attempt: guard.attempt,
          batchId,
          inserted: written.length,
          kinds: [...kinds].sort().join(","),
          firstSeq: written[0]?.sourceSeq ?? null,
          lastSeq: written[written.length - 1]?.sourceSeq ?? null,
        },
      });
    }

    return {
      runId: run.id,
      projectId: run.project_id,
      workOrderId: run.work_order_id,
      attempt: guard.attempt,
      batchId,
      inserted: written.length,
      replayed,
      events: written.sort((left, right) =>
        BigInt(left.sourceSeq) < BigInt(right.sourceSeq) ? -1 : 1,
      ),
      latestSourceSeq: await latestSourceSeq(client, run.id),
    };
  });
}
