/**
 * 工单正文详情：把三个来源拼成一次读。
 *
 * `GET /work-orders/{id}` 回答的问题比列表页多一层：这一页既要看得见**当初
 * 批准的是什么**，也要看得见**现在到哪了**，还要看得见**结账时说成了什么**。
 * 三个来源分属三个模块（审批发布、进度指针、结单与审核），本模块只做一件事：
 * 在同一个快照里把它们取出来，交给 `@rotaryphone/domain` 的投影拼成正文。
 *
 * ## 为什么正文是"算"出来的
 *
 * IssueDeck 的 `ItemService.update(append_body=...)`（b9eb533，
 * `src/issuedeck/features/items/service.py:187`）是往正文里追加。这里不追加：
 * 三个区块各有自己的表、自己的写路径、自己的追加规则，正文只是它们的投影。
 * 追加式正文的代价是"现在到底写了什么"要靠解析，而且同一句话会以五个版本
 * 出现；投影式正文的代价是每次读多几次查询，换来的是原批准的 Markdown
 * 一个字节都没被改过（RP-R07 因此能把历史原样打开）。
 *
 * ## 三条规则
 *
 * 1. **一个快照。** 任务正文、进度指针、结单与审核在同一个 `REPEATABLE READ`
 *    READ ONLY 事务里读。分开读会拼出"结单记录说已审核，但审核行来自工单
 *    推进之前"这种自相矛盾的一页，读者无从判断谁是真的。
 *
 * 2. **三个区块各有各的"空"。** 没有进度不是"进度是空字符串"，是没有这份
 *    报告；没有结单不是"结单结论为空"，是还没结。这两件事在页面上要长得
 *    不一样，所以接口里用 `present: false`，不用空值。
 *
 * 3. **重试不能让旧报告冒充当前。** 进度指针由 RP-R04 维护，它比的是
 *    `runs.queue_seq` 而不是 ordinal（重试后 ordinal 从 1 重来）。本模块
 *    原样透传 `stale` 标志，并在正文里写明"进度停在上一次尝试"——把这条
 *    判断塞进正文渲染是刻意的：读者看的是正文，不是 API 字段。
 *
 * 本模块不做的事：
 *  - 不写任何东西。进度是 RP-R04 写的，结单是 RP-R05 写的，审核是 RP-V03 写的。
 *  - 不生成摘要。进度正文是上报方说的话，本模块只裁剪长度，不改措辞。
 *  - 不给历史。各次运行与全部进度报告是 RP-R07 的接口。
 */

import type { Pool, PoolClient } from "pg";

import {
  projectWorkOrderBody,
  type ApprovedTaskText,
  type ClosureBlock,
  type ClosureDecision,
  type ProgressBlock,
  type WorkOrderBodyView,
} from "@rotaryphone/domain";

import { apiError } from "../http/errors.ts";
import { requireProjectRole } from "../auth/project-guard.ts";
import type { ProjectGuardDeps } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { assertUuid } from "./draft.ts";

/** 读工单正文就是读计划。 */
export const WORK_ORDER_BODY_PERMISSION = "workOrder.read";

/** 单次读里一轮查询的条数上限；正文详情不该成为分页入口。 */
export const MAX_BODY_ARTIFACTS = 20;

export interface WorkOrderBodyDeps extends ProjectGuardDeps {
  readonly pool: Pool;
}

/** ``GET /work-orders/{id}`` 的返回体。 */
export interface WorkOrderDetail {
  readonly projectId: string;
  readonly workOrderId: string;
  readonly key: string;
  readonly number: number;
  readonly title: string;
  readonly type: string;
  readonly mode: string;
  readonly state: string;
  readonly featureId: string | null;
  readonly version: number;
  readonly publishedRevision: number | null;
  readonly approvedTaskText: WorkOrderBodyView["task"];
  readonly latestProgress: WorkOrderBodyView["progress"];
  readonly closure: WorkOrderBodyView["closure"];
  readonly bodyMarkdown: string;
  /** 读这一页时的事件水位；客户端据此判断自己是不是旧了。 */
  readonly eventHighWatermark: string;
}

