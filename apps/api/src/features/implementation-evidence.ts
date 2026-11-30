/**
 * 「这个功能实际是怎么实现的？」——按交付提交读回答。
 *
 * ## 为什么答案挂在 SHA 上，而不是挂在功能上
 *
 * 一个功能会被实现很多次：第一次用 A 库，评审退回，第二次换成 B 库。如果
 * 这份读数只是「功能 X 的实现入口」，那么第二条记录一写，第一条就消失了——
 * 而人读版验收情境要的恰恰是「读者看到该 SHA 对应的 B、理由与已审说明；
 * **历史方案仍能打开**」。所以每一次回答都必须指名一个提交，读数是那个
 * 提交的读数；换一个提交就是另一份读数。
 *
 * ## 四个来源，一条证据链
 *
 * 一次实现说明由四样东西拼成，各有各的归属地，本模块只做读和拼接：
 *
 * 1. **被审的那份结单**（`closure_reports`，RP-R05）——`implementation_summary`
 *    （RP-R08 的 `libraries / steps / entryPaths / deviations`）、`observed_paths`
 *    （受信 Git 采集的实际改动）、`candidate_sha`。
 * 2. **那次审核**（`delivery_reviews`，RP-V03）——谁审的、什么时候、判了什么。
 *    没有这一行，结单就只是一份自述；「已审说明」与「执行者说它做完了」之间
 *    差的正是这一行。
 * 3. **那次运行批准的方案版本**（`runs.publication_revision`）——说明是照着第
 *    几版方案做的。少了它，「与方案一致」这句话无法核对。
 * 4. **批准过的实现卡**（`document_revisions.structured.implementationCard`，
 *    RP-D06）——计划里的 `plannedPaths`。它提供「本该在哪」，与第 1 条的
 *    「实际在哪」比较，才有偏差。
 *
 * ## 为什么未核验就是 null，不是空对象
 *
 * 一个 `{libraries: [], steps: []}` 的空说明与「这个人还没写说明」在页面上
 * 长得一模一样，而后者才是常见情形（旧工单、未经审核的结单）。所以没有已审核
 * 结单时 `evidence` 是 `null`，页面据此显示「尚无已核验的实现说明」，而不是
 * 渲染一片空白让人以为是说明写得很短。
 *
 * ## 多工单组合：来源要列出来，不能合并
 *
 * 一个功能可能由多张工单拼成（组合开发）。把它们的说明合并成一段，读者就
 * 再也回答不了「这条路径是谁改的、谁审的」。所以读数是 `sources[]`，每个来源
 * 一条；来源的 `candidate_sha` 与交付 SHA 不同的，`link` 标成 `pending-link`
 * （待核对），页面上与「当前交付」分开列——它不是错，它是「这段是别的提交
 * 里的事，还没并进最终交付」。
 *
 * ## 不做的事
 *
 * - 不判断对错。实现说明与偏差都是给人看的材料，判定在 RP-V03 的审核里，
 *   已经发生过；这里不重新判一遍，否则同一件事会有两个互相矛盾的结论。
 * - 不写任何东西。这是纯读模块，因此也不需要迁移。
 * - 不按路径反查功能。给一个文件路径问「谁改的」需要遍历所有提交，那是另一
 *   个工单；这里的索引是 SHA → 结单。
 */

import type { Pool, PoolClient } from "pg";

import { validateImplementationCard } from "@rotaryphone/contracts/documents/implementation-card";
import type { ImplementationCard } from "@rotaryphone/contracts/documents/implementation-card";

import { requireProjectRole, type ProjectPermission } from "../auth/project-guard.ts";
import type { ProjectGuardDeps } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { comparePlannedPaths } from "../documents/implementation-card.ts";
import { readEventWatermark } from "../events/project-log.ts";
import { apiError } from "../http/errors.ts";
import { assertUuid } from "./mutations.ts";

/** 读实现入口是读功能的一部分：只读权限足够，不需要审核权。 */
export const EVIDENCE_VIEW_PERMISSION: ProjectPermission = "feature.read";

