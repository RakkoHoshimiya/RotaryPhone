/**
 * 工单的各次运行，与某次运行的历史报告。
 *
 * RP-R06 的正文只回答"现在"。这一页回答"一路是怎么走过来的"：
 * 一张工单跑过几次、每次怎么结束、每次说了什么。
 *
 * ## 为什么"第几次"是算出来的
 *
 * `runs` 表里没有 `attempt` 列——尝试号只出现在进度报告与结单上（那是它们
 * 各自的记录），而运行本身只有 `queue_seq`（身份式自增，比时间戳可靠）。
 * 所以本模块用 `ROW_NUMBER() OVER (ORDER BY queue_seq)` 现算"第几次"。
 *
 * 有一个必须绕开的坑：如果先按状态筛选再排序号，`?state=failed` 会把三次
 * 失败重新编号成 1、2、3，页面就会说"第一次尝试失败"而它其实是第三次。
 * 因此序号在筛选**之前**的 CTE 里算好，外层才筛。
 *
 * ## 为什么分页按 (run, 序号) 而不是时间
 *
 * `recorded_at` 会说谎：重发一次就变成刚收到。`queue_seq` 与 `ordinal` 不会
 * ——它们由写入方给定、单调、且已经是唯一键的一部分（`run_progress_reports`
 * 上有 `UNIQUE (run_id, ordinal)`）。游标用 `<` / `>` 严格比较，所以同一个
 * 游标重复请求会得到同一页，而不是"从这一条再来一次"的重叠页。
 *
 * ## 大日志去哪里
 *
 * 本模块不返回原始思考、不返回日志正文、不返回凭据。活动流只给"有多少条、
 * 最后一条什么时候"，正文与日志在制品里，走 RP-G10 的下载接口（那个接口有
 * 自己的权限与审计）。`stripForbidden` 是第二道闸：即便上游某个写入方漏了
 * 校验，读出来的时候也不会把 `token`/`environment` 这类键带到页面上。
 *
 * 本模块不做的事：
 *  - 不写任何东西，也不改指针。历史是只读的。
 *  - 不判断"这次运行算不算数"。那是结单与审核的事。
 *  - 不合并运行。一次运行一行；重试是新的一次，不是同一行的新版本。
 */

import type { Pool, PoolClient } from "pg";

import { FORBIDDEN_WIRE_FIELDS } from "@rotaryphone/contracts";

import { apiError } from "../http/errors.ts";
import { requireProjectRole } from "../auth/project-guard.ts";
import type { ProjectGuardDeps } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";

/** 读运行历史就是读计划。与 RP-R06 同一个权限，不另开一个更细的。 */
export const RUN_HISTORY_PERMISSION = "workOrder.read";

export const DEFAULT_RUN_PAGE_SIZE = 20;
export const MAX_RUN_PAGE_SIZE = 100;
export const DEFAULT_REPORT_PAGE = 20;
export const MAX_REPORT_PAGE = 100;

/** 运行的五种终局与两种进行中，逐字对齐 `runs_state_known`。 */
export const RUN_STATES = [
  "queued",
  "claimed",
  "running",
  "stopping",
  "finished",
  "lost",
  "canceled",
] as const;
export type RunState = (typeof RUN_STATES)[number];

/** 能选出"跑完了"的那些；筛选时一次给一组，不给状态就是全部。 */
export const TERMINAL_RUN_STATES: readonly RunState[] = ["finished", "lost", "canceled"];

/** 一次运行的结束方式，按页面上要说的那句话分。 */
export const RUN_OUTCOMES = ["in-flight", "finished", "lost", "canceled"] as const;
export type RunOutcome = (typeof RUN_OUTCOMES)[number];

export interface RunPageOptions {
  /** 只要这些状态的运行；省略 = 全部。 */
  readonly states?: readonly string[];
  readonly cursor?: string | null;
  readonly limit?: number;
}

export interface RunReportOptions {
  readonly cursor?: string | null;
  readonly limit?: number;
  /** 路由带了项目作用域时强制核对，防止跨项目按 id 直取。 */
  readonly projectId?: string | null;
}