/* ================================================================== */
/* 行类型                                                              */
/* ================================================================== */

interface OrderRow {
  id: string;
  project_id: string;
  number: number;
  work_order_key: string;
  title: string;
  type: string;
  mode: string;
  state: string;
  goal: string;
  scope: string;
  deliverables: unknown;
  criteria: unknown;
  feature_id: string | null;
  version: number;
  published_revision: number | null;
}

interface ProjectRow {
  time_zone: string;
}

interface PointerRow {
  run_id: string;
  report_id: string;
  ordinal: number;
  stage: string;
  summary: string;
  run_queue_seq: string;
  updated_at: Date;
  latest_seq: string | null;
}

interface ReportRow {
  id: string;
  run_id: string;
  attempt: number;
  ordinal: number;
  stage: string;
  summary: string;
  completed: unknown;
  next_step: string | null;
  blockers: unknown;
  citations: unknown;
  evidence_available: boolean;
  idle: boolean;
  source: string;
  generated_at: Date | null;
  recorded_at: Date;
  instance_name: string | null;
  instance_kind: string | null;
}

interface ClosureRow {
  id: string;
  run_id: string;
  attempt: number;
  outcome: string;
  state: string;
  summary: string;
  candidate_sha: string | null;
  base_sha: string | null;
  no_code_reason: string | null;
  open_issues: unknown;
  missing: unknown;
  evidence: unknown;
  id_bundle: string | null;
  id_report: string | null;
  recorded_by: string;
  recorded_at: Date;
  reviewer: string | null;
  decision: string | null;
  reason: string | null;
  decided_at: Date | null;
}

interface ArtifactRow {
  id: string;
  kind: string;
}

/* ================================================================== */
/* 读                                                                  */
/* ================================================================== */

/**
 * 一张工单的正文详情。
 *
 * 权限判断在事务**之外**：`requireProjectRole` 自己会开一次查询，放进只读
 * 快照里只会让快照多活一个用户的鉴权时间。
 */
export async function readWorkOrderBody(
  deps: WorkOrderBodyDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
): Promise<WorkOrderDetail> {
  assertUuid(projectId, "projectId");
  const id = assertUuid(workOrderId, "workOrderId");
  await requireProjectRole(deps, principal, projectId, WORK_ORDER_BODY_PERMISSION);

  return withSnapshot(deps.pool, async (client) => {
    const order = await readOrder(client, projectId, id);
    const zone = await readTimeZone(client, projectId);

    const pointer = await readPointer(client, projectId, id);
    const progress = pointer === null ? null : await readProgressFor(client, pointer);
    const closure = await readClosure(client, projectId, id);
    const artifacts = closure === null ? [] : await readArtifacts(client, projectId, closure);

    const watermark = await readWatermark(client, projectId);

    const task: ApprovedTaskText = {
      key: order.work_order_key,
      title: order.title,
      type: order.type,
      goal: order.goal,
      scope: order.scope,
      deliverables: Array.isArray(order.deliverables) ? order.deliverables : [],
      criteria: Array.isArray(order.criteria) ? order.criteria : [],
      publishedRevision: order.published_revision,
    };

    const body = projectWorkOrderBody({
      task,
      progress,
      closure: closure === null ? null : toClosureBlock(closure, artifacts),
      timeZone: zone,
    });

    return {
      projectId,
      workOrderId: id,
      key: order.work_order_key,
      number: order.number,
      title: order.title,
      type: order.type,
      mode: order.mode,
      state: order.state,
      featureId: order.feature_id,
      version: order.version,
      publishedRevision: order.published_revision,
      approvedTaskText: body.task,
      latestProgress: body.progress,
      closure: body.closure,
      bodyMarkdown: body.bodyMarkdown,
      eventHighWatermark: watermark,
    };
  });
}