/** 读数形状的版本。字段含义变了就 +1，老客户端按老含义读。 */
export const IMPLEMENTATION_EVIDENCE_SCHEMA = 1;

/** 一个来源最多带多少条路径。超出说明这份结单已经不该塞进页面了。 */
export const MAX_PATH_ENTRIES = 500;

/** 候选清单默认给几条。候选是「这个功能被实现过几次」的简表，不需要全量。 */
export const DEFAULT_CANDIDATE_LIMIT = 20;
export const MAX_CANDIDATE_LIMIT = 100;

export const SHA_PATTERN = /^[0-9a-f]{40}$/;

/**
 * 一条来源与本次读数目标的关系。
 *
 * - `current`：来源的候选就是目标提交（默认情形：就是当前交付）。
 * - `historical`：调用方点名要看另一个提交；这份读数可以读，但它不是当前交付，
 *   页面必须标注「历史」，否则读者会以为功能现在就是这样的。
 * - `pending-link`：来源有已审说明，但它对应的提交不是目标交付——多工单组合
 *   里常见。它待核对：要并进交付，得先集成并复测（RP-V05）。
 * - `unverified`：这张工单还没有已审核的结单，`evidence` 为 null。
 */
export const SOURCE_LINKS = ["current", "historical", "pending-link", "unverified"] as const;
export type SourceLink = (typeof SOURCE_LINKS)[number];

export interface ImplementationEvidenceQuery {
  /** 点名要看的候选提交。不给就用当前交付 SHA。 */
  candidate?: string;
  limit?: number;
}

/** 计划里的路径与实际路径的差集。计划侧来自实现卡，实际侧来自受信 Git。 */
export interface PathDelta {
  planned: readonly string[];
  actual: readonly string[];
  matched: readonly string[];
  /** 计划里说要改、实际没改：读者要知道「方案里这一步没做」。 */
  missing: readonly string[];
  /** 实际改了、计划里没写：不是错，是需要解释的偏差。 */
  unplanned: readonly string[];
}

/** 一份已审核的实现说明。 */
export interface ImplementationEvidenceEntry {
  /** 结单 id。同一工单重试三次就有三份，这里读的是被审的那一份。 */
  closureId: string;
  runId: string;
  attempt: number;
  /** 结单当时的状态。审核过的结单已经不在 review 里了，原样记下来。 */
  closureState: string;
  candidateSha: string | null;
  baseSha: string | null;
  /** RP-R08 的说明块，原样：{libraries, steps, entryPaths, deviations}。 */
  implementationSummary: Record<string, unknown> | null;
  /** 没有代码改动时的理由。设计单经常如此。 */
  noCodeReason: string | null;
  /** 受信 Git 采集的实际改动路径。页面以此为准。 */
  observedPaths: readonly string[];
  /** 执行者自报的路径。留在这里是为了让偏差可解释，不是用来覆盖上面那条。 */
  claimedPaths: readonly string[];
  /** 那次运行照着第几版批准方案做的。 */
  packageRevision: number | null;
  /** 谁审的。`null` 表示这份结单没有被审核过——那它就不是「已审说明」。 */
  reviewer: string | null;
  decision: "pass" | "return" | "block" | null;
  decidedAt: string | null;
  reviewedAt: string | null;
  recordedAt: string;
  /** 计划路径与实际路径的差集。没有实现卡时是 null：没有「本该」就没有偏差。 */
  paths: PathDelta | null;
}

export interface EvidenceSource {
  workOrderId: string;
  workOrderKey: string;
  workOrderType: string;
  /** 工单当前状态。审核结论早就下过了，这里读的是「现在在哪」。 */
  orderState: string;
  candidateSha: string | null;
  link: SourceLink;
  /** 未核验为 null——见文件头「为什么未核验就是 null」。 */
  evidence: ImplementationEvidenceEntry | null;
}

export interface CandidateRef {
  sha: string;
  /** 这个提交被哪些工单当过候选。 */
  workOrderIds: readonly string[];
  /** 至少有了一条已审核结单。 */
  verified: boolean;
  /** 最近一次审核时间；未审核为 null。 */
  verifiedAt: string | null;
}