/** 一次运行，按页面要渲染的样子。 */
export interface RunSummary {
  readonly runId: string;
  readonly workOrderId: string;
  /** 第几次尝试：在本工单全部运行里按 `queue_seq` 的位置，从 1 起。 */
  readonly attempt: number;
  readonly state: RunState;
  readonly outcome: RunOutcome;
  readonly queueSeq: string;
  readonly enqueuedAt: string;
  readonly enqueuedBy: string;
  readonly publicationRevision: number;
  readonly instanceName: string | null;
  readonly instanceKind: string | null;
  /** 结束时刻：取消、停止、观察到退出，取先有的那个。null = 还没结束。 */
  readonly endedAt: string | null;
  readonly stopRequestedAt: string | null;
  /** 进度报告条数与最后一条的时刻；0 与 null 说明这次运行什么都没说。 */
  readonly reportCount: number;
  readonly lastReportAt: string | null;
  /** 活动条数与最后一条的时刻。正文不在这里，只是"有多少"。 */
  readonly activityCount: number;
  readonly lastActivityAt: string | null;
  /** 结单的第几次尝试与状态；没有结单时都为 null。 */
  readonly closureAttempt: number | null;
  readonly closureState: string | null;
  readonly reconcileState: string | null;
}

export interface RunPage {
  readonly workOrderId: string;
  readonly runs: readonly RunSummary[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly eventWatermark: string;
}

/** 一条历史报告，按页面要渲染的样子。 */
export interface RunReport {
  readonly reportId: string;
  readonly runId: string;
  readonly attempt: number;
  readonly ordinal: number;
  readonly slotKey: string;
  readonly stage: string;
  readonly summary: string;
  readonly completed: readonly unknown[];
  readonly nextStep: string | null;
  readonly blockers: readonly unknown[];
  readonly citations: readonly string[];
  readonly evidenceAvailable: boolean;
  readonly evidenceNote: string | null;
  readonly idle: boolean;
  readonly source: string;
  readonly generatedAt: string | null;
  readonly recordedAt: string;
  readonly receivedBy: string;
  /** true = 这条里有被剥掉的东西（见 `stripForbidden`）。 */
  readonly redacted: boolean;
}

export interface RunReportPage {
  readonly runId: string;
  readonly reports: readonly RunReport[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly eventWatermark: string;
}

export interface RunHistoryDeps extends ProjectGuardDeps {
  readonly pool: Pool;
}

/* ================================================================== */
/* 游标                                                                */
/* ================================================================== */

const RUN_CURSOR_PREFIX = "run:";
const REPORT_CURSOR_PREFIX = "report:";

/** 运行游标：记住游标页自己的 `queue_seq`，下一段从严格小于它的开始。 */
export function encodeRunCursor(queueSeq: string | number | bigint): string {
  return Buffer.from(`${RUN_CURSOR_PREFIX}${String(queueSeq)}`, "utf8").toString("base64url");
}

export function decodeRunCursor(raw: string): string {
  return decodeCursor(raw, RUN_CURSOR_PREFIX, "cursor");
}

/** 报告游标：记住游标页自己的 `ordinal`，下一段从严格大于它的开始。 */
export function encodeReportCursor(ordinal: number): string {
  return Buffer.from(`${REPORT_CURSOR_PREFIX}${String(ordinal)}`, "utf8").toString("base64url");
}

export function decodeReportCursor(raw: string): number {
  const digits = decodeCursor(raw, REPORT_CURSOR_PREFIX, "cursor");
  if (!/^\d+$/.test(digits)) throw apiError.validation("游标格式不正确", { field: "cursor" });
  const ordinal = Number(digits);
  if (!Number.isSafeInteger(ordinal) || ordinal < 1) {
    throw apiError.validation("游标格式不正确", { field: "cursor" });
  }
  return ordinal;
}

function decodeCursor(raw: string, prefix: string, field: string): string {
  if (typeof raw !== "string" || raw === "") {
    throw apiError.validation("游标不能为空", { field });
  }
  const decoded = Buffer.from(raw, "base64url").toString("utf8");
  if (!decoded.startsWith(prefix)) {
    throw apiError.validation("游标格式不正确", { field });
  }
  const digits = decoded.slice(prefix.length);
  if (!/^\d+$/.test(digits)) throw apiError.validation("游标格式不正确", { field });
  return digits;
}

/* ================================================================== */
/* 词表与校验                                                          */
/* ================================================================== */

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(FORBIDDEN_WIRE_FIELDS);

/**
 * 递归剥掉禁止出现在共享页面上的键。
 *
 * 上游写入方（RP-R03/RP-R04）已经校验过一遍，这里是第二道闸：读模型是最后
 * 一个能把东西交出去的地方，漏一次就活在别人的浏览器缓存里。返回 `true`
 * 说明真的剥过东西——页面应当知道"这条被裁剪过"，而不是以为它本来就这样。
 */
export function stripForbidden(value: unknown): { value: unknown; redacted: boolean } {
  let redacted = false;
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (typeof node !== "object" || node === null) return node;
    const output: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(key)) {
        redacted = true;
        continue;
      }
      output[key] = walk(child);
    }
    return output;
  };
  return { value: walk(value), redacted };
}