async function readOrder(client: PoolClient, projectId: string, id: string): Promise<OrderRow> {
  const { rows } = await client.query<OrderRow>(
    `SELECT id, project_id, number, work_order_key, title, type, mode, state,
            goal, scope, deliverables, criteria, feature_id, version, published_revision
       FROM work_orders
      WHERE project_id = $1 AND id = $2::uuid`,
    [projectId, id],
  );
  const row = rows[0];
  // 跨项目的 id 与不存在的 id 给同一个答案：不泄漏「这个 id 存在」。
  if (row === undefined) throw apiError.notFound("工单不存在或无权访问");
  return row;
}

async function readTimeZone(client: PoolClient, projectId: string): Promise<string> {
  const { rows } = await client.query<ProjectRow>("SELECT time_zone FROM projects WHERE id = $1", [projectId]);
  const row = rows[0];
  if (row === undefined) throw apiError.notFound("项目不存在或无权访问");
  return row.time_zone;
}

/**
 * 当前进度指针。
 *
 * `latest_seq` 与指针自己的 `run_queue_seq` 一起取，`stale` 就是两者的大于
 * 关系——这是 RP-R04 定下的判据，本模块不重新解释它，只是跟着算一遍，
 * 免得为了一条布尔值再开一个连接。
 */
async function readPointer(client: PoolClient, projectId: string, workOrderId: string): Promise<PointerRow | null> {
  const { rows } = await client.query<PointerRow>(
    `SELECT p.run_id, p.report_id, p.ordinal, p.stage, p.summary,
            p.run_queue_seq::text AS run_queue_seq, p.updated_at,
            (SELECT MAX(r.queue_seq)::text FROM runs r
              WHERE r.project_id = p.project_id AND r.work_order_id = p.work_order_id) AS latest_seq
       FROM work_order_progress_pointers p
      WHERE p.project_id = $1 AND p.work_order_id = $2::uuid`,
    [projectId, workOrderId],
  );
  return rows[0] ?? null;
}

/**
 * 指针指向的那条报告。
 *
 * 用 `report_id` 直接取，不是"取最新一条"：指针记的就是"现在这条是哪条"，
 * 按时间重取会在两个进程的时点之间漂移。取不到说明数据被删了（外键是
 * CASCADE），此时报 500 比报"没有进度"诚实——那是数据完整性问题，不是
 * 业务状态。
 */
async function readProgressFor(client: PoolClient, pointer: PointerRow): Promise<ProgressBlock | null> {
  const { rows } = await client.query<ReportRow>(
    `SELECT r.id, r.run_id, r.attempt, r.ordinal, r.stage, r.summary, r.completed,
            r.next_step, r.blockers, r.citations, r.evidence_available, r.idle,
            r.source, r.generated_at, r.recorded_at,
            i.name AS instance_name, i.kind AS instance_kind
       FROM run_progress_reports r
       LEFT JOIN runs run ON run.project_id = r.project_id AND run.id = r.run_id
       LEFT JOIN harness_instances i ON i.id = run.instance_id
      WHERE r.id = $1::uuid`,
    [pointer.report_id],
  );
  const row = rows[0];
  if (row === undefined) {
    throw apiError.internal("进度指针指向的报告已不存在；这是数据完整性问题，请检查进度表");
  }
  return toProgressBlock(row, pointer);
}

function toProgressBlock(row: ReportRow, pointer: PointerRow): ProgressBlock {
  const stale = pointer.latest_seq !== null && BigInt(pointer.run_queue_seq) < BigInt(pointer.latest_seq);
  return {
    runId: row.run_id,
    ordinal: row.ordinal,
    stage: row.stage,
    runLabel: `Run ${String(pointer.ordinal)}`,
    harnessLabel: row.instance_name === null ? null : `${labelKind(row.instance_kind)} ${row.instance_name}`,
    // `generated_at` 是上报方说的时刻，`recorded_at` 是控制面收到的时刻。
    // 正文要的是"它说自己什么时候在做什么"，所以优先前者，缺了才用后者。
    reportedAt: (row.generated_at ?? row.recorded_at).toISOString(),
    summary: row.summary,
    completed: Array.isArray(row.completed) ? row.completed : [],
    inProgress: null,
    nextStep: row.next_step,
    blockers: Array.isArray(row.blockers) ? row.blockers : [],
    evidence: Array.isArray(row.citations) ? row.citations : [],
    evidenceAvailable: row.evidence_available,
    source: row.source,
    idle: row.idle,
    stale,
  };
}