/** 批准过的实现卡读数。 `card` 为 null 表示那版方案没写卡，或写的卡现在校验不过。 */
export interface PlanCardView {
  documentId: string;
  rev: number;
  sha256: string;
  title: string;
  card: ImplementationCard | null;
  /** 卡存在但校验不过时的逐字段问题。卡合法时为空。 */
  cardErrors: Readonly<Record<string, string>>;
  plannedPaths: readonly string[];
}

export interface FeatureImplementationEvidence {
  schema: number;
  feature: { id: string; key: string; title: string };
  /** 当前交付 SHA：本功能最近一次审核通过的候选。没有就是 null。 */
  deliverySha: string | null;
  /** 调用方点名的候选；没点名就是 null。 */
  requestedCandidate: string | null;
  /** 本次实际读的提交。两者都为空时为 null。 */
  targetSha: string | null;
  /** 至少有一个来源绑在 targetSha 上并且被审核过。 */
  verified: boolean;
  /** 本次读数是历史提交，不是当前交付。页面必须标注。 */
  historical: boolean;
  sources: readonly EvidenceSource[];
  candidates: readonly CandidateRef[];
  plan: PlanCardView | null;
  eventWatermark: string;
}

export interface ImplementationEvidenceDeps extends ProjectGuardDeps {
  pool: Pool;
}

/* ------------------------------------------------------------------ */
/* 输入                                                                */
/* ------------------------------------------------------------------ */

function normaliseCandidate(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw apiError.validation("candidate 必须是提交 SHA", { field: "candidate" });
  }
  const value = raw.trim().toLowerCase();
  if (value === "") return null;
  if (!SHA_PATTERN.test(value)) {
    // 只收完整 40 位：短 SHA 在仓库规模变大之后有歧义，而这里要的正是一个
    // 确定的提交，不是「大概是那个」。
    throw apiError.validation("candidate 必须是完整的 40 位十六进制提交 SHA", {
      field: "candidate",
    });
  }
  return value;
}

function normaliseLimit(raw: unknown): number {
  if (raw === undefined || raw === null) return DEFAULT_CANDIDATE_LIMIT;
  const value = typeof raw === "string" ? Number(raw) : raw;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw apiError.validation("limit 必须是正整数", { field: "limit" });
  }
  if (value > MAX_CANDIDATE_LIMIT) {
    throw apiError.validation(`limit 不得超过 ${MAX_CANDIDATE_LIMIT}`, { field: "limit" });
  }
  return value;
}

/** 整份读数是同一快照：交付 SHA 与它对应的来源必须出自同一时刻。 */
async function withSnapshot<T>(
  pool: Pick<Pool, "connect">,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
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

/* ------------------------------------------------------------------ */
/* 行 → 读数                                                           */
/* ------------------------------------------------------------------ */

interface FeatureRow {
  id: string;
  feature_key: string;
  title: string;
}

interface OrderRow {
  id: string;
  work_order_key: string;
  type: string;
  state: string;
}

interface ClosureRow {
  id: string;
  work_order_id: string;
  run_id: string;
  attempt: number;
  state: string;
  candidate_sha: string | null;
  base_sha: string | null;
  implementation_summary: unknown;
  no_code_reason: string | null;
  observed_paths: unknown;
  claimed_paths: unknown;
  recorded_at: Date;
  publication_revision: number | null;
  reviewer: string | null;
  decision: string | null;
  decided_at: Date | null;
}

const CLOSURE_SELECT = `SELECT c.id,
       c.work_order_id,
       c.run_id,
       c.attempt,
       c.state,
       c.candidate_sha,
       c.base_sha,
       c.implementation_summary,
       c.no_code_reason,
       c.observed_paths,
       c.claimed_paths,
       c.recorded_at,
       r.publication_revision,
       d.reviewer,
       d.decision,
       d.decided_at
  FROM closure_reports c
  JOIN work_orders w
    ON w.project_id = c.project_id AND w.id = c.work_order_id
  LEFT JOIN runs r
    ON r.project_id = c.project_id AND r.id = c.run_id
  LEFT JOIN delivery_reviews d
    ON d.closure_id = c.id`;

function asStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item === "string" && item !== "") seen.add(item);
  }
  return [...seen].sort();
}