function assertUuid(raw: unknown, field: string): string {
  const pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (typeof raw !== "string" || !pattern.test(raw.trim())) {
    throw apiError.validation(`${field} 必须是 UUID`, { field });
  }
  return raw.trim();
}

function assertLimit(raw: unknown, field: string, fallback: number, max: number): number {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw)) {
    throw apiError.validation(`${field} 必须是整数`, { field });
  }
  if (raw < 1 || raw > max) {
    throw apiError.validation(`${field} 必须在 1 到 ${max} 之间`, { field, min: 1, max });
  }
  return raw;
}

function assertStates(raw: readonly string[] | undefined): RunState[] {
  if (raw === undefined || raw.length === 0) return [];
  const states: RunState[] = [];
  for (const value of raw) {
    if (!(RUN_STATES as readonly string[]).includes(value)) {
      // 未知状态是客户端错误，不是空页：`?state=finished` 写成 `fnished`
      // 会永远得到"没有运行"，而没人会去看那个拼错的词。
      throw apiError.validation(`未知的运行状态：${value}`, { field: "state", allowed: RUN_STATES });
    }
    states.push(value as RunState);
  }
  return [...new Set(states)];
}

/* ================================================================== */
/* 行类型                                                              */
/* ================================================================== */

interface RunRow {
  id: string;
  work_order_id: string;
  state: RunState;
  queue_seq: string;
  enqueued_at: Date;
  enqueued_by: string;
  publication_revision: number;
  canceled_at: Date | null;
  stop_requested_at: Date | null;
  stopped_at: Date | null;
  exit_observed_at: Date | null;
  reconcile_state: string | null;
  attempt: string;
  instance_name: string | null;
  instance_kind: string | null;
  report_count: number;
  last_report_at: Date | null;
  activity_count: number;
  last_activity_at: Date | null;
  closure_attempt: number | null;
  closure_state: string | null;
}

interface ReportRow {
  id: string;
  run_id: string;
  attempt: number;
  ordinal: number;
  slot_key: string;
  stage: string;
  summary: string;
  completed: unknown;
  next_step: string | null;
  blockers: unknown;
  citations: unknown;
  evidence_available: boolean;
  evidence_note: string | null;
  idle: boolean;
  source: string;
  generated_at: Date | null;
  recorded_at: Date;
  received_by: string;
}

/* ================================================================== */
/* 读：一次工单跑过什么                                                */
/* ================================================================== */

/**
 * 一张工单的全部运行，最新的一次在最前。
 *
 * 序号在 CTE 里算，在外层才按状态筛——这个顺序是这条查询唯一容易写错的地方，
 * 理由见文件头。
 */