function labelKind(kind: string | null): string {
  if (kind === null) return "";
  switch (kind) {
    case "codex":
      return "Codex";
    case "deepseek":
      return "DeepSeek";
    default:
      return kind;
  }
}

/**
 * 最近一份结单及其审核。
 *
 * 取**最新一次尝试**的结单，无论它是什么状态：一次失败的尝试也是这一页要
 * 说的事。审核按 `closure_id` 关联——`delivery_reviews.closure_id` 是真外键，
 * 所以"这份结单被谁判成了什么"是一对一的问题，不需要在应用层做匹配。
 */
async function readClosure(client: PoolClient, projectId: string, workOrderId: string): Promise<ClosureRow | null> {
  const { rows } = await client.query<ClosureRow>(
    `SELECT c.id, c.run_id, c.attempt, c.outcome, c.state, c.summary,
            c.candidate_sha, c.base_sha, c.no_code_reason,
            c.bundle_artifact_id AS id_bundle, c.report_artifact_id AS id_report,
            c.open_issues, c.missing, c.evidence,
            c.recorded_by, c.recorded_at,
            d.reviewer, d.decision, d.reason, d.decided_at
       FROM closure_reports c
       LEFT JOIN delivery_reviews d
              ON d.project_id = c.project_id AND d.closure_id = c.id
      WHERE c.project_id = $1 AND c.work_order_id = $2::uuid
      ORDER BY c.recorded_at DESC, c.attempt DESC
      LIMIT 1`,
    [projectId, workOrderId],
  );
  return rows[0] ?? null;
}

/**
 * 结单里点名的制品。
 *
 * 只回 id 与 kind：正文要能指向"证据在哪"，但下载是 RP-G10 的接口，那个
 * 接口有自己的权限与审计。把 `storage_key` 带进正文等于绕过它。
 */
async function readArtifacts(
  client: PoolClient,
  projectId: string,
  row: ClosureRow,
): Promise<readonly ArtifactRow[]> {
  const ids = new Set<string>();
  if (row.id_bundle !== null) ids.add(row.id_bundle);
  if (row.id_report !== null) ids.add(row.id_report);
  if (Array.isArray(row.evidence)) {
    for (const item of row.evidence) {
      if (typeof item === "object" && item !== null) {
        const candidate = (item as { artifactId?: unknown }).artifactId;
        if (typeof candidate === "string") ids.add(candidate);
      }
    }
  }
  if (ids.size === 0) return [];
  const { rows } = await client.query<ArtifactRow>(
    `SELECT id, kind FROM artifacts
      WHERE project_id = $1 AND state = 'ready' AND id = ANY($2::uuid[])
      ORDER BY kind, created_at
      LIMIT $3`,
    [projectId, [...ids], MAX_BODY_ARTIFACTS],
  );
  return rows;
}

function toClosureBlock(row: ClosureRow, artifacts: readonly ArtifactRow[]): ClosureBlock {
  return {
    closureId: row.id,
    runId: row.run_id,
    attempt: row.attempt,
    outcome: row.outcome,
    state: row.state,
    summary: row.summary,
    candidateSha: row.candidate_sha,
    baseSha: row.base_sha,
    recordedAt: row.recorded_at.toISOString(),
    recordedBy: row.recorded_by,
    reviewer: row.reviewer,
    decision: asDecision(row.decision),
    decidedAt: row.decided_at === null ? null : row.decided_at.toISOString(),
    reviewReason: row.reason,
    openIssues: Array.isArray(row.open_issues) ? row.open_issues : [],
    missing: Array.isArray(row.missing) ? row.missing : [],
    noCodeReason: row.no_code_reason,
    artifacts: artifacts.map((row2) => ({ id: row2.id, kind: row2.kind })),
  };
}

function asDecision(raw: string | null): ClosureDecision {
  if (raw === "pass" || raw === "return" || raw === "block") return raw;
  return null;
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