function asObject(raw: unknown): Record<string, unknown> | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

function toEntry(row: ClosureRow, plan: PlanCardView | null): ImplementationEvidenceEntry {
  const observed = asStringArray(row.observed_paths).slice(0, MAX_PATH_ENTRIES);
  const claimed = asStringArray(row.claimed_paths).slice(0, MAX_PATH_ENTRIES);
  const decision = row.decision;
  const paths: PathDelta | null =
    plan === null || plan.plannedPaths.length === 0
      ? null
      : (() => {
          const delta = comparePlannedPaths(plan.plannedPaths, observed);
          return {
            planned: plan.plannedPaths,
            actual: observed,
            matched: delta.matched,
            missing: delta.missing,
            unplanned: delta.unplanned,
          };
        })();
  return {
    closureId: row.id,
    runId: row.run_id,
    attempt: row.attempt,
    closureState: row.state,
    candidateSha: row.candidate_sha,
    baseSha: row.base_sha,
    implementationSummary: asObject(row.implementation_summary),
    noCodeReason:
      row.no_code_reason === null || row.no_code_reason.trim() === "" ? null : row.no_code_reason,
    observedPaths: observed,
    claimedPaths: claimed,
    packageRevision: row.publication_revision,
    reviewer: row.reviewer,
    decision: decision === "pass" || decision === "return" || decision === "block" ? decision : null,
    decidedAt: row.decided_at === null ? null : row.decided_at.toISOString(),
    reviewedAt: row.decided_at === null ? null : row.decided_at.toISOString(),
    recordedAt: row.recorded_at.toISOString(),
    paths,
  };
}

/**
 * 结单里有没有「已审说明」。
 *
 * 两种情况都算没有：结单自身没有 `implementation_summary`，或者这份结单根本
 * 没被审核过。第二种更常见——审核没发生，说明就还只是自述。**有审核但说明为
 * 空**要算有：那样页面才能显示「审过了，但这个人没写实现说明」，这是需要补的
 * 事实，不是「未核验」。
 */
function hasReviewedSummary(row: ClosureRow): boolean {
  if (row.reviewer === null) return false;
  const summary = asObject(row.implementation_summary);
  // `{}` 是「有这一段、一个字没写」，与 NULL 一样不算说明：页面上它渲染出来
  // 与「这个人没写」完全一样，把它算作已核验只会让空白看起来像内容。
  if (summary === null || Object.keys(summary).length === 0) return false;
  return true;
}

/* ------------------------------------------------------------------ */
/* 读                                                                  */
/* ------------------------------------------------------------------ */

interface PlanSourceRow {
  document_id: string;
  rev: number;
  sha256: string;
  title: string;
  structured: unknown;
}