export async function listWorkOrderRuns(
  deps: RunHistoryDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
  options: RunPageOptions = {},
): Promise<RunPage> {
  assertUuid(projectId, "projectId");
  const orderId = assertUuid(workOrderId, "workOrderId");
  await requireProjectRole(deps, principal, projectId, RUN_HISTORY_PERMISSION);

  const states = assertStates(options.states);
  const limit = assertLimit(options.limit, "limit", DEFAULT_RUN_PAGE_SIZE, MAX_RUN_PAGE_SIZE);
  const after = options.cursor === undefined || options.cursor === null ? null : decodeRunCursor(options.cursor);

  return withSnapshot(deps.pool, async (client) => {
    const anchor = await client.query<{ id: string }>(
      "SELECT id FROM work_orders WHERE project_id = $1 AND id = $2::uuid",
      [projectId, orderId],
    );
    if (anchor.rows[0] === undefined) throw apiError.notFound("工单不存在或无权访问");

    const values: unknown[] = [projectId, orderId];
    const where: string[] = [];
    if (states.length > 0) {
      values.push(states);
      where.push(`r.state = ANY($${String(values.length)}::text[])`);
    }
    if (after !== null) {
      values.push(after);
      where.push(`r.queue_seq < $${String(values.length)}::bigint`);
    }
    values.push(limit + 1);

    const { rows } = await client.query<RunRow>(
      `WITH numbered AS (
         SELECT run.*, ROW_NUMBER() OVER (ORDER BY run.queue_seq) AS attempt
           FROM runs run
          WHERE run.project_id = $1 AND run.work_order_id = $2::uuid
       )
       SELECT r.id, r.work_order_id, r.state, r.queue_seq::text AS queue_seq,
              r.enqueued_at, r.enqueued_by, r.publication_revision,
              r.canceled_at, r.stop_requested_at, r.stopped_at, r.exit_observed_at,
              r.reconcile_state, r.attempt::text AS attempt,
              i.name AS instance_name, i.kind AS instance_kind,
              (SELECT count(*)::int FROM run_progress_reports p
                WHERE p.project_id = r.project_id AND p.run_id = r.id) AS report_count,
              (SELECT max(p.recorded_at) FROM run_progress_reports p
                WHERE p.project_id = r.project_id AND p.run_id = r.id) AS last_report_at,
              (SELECT count(*)::int FROM run_events e
                WHERE e.project_id = r.project_id AND e.run_id = r.id) AS activity_count,
              (SELECT max(e.recorded_at) FROM run_events e
                WHERE e.project_id = r.project_id AND e.run_id = r.id) AS last_activity_at,
              (SELECT max(c.attempt) FROM closure_reports c
                WHERE c.project_id = r.project_id AND c.run_id = r.id) AS closure_attempt,
              (SELECT c.state FROM closure_reports c
                WHERE c.project_id = r.project_id AND c.run_id = r.id
                ORDER BY c.attempt DESC LIMIT 1) AS closure_state
         FROM numbered r
         LEFT JOIN harness_instances i ON i.id = r.instance_id
        ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY r.queue_seq DESC
        LIMIT $${String(values.length)}`,
      values,
    );

    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      workOrderId: orderId,
      runs: page.map(toRunSummary),
      nextCursor: rows.length > limit && last !== undefined ? encodeRunCursor(last.queue_seq) : null,
      hasMore: rows.length > limit,
      eventWatermark: await readWatermark(client, projectId),
    };
  });
}

function toRunSummary(row: RunRow): RunSummary {
  return {
    runId: row.id,
    workOrderId: row.work_order_id,
    attempt: Number(row.attempt),
    state: row.state,
    outcome: outcomeOf(row.state),
    queueSeq: row.queue_seq,
    enqueuedAt: row.enqueued_at.toISOString(),
    enqueuedBy: row.enqueued_by,
    publicationRevision: row.publication_revision,
    instanceName: row.instance_name,
    instanceKind: row.instance_kind,
    endedAt: (row.exit_observed_at ?? row.stopped_at ?? row.canceled_at ?? null)?.toISOString() ?? null,
    stopRequestedAt: row.stop_requested_at === null ? null : row.stop_requested_at.toISOString(),
    reportCount: row.report_count,
    lastReportAt: row.last_report_at === null ? null : row.last_report_at.toISOString(),
    activityCount: row.activity_count,
    lastActivityAt: row.last_activity_at === null ? null : row.last_activity_at.toISOString(),
    closureAttempt: row.closure_attempt,
    closureState: row.closure_state,
    reconcileState: row.reconcile_state,
  };
}

/**
 * 状态 → 页面上要说的一句话。
 *
 * `lost` 是"租约过期且退出未证实"，它既不是成功也不是用户取消，所以单独
 * 一类：把它并进 `finished` 会让读者以为那次跑完了。
 */
export function outcomeOf(state: RunState): RunOutcome {
  switch (state) {
    case "finished":
      return "finished";
    case "lost":
      return "lost";
    case "canceled":
      return "canceled";
    case "queued":
    case "claimed":
    case "running":
    case "stopping":
      return "in-flight";
    default:
      return "in-flight";
  }
}

/* ================================================================== */
/* 读：一次运行说了什么                                                */
/* ================================================================== */

/**
 * 一次运行的全部进度报告，按序号升序。
 *
 * 升序而不是"最新在前"：读者在这一页是来顺着读的（"先说了什么、后说了
 * 什么"），而"现在到哪了"已经由 RP-R06 的正文回答过了。
 */
export async function listRunReports(
  deps: RunHistoryDeps,
  principal: Principal,
  runId: string,
  options: RunReportOptions = {},
): Promise<RunReportPage> {
  const id = assertUuid(runId, "runId");
  const limit = assertLimit(options.limit, "limit", DEFAULT_REPORT_PAGE, MAX_REPORT_PAGE);
  const after = options.cursor === undefined || options.cursor === null ? null : decodeReportCursor(options.cursor);
  const scoped = options.projectId === undefined || options.projectId === null ? null : assertUuid(options.projectId, "projectId");

  return withSnapshot(deps.pool, async (client) => {
    const run = await readRunAnchor(client, id);
    if (run === null) throw apiError.notFound("这条运行不存在或无权访问");
    // 路由带了项目作用域就核对：`/projects/A/.../runs/B 的 id` 不能因为
    // 调用者恰好也是 B 的成员就变成一次跨项目直读。
    if (scoped !== null && scoped !== run.project_id) {
      throw apiError.notFound("这条运行不存在或无权访问");
    }
    await requireProjectRole(deps, principal, run.project_id, RUN_HISTORY_PERMISSION);

    const values: unknown[] = [run.project_id, id];
    let where = "project_id = $1 AND run_id = $2::uuid";
    if (after !== null) {
      values.push(after);
      where += ` AND ordinal > $${String(values.length)}::int`;
    }
    values.push(limit + 1);

    const { rows } = await client.query<ReportRow>(
      `SELECT id, run_id, attempt, ordinal, slot_key, stage, summary, completed,
              next_step, blockers, citations, evidence_available, evidence_note,
              idle, source, generated_at, recorded_at, received_by
         FROM run_progress_reports
        WHERE ${where}
        ORDER BY ordinal ASC
        LIMIT $${String(values.length)}`,
      values,
    );

    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      runId: id,
      reports: page.map(toRunReport),
      nextCursor: rows.length > limit && last !== undefined ? encodeReportCursor(last.ordinal) : null,
      hasMore: rows.length > limit,
      eventWatermark: await readWatermark(client, run.project_id),
    };
  });
}

function toRunReport(row: ReportRow): RunReport {
  const completed = stripForbidden(Array.isArray(row.completed) ? row.completed : []);
  const blockers = stripForbidden(Array.isArray(row.blockers) ? row.blockers : []);
  const citations = Array.isArray(row.citations)
    ? row.citations.filter((item): item is string => typeof item === "string")
    : [];
  return {
    reportId: row.id,
    runId: row.run_id,
    attempt: row.attempt,
    ordinal: row.ordinal,
    slotKey: row.slot_key,
    stage: row.stage,
    summary: row.summary,
    completed: completed.value as readonly unknown[],
    nextStep: row.next_step,
    blockers: blockers.value as readonly unknown[],
    citations,
    evidenceAvailable: row.evidence_available,
    evidenceNote: row.evidence_note,
    idle: row.idle,
    source: row.source,
    generatedAt: row.generated_at === null ? null : row.generated_at.toISOString(),
    recordedAt: row.recorded_at.toISOString(),
    receivedBy: row.received_by,
    redacted: completed.redacted || blockers.redacted,
  };
}

async function readRunAnchor(client: PoolClient, runId: string): Promise<{ project_id: string } | null> {
  const { rows } = await client.query<{ project_id: string }>(
    "SELECT project_id FROM runs WHERE id = $1::uuid",
    [runId],
  );
  return rows[0] ?? null;
}

async function readWatermark(client: PoolClient, projectId: string): Promise<string> {
  const { rows } = await client.query<{ seq: string | null }>(
    "SELECT MAX(seq)::text AS seq FROM project_events WHERE project_id = $1",
    [projectId],
  );
  return rows[0]?.seq ?? "0";
}

async function withSnapshot<T>(pool: Pick<Pool, "connect">, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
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