async function readPlanCard(client: PoolClient, projectId: string, featureId: string): Promise<PlanCardView | null> {
  const result = await client.query<PlanSourceRow>(
    `SELECT d.id AS document_id,
            d.approved_rev AS rev,
            r.sha256,
            d.title,
            r.structured
       FROM documents d
       JOIN document_revisions r
         ON r.document_id = d.id AND r.rev = d.approved_rev
      WHERE d.project_id = $1 AND d.feature_id = $2::uuid AND d.kind = 'plan'
      ORDER BY d.updated_at DESC
      LIMIT 1`,
    [projectId, featureId],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  const structured = asObject(row.structured) ?? {};
  const raw = structured["implementationCard"];
  if (raw === undefined) {
    // 旧方案没写卡：这不是错误。计划字段缺席，页面显示「这版方案没有实现卡」。
    return {
      documentId: row.document_id,
      rev: row.rev,
      sha256: row.sha256,
      title: row.title,
      card: null,
      cardErrors: {},
      plannedPaths: [],
    };
  }
  const { card, errors } = validateImplementationCard(raw);
  return {
    documentId: row.document_id,
    rev: row.rev,
    sha256: row.sha256,
    title: row.title,
    card,
    cardErrors: errors,
    // 卡校验不过时不拿半份路径去比：坏卡上的路径会让「偏差」看起来像是真的。
    plannedPaths: card === null ? [] : card.plannedPaths,
  };
}

async function readDeliverySha(client: PoolClient, projectId: string, featureId: string): Promise<string | null> {
  const result = await client.query<{ candidate_sha: string | null }>(
    `SELECT d.candidate_sha
       FROM delivery_reviews d
       JOIN work_orders w
         ON w.project_id = d.project_id AND w.id = d.work_order_id
      WHERE d.project_id = $1
        AND w.feature_id = $2::uuid
        AND d.decision = 'pass'
        AND d.candidate_sha IS NOT NULL
      ORDER BY d.decided_at DESC
      LIMIT 1`,
    [projectId, featureId],
  );
  return result.rows[0]?.candidate_sha ?? null;
}

/**
 * 按交付 SHA 读一个功能的已核验实现入口。
 *
 * 不传 `candidate` 时用当前交付 SHA；传了就按那个提交读，并标成历史。
 * 两者都没有（功能还没交付过）时返回一份空读数：`targetSha` 为 null、`sources`
 * 里每张工单都是 `unverified`——「还没交付」是答案，不是错误。
 */
export async function getFeatureImplementationEvidence(
  deps: ImplementationEvidenceDeps,
  principal: Principal,
  projectId: string,
  featureId: string,
  query: ImplementationEvidenceQuery = {},
): Promise<FeatureImplementationEvidence> {
  const project = assertUuid(projectId, "projectId");
  await requireProjectRole(deps, principal, project, EVIDENCE_VIEW_PERMISSION);
  const feature = assertUuid(featureId, "featureId");
  const requestedCandidate = normaliseCandidate(query.candidate);
  const limit = normaliseLimit(query.limit);

  return withSnapshot(deps.pool, async (client) => {
    const anchor = await client.query<FeatureRow>(
      `SELECT id, feature_key, title FROM features WHERE project_id = $1 AND id = $2::uuid`,
      [project, feature],
    );
    const row = anchor.rows[0];
    if (row === undefined) {
      // 异项目等同不存在：说「无权访问」会告诉对方这个 id 是真的。
      throw apiError.notFound("功能不存在或无权访问");
    }

    const orders = await client.query<OrderRow>(
      `SELECT id, work_order_key, type, state
         FROM work_orders
        WHERE project_id = $1 AND feature_id = $2::uuid
        ORDER BY number`,
      [project, feature],
    );
    const orderIds = orders.rows.map((order) => order.id);

    const deliverySha = await readDeliverySha(client, project, feature);
    const targetSha = requestedCandidate ?? deliverySha;
    const historical = requestedCandidate !== null && requestedCandidate !== deliverySha;

    const plan = await readPlanCard(client, project, feature);

    const closures =
      orderIds.length === 0
        ? { rows: [] as ClosureRow[] }
        : await client.query<ClosureRow>(
            `${CLOSURE_SELECT}
              WHERE c.project_id = $1 AND c.work_order_id = ANY($2::uuid[])
              ORDER BY c.recorded_at DESC`,
            [project, orderIds],
          );

    // 每张工单只取「一条」说明。默认取最新那条——多次尝试的历史不在这里列，
    // 那是工单详情页的事，功能页要的是结论。
    //
    // 但调用方点名一个提交时，要优先取「绑在那个提交上」的说明：否则问「第一版
    // 是怎么写的」会拿到第二版的内容，还标着「历史」——历史读到的却是新东西。
    // 所以两遍：先按目标提交找，找不到再退回最新。
    const byOrder = new Map<string, ClosureRow>();
    const fallback = new Map<string, ClosureRow>();
    for (const closure of closures.rows) {
      if (!hasReviewedSummary(closure)) continue;
      if (!fallback.has(closure.work_order_id)) fallback.set(closure.work_order_id, closure);
      if (targetSha !== null && closure.candidate_sha === targetSha && !byOrder.has(closure.work_order_id)) {
        byOrder.set(closure.work_order_id, closure);
      }
    }
    for (const [orderId, closure] of fallback) {
      if (!byOrder.has(orderId)) byOrder.set(orderId, closure);
    }

    const sources: EvidenceSource[] = [];
    for (const order of orders.rows) {
      const closure = byOrder.get(order.id);
      if (closure === undefined) {
        sources.push({
          workOrderId: order.id,
          workOrderKey: order.work_order_key,
          workOrderType: order.type,
          orderState: order.state,
          candidateSha: null,
          link: "unverified",
          evidence: null,
        });
        continue;
      }
      const entry = toEntry(closure, plan);
      const bound = targetSha !== null && closure.candidate_sha === targetSha;
      sources.push({
        workOrderId: order.id,
        workOrderKey: order.work_order_key,
        workOrderType: order.type,
        orderState: order.state,
        candidateSha: closure.candidate_sha,
        link: bound ? (historical ? "historical" : "current") : "pending-link",
        evidence: entry,
      });
    }

    const candidates = await readCandidates(client, project, feature, limit);
    const watermark = await readEventWatermark(client, project);

    return {
      schema: IMPLEMENTATION_EVIDENCE_SCHEMA,
      feature: { id: row.id, key: row.feature_key, title: row.title },
      deliverySha,
      requestedCandidate,
      targetSha,
      verified: sources.some((source) => source.link === "current" || source.link === "historical"),
      historical,
      sources,
      candidates,
      plan,
      eventWatermark: watermark,
    };
  });
}

/**
 * 候选清单：这个功能被实现过几次，每个提交落到哪。
 *
 * 只统计「被审过的候选」与「还在审核队列里的候选」——一个被退回、没有说明的
 * 结单不该出现在「实现过几次」的清单里。
 */
async function readCandidates(
  client: PoolClient,
  projectId: string,
  featureId: string,
  limit: number,
): Promise<CandidateRef[]> {
  const result = await client.query<{
    candidate_sha: string;
    work_order_ids: string[];
    verified: boolean;
    verified_at: Date | null;
  }>(
    `SELECT c.candidate_sha,
            array_agg(DISTINCT c.work_order_id) AS work_order_ids,
            bool_or(d.id IS NOT NULL) AS verified,
            max(d.decided_at) AS verified_at
       FROM closure_reports c
       JOIN work_orders w
         ON w.project_id = c.project_id AND w.id = c.work_order_id
       LEFT JOIN delivery_reviews d
         ON d.closure_id = c.id
      WHERE c.project_id = $1
        AND w.feature_id = $2::uuid
        AND c.candidate_sha IS NOT NULL
        AND c.implementation_summary IS NOT NULL
      GROUP BY c.candidate_sha
      ORDER BY max(c.recorded_at) DESC
      LIMIT $3`,
    [projectId, featureId, limit],
  );
  return result.rows.map((row) => ({
    sha: row.candidate_sha,
    workOrderIds: [...row.work_order_ids].sort(),
    verified: row.verified === true,
    verifiedAt: row.verified_at === null ? null : row.verified_at.toISOString(),
  }));
}

/* ------------------------------------------------------------------ */
/* 给别的模块用                                                        */
/* ------------------------------------------------------------------ */

/**
 * 一句话描述入口读数。给日志、事件与测试用，不给人看页面用。
 *
 * 刻意把「未核验」与「已核验」写成两种句子：一个 `""` 的空描述会在日志里
 * 消失，而「这个功能没有实现说明」恰恰是值得看见的事实。
 */
export function describeImplementationEvidence(result: FeatureImplementationEvidence): string {
  if (result.targetSha === null) {
    return `${result.feature.key} 尚未交付，没有可核验的实现说明`;
  }
  const verified = result.sources.filter((source) => source.link === "current" || source.link === "historical");
  if (verified.length === 0) {
    return `${result.feature.key} 在 ${result.targetSha.slice(0, 8)} 上没有已审核的实现说明`;
  }
  const paths = verified.reduce((sum, source) => sum + (source.evidence?.observedPaths.length ?? 0), 0);
  return `${result.feature.key} 在 ${result.targetSha.slice(0, 8)} 上有 ${verified.length} 份已审实现说明，共 ${paths} 条实际路径`;
}
