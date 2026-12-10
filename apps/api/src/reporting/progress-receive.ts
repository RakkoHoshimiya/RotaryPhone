/**
 * 保存周期进度与最新指针。
 *
 * runner 每五分钟说一次「我现在到哪了」（RP-R02 决定时点，RP-R01 决定正文）。
 * 这个模块只回答一件事：**这一次说的，要不要成为「当前进度」**。
 *
 * 四条规则决定了这个模块的形状：
 *
 * 1. **历史和指针分开。** 报告一旦落库就不再改（072 用触发器挡住 UPDATE）。
 *    「当前进度」是另一张表，每个工单一行。把两者合成一张表的话，要么
 *    历史被覆盖成最新一条（审计时查不到「周二说卡住了」），要么每个看板都要
 *    扫一遍全量再取最大——前者丢事实，后者在每个页面上重复。
 *
 * 2. **迟到的报告合法，但不能把正文倒回去。** ordinal=4 之后再来 ordinal=3，
 *    3 进历史、可查，但指针不动。指针记的是「位置」而不是「收到的时刻」：
 *    `recorded_at` 会说谎（重发一次就变成刚收到），`ordinal` 不会。
 *
 * 3. **旧 run 不能抢回指针，靠的是队列位置而不是状态判断。** 工单重试会产生
 *    新的 run，它的 ordinal 从 1 重新开始，所以跨 run 比 ordinal 没有意义。
 *    比 `runs.queue_seq` 有意义：它单调、唯一、已经存在。旧 run 的报告因此
 *    在算术上就输了，不需要任何「这条 run 是不是已经结束」的启发式。
 *
 * 4. **同一个 slot 送两次是回放，不是第二条。** slotKey 由 runner 的时钟给出
 *    （RP-R02），重连重发时不变。键相同、内容相同 → 返回原记录并标 `replayed`；
 *    键相同、内容不同 → 409。静默保留先到的那条会让「五分钟里到底报告了什么」
 *    变得不可知。
 *
 * 本模块不做的事：
 *  - 不改工单状态。进度不是状态迁移，报告写「done」不结单；结单是 RP-R05。
 *  - 不裁决报告是否可信。`source` / `evidenceAvailable` 由 RP-R01 判定后带过来，
 *    这里只负责原样保存并让读者能按它筛选。
 *  - 不生成报告正文。归纳属于 runner 侧（RP-R01），控制面不重算。
 */

import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";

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

/** 只有 Runner 有 run，也就只有它能报运行进度。 */
export const PROGRESS_REPORTER_KIND = "runner";

/** 与 RP-R01 的 `PROGRESS_STAGES` 同一套词。这里再列一遍是为了让约束落在表上。 */
export const PROGRESS_STAGES = [
  "planning",
  "editing",
  "testing",
  "reviewing",
  "blocked",
  "done",
  "unknown",
] as const;
export type ProgressStage = (typeof PROGRESS_STAGES)[number];

/** 报告正文能信到什么程度。 */
export const PROGRESS_SOURCES = ["verified", "self-reported", "inferred"] as const;
export type ProgressSource = (typeof PROGRESS_SOURCES)[number];

export const MAX_SUMMARY_LENGTH = 600;
export const MAX_ITEM_LENGTH = 200;
export const MAX_COMPLETED = 8;
export const MAX_BLOCKERS = 6;
export const MAX_CITATIONS = 12;
export const MAX_REJECTED_CLAIMS = 20;
export const MAX_SLOT_KEY_LENGTH = 200;
export const MAX_ORDINAL = 1_000_000;
export const MAX_EVIDENCE_NOTE_LENGTH = 500;
export const MAX_PRINCIPAL_ID_LENGTH = 200;
export const DEFAULT_REPORT_PAGE_SIZE = 20;
export const MAX_REPORT_PAGE_SIZE = 100;

/** 一条周期报告落库后在项目时间线上留的摘要事件。 */
export const RUN_PROGRESS_EVENT = "run.progress_recorded";

/**
 * 拒收与拒绝的理由，全部挂在 `details.reason` 上——`ERROR_CODES` 是定稿的
 * 十一项，加一项等于改契约。
 */
export const PROGRESS_REJECTIONS = [
  "run-terminal",
  "session-conflict",
  "slot-conflict",
  "ordinal-conflict",
  "not-a-run-report",
] as const;
export type ProgressRejection = (typeof PROGRESS_REJECTIONS)[number];

/** 指针为什么没往前走。不是错误，是这次写入的正常结果之一。 */
export const POINTER_DECISIONS = [
  "advanced",
  "held-older",
  "held-stale-run",
  "held-replay",
] as const;
export type PointerDecision = (typeof POINTER_DECISIONS)[number];

const SLOT_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@:-]*$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* ================================================================== */
/* 输入与输出形状                                                      */
/* ================================================================== */

/** 一条「已完成」的条目：说了什么、凭什么这么说。 */
export interface ProgressClaim {
  readonly text: string;
  readonly source: ProgressSource;
  /** 指向活动流 / 文件观察的定位；没有就是没有。 */
  readonly citation: string | null;
}

/** 报告正文。字段与 RP-R01 的 `ProgressReport` 对齐，但只收要存的那部分。 */
export interface ProgressReportBody {
  readonly stage: ProgressStage;
  readonly summary: string;
  readonly completed?: readonly ProgressClaim[];
  readonly nextStep?: string | null;
  readonly blockers?: readonly string[];
  readonly citations?: readonly string[];
  readonly evidenceAvailable?: boolean;
  readonly evidenceNote?: string | null;
  readonly idle?: boolean;
  readonly heartbeat?: {
    readonly lastSubstantiveAt?: string | null;
    readonly heartbeatAt?: string | null;
    readonly idleMs?: number | null;
  };
  readonly rejectedClaims?: readonly { readonly claim: string; readonly reason: string }[];
  readonly source: ProgressSource;
  readonly generatedAt?: string | null;
}

export interface RecordProgressInput {
  readonly workerId: string;
  readonly fence: string | number;
  /** 这一次尝试登记的原生会话。对不上就是别的东西在冒名。 */
  readonly sessionId: string;
  /** RP-R02 给出的稳定槽键，重发时不变。 */
  readonly slotKey: string;
  /** 这条 run 时间线上的位置。 */
  readonly ordinal: number;
  readonly report: ProgressReportBody;
}

/** 存下来的一条报告。 */
export interface StoredProgressReport {
  readonly reportId: string;
  readonly runId: string;
  readonly projectId: string;
  readonly workOrderId: string;
  readonly attempt: number;
  readonly slotKey: string;
  readonly ordinal: number;
  readonly stage: ProgressStage;
  readonly summary: string;
  readonly completed: readonly ProgressClaim[];
  readonly nextStep: string | null;
  readonly blockers: readonly string[];
  readonly citations: readonly string[];
  readonly evidenceAvailable: boolean;
  readonly evidenceNote: string | null;
  readonly idle: boolean;
  readonly heartbeat: Record<string, unknown>;
  readonly rejectedClaims: readonly { readonly claim: string; readonly reason: string }[];
  readonly source: ProgressSource;
  readonly generatedAt: string | null;
  readonly contentHash: string;
  readonly receivedBy: string;
  readonly recordedAt: string;
}

/** 一次写入的结果：存了哪条、是不是回放、指针动没动。 */
export interface RecordProgressOutcome {
  readonly report: StoredProgressReport;
  /** true = 这个 slot 之前就送过，内容一致，本次没有新写。 */
  readonly replayed: boolean;
  readonly pointer: PointerDecision;
  /** 指针当前指向的报告（可能就是刚写的这条）。 */
  readonly current: ProgressPointer | null;
}

/** 「当前进度」指向哪。 */
export interface ProgressPointer {
  readonly workOrderId: string;
  readonly runId: string;
  readonly reportId: string;
  readonly ordinal: number;
  readonly stage: ProgressStage;
  readonly summary: string;
  readonly updatedAt: string;
  /** true = 这条指针不属于最新那次 run。读者据此知道「进度停在上一次尝试」。 */
  readonly stale: boolean;
}

export interface RecordProgressDeps {
  readonly pool: Pool;
  readonly now?: () => Date;
  readonly newId?: () => string;
  readonly services?: ProjectGuardDeps["services"];
  readonly integrations?: ProjectGuardDeps["integrations"];
}

export interface ReadProgressOptions {
  readonly limit?: number;
  /** 只读某条 run 的报告；省略则读整个工单。 */
  readonly runId?: string;
}

export interface ProgressHistory {
  readonly workOrderId: string;
  readonly reports: readonly StoredProgressReport[];
  readonly current: ProgressPointer | null;
}

/* ================================================================== */
/* 行类型与投影                                                        */
/* ================================================================== */

interface RunRow {
  id: string;
  project_id: string;
  work_order_id: string;
  state: string;
  queue_seq: string;
}

interface ReportRow {
  id: string;
  project_id: string;
  run_id: string;
  work_order_id: string;
  attempt: number;
  slot_key: string;
  ordinal: number;
  stage: string;
  summary: string;
  completed: unknown;
  next_step: string | null;
  blockers: unknown;
  citations: unknown;
  evidence_available: boolean;
  evidence_note: string | null;
  idle: boolean;
  heartbeat: unknown;
  rejected_claims: unknown;
  source: string;
  generated_at: Date | null;
  content_hash: string;
  received_by: string;
  recorded_at: Date;
}

interface PointerRow {
  project_id: string;
  work_order_id: string;
  run_id: string;
  report_id: string;
  ordinal: number;
  stage: string;
  summary: string;
  run_queue_seq: string;
  updated_at: Date;
  latest_seq: string | null;
}

const REPORT_COLUMNS = `id, project_id, run_id, work_order_id, attempt, slot_key, ordinal,
       stage, summary, completed, next_step, blockers, citations, evidence_available,
       evidence_note, idle, heartbeat, rejected_claims, source, generated_at,
       content_hash, received_by, recorded_at`;

function asStage(raw: string): ProgressStage {
  return (PROGRESS_STAGES as readonly string[]).includes(raw) ? (raw as ProgressStage) : "unknown";
}

function asSource(raw: string): ProgressSource {
  return (PROGRESS_SOURCES as readonly string[]).includes(raw)
    ? (raw as ProgressSource)
    : "inferred";
}

function toClaims(raw: unknown): ProgressClaim[] {
  if (!Array.isArray(raw)) return [];
  const out: ProgressClaim[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const candidate = item as Record<string, unknown>;
    const text = typeof candidate.text === "string" ? candidate.text : "";
    if (text === "") continue;
    out.push({
      text,
      source: asSource(typeof candidate.source === "string" ? candidate.source : "inferred"),
      citation: typeof candidate.citation === "string" ? candidate.citation : null,
    });
  }
  return out;
}

function toStrings(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string");
}

function toRejected(raw: unknown): Array<{ claim: string; reason: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ claim: string; reason: string }> = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const candidate = item as Record<string, unknown>;
    if (typeof candidate.claim !== "string" || typeof candidate.reason !== "string") continue;
    out.push({ claim: candidate.claim, reason: candidate.reason });
  }
  return out;
}

function toReport(row: ReportRow): StoredProgressReport {
  return {
    reportId: row.id,
    runId: row.run_id,
    projectId: row.project_id,
    workOrderId: row.work_order_id,
    attempt: row.attempt,
    slotKey: row.slot_key,
    ordinal: row.ordinal,
    stage: asStage(row.stage),
    summary: row.summary,
    completed: toClaims(row.completed),
    nextStep: row.next_step,
    blockers: toStrings(row.blockers),
    citations: toStrings(row.citations),
    evidenceAvailable: row.evidence_available,
    evidenceNote: row.evidence_note,
    idle: row.idle,
    heartbeat:
      typeof row.heartbeat === "object" && row.heartbeat !== null && !Array.isArray(row.heartbeat)
        ? (row.heartbeat as Record<string, unknown>)
        : {},
    rejectedClaims: toRejected(row.rejected_claims),
    source: asSource(row.source),
    generatedAt: row.generated_at === null ? null : row.generated_at.toISOString(),
    contentHash: row.content_hash,
    receivedBy: row.received_by,
    recordedAt: row.recorded_at.toISOString(),
  };
}

function toPointer(row: PointerRow): ProgressPointer {
  return {
    workOrderId: row.work_order_id,
    runId: row.run_id,
    reportId: row.report_id,
    ordinal: row.ordinal,
    stage: asStage(row.stage),
    summary: row.summary,
    updatedAt: row.updated_at.toISOString(),
    // 队列位置比当前最新那条 run 小的指针，就是「上一次尝试留下的」。
    stale: row.latest_seq !== null && BigInt(row.run_queue_seq) < BigInt(row.latest_seq),
  };
}

/* ================================================================== */
/* 校验                                                                */
/* ================================================================== */

function assertUuid(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !UUID_PATTERN.test(raw)) {
    throw apiError.validation(`${field} 必须是 UUID`, { field });
  }
  return raw;
}

function nonBlank(raw: unknown, field: string, max: number): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation(`${field} 不能为空`, { field });
  }
  const value = raw.trim();
  if (value.length > max) {
    throw apiError.validation(`${field} 最长为 ${max} 个字符`, { field });
  }
  return value;
}

function optionalText(raw: unknown, field: string, max: number): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw apiError.validation(`${field} 必须是字符串`, { field });
  }
  const value = raw.trim();
  if (value === "") return null;
  if (value.length > max) {
    throw apiError.validation(`${field} 最长为 ${max} 个字符`, { field });
  }
  return value;
}

function assertSlotKey(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation("slotKey 不能为空", { field: "slotKey" });
  }
  const value = raw.trim();
  if (value.length > MAX_SLOT_KEY_LENGTH) {
    throw apiError.validation(`slotKey 最长为 ${MAX_SLOT_KEY_LENGTH} 个字符`, {
      field: "slotKey",
    });
  }
  if (!SLOT_KEY_PATTERN.test(value)) {
    throw apiError.validation("slotKey 只能由字母、数字与 . _ @ : - 组成", { field: "slotKey" });
  }
  return value;
}

function assertOrdinal(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw)) {
    throw apiError.validation("ordinal 必须是整数", { field: "ordinal" });
  }
  if (raw < 1 || raw > MAX_ORDINAL) {
    throw apiError.validation(`ordinal 必须在 1 到 ${MAX_ORDINAL} 之间`, {
      field: "ordinal",
      min: 1,
      max: MAX_ORDINAL,
    });
  }
  return raw;
}

function asInstant(raw: unknown, field: string): Date | null {
  if (raw === undefined || raw === null) return null;
  const parsed =
    raw instanceof Date
      ? raw
      : typeof raw === "string"
        ? new Date(raw)
        : new Date(Number.NaN);
  if (Number.isNaN(parsed.getTime())) {
    throw apiError.validation(`${field} 不是有效时间`, { field });
  }
  return parsed;
}

/** 一条「已完成」的条目。text 必填，source 必须是那三个之一。 */
function assertClaim(raw: unknown, field: string): ProgressClaim {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw apiError.validation(`${field} 必须是对象`, { field });
  }
  const candidate = raw as Record<string, unknown>;
  const text = nonBlank(candidate.text, `${field}.text`, MAX_ITEM_LENGTH);
  const source = candidate.source;
  if (typeof source !== "string" || !(PROGRESS_SOURCES as readonly string[]).includes(source)) {
    throw apiError.validation(`${field}.source 必须是 ${PROGRESS_SOURCES.join(" / ")} 之一`, {
      field: `${field}.source`,
      allowed: [...PROGRESS_SOURCES],
    });
  }
  return {
    text,
    source: source as ProgressSource,
    citation: optionalText(candidate.citation, `${field}.citation`, MAX_ITEM_LENGTH),
  };
}

function assertList<T>(
  raw: unknown,
  field: string,
  max: number,
  each: (item: unknown, path: string) => T,
): T[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw apiError.validation(`${field} 必须是数组`, { field });
  }
  if (raw.length > max) {
    throw apiError.validation(`${field} 最多 ${max} 项`, { field, maxItems: max });
  }
  return raw.map((item, index) => each(item, `${field}[${index}]`));
}

/** 报告正文的逐字段校验。未知键直接拒：这是脱敏的物理边界。 */
function assertReport(raw: unknown): ProgressReportBody {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw apiError.validation("report 必须是对象", { field: "report" });
  }
  const candidate = raw as Record<string, unknown>;

  const stage = candidate.stage;
  if (typeof stage !== "string" || !(PROGRESS_STAGES as readonly string[]).includes(stage)) {
    throw apiError.validation(`report.stage 必须是 ${PROGRESS_STAGES.join(" / ")} 之一`, {
      field: "report.stage",
      allowed: [...PROGRESS_STAGES],
    });
  }
  const source = candidate.source;
  if (typeof source !== "string" || !(PROGRESS_SOURCES as readonly string[]).includes(source)) {
    throw apiError.validation(`report.source 必须是 ${PROGRESS_SOURCES.join(" / ")} 之一`, {
      field: "report.source",
      allowed: [...PROGRESS_SOURCES],
    });
  }

  const summary = nonBlank(candidate.summary, "report.summary", MAX_SUMMARY_LENGTH);
  const nextStep = optionalText(candidate.nextStep, "report.nextStep", MAX_ITEM_LENGTH);
  const completed = assertList(candidate.completed, "report.completed", MAX_COMPLETED, assertClaim);
  const blockers = assertList(candidate.blockers, "report.blockers", MAX_BLOCKERS, (item, path) =>
    nonBlank(item, path, MAX_ITEM_LENGTH),
  );
  const citations = assertList(candidate.citations, "report.citations", MAX_CITATIONS, (item, path) =>
    nonBlank(item, path, MAX_ITEM_LENGTH),
  );
  const rejectedClaims = assertList(
    candidate.rejectedClaims,
    "report.rejectedClaims",
    MAX_REJECTED_CLAIMS,
    (item, path) => {
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        throw apiError.validation(`${path} 必须是对象`, { field: path });
      }
      const entry = item as Record<string, unknown>;
      return {
        claim: nonBlank(entry.claim, `${path}.claim`, MAX_ITEM_LENGTH),
        reason: nonBlank(entry.reason, `${path}.reason`, MAX_ITEM_LENGTH),
      };
    },
  );

  if (candidate.evidenceAvailable !== undefined && typeof candidate.evidenceAvailable !== "boolean") {
    throw apiError.validation("report.evidenceAvailable 必须是布尔值", {
      field: "report.evidenceAvailable",
    });
  }
  if (candidate.idle !== undefined && typeof candidate.idle !== "boolean") {
    throw apiError.validation("report.idle 必须是布尔值", { field: "report.idle" });
  }

  const evidenceNote = optionalText(candidate.evidenceNote, "report.evidenceNote", MAX_EVIDENCE_NOTE_LENGTH);
  const generatedAt = asInstant(candidate.generatedAt, "report.generatedAt");

  // heartbeat 是排障字段，形状不对就别存进去——一张永远解析不了的 jsonb
  // 会拖垮的是「心跳有没有动」这种最基本的判断。
  let heartbeat: ProgressReportBody["heartbeat"] = {};
  if (candidate.heartbeat !== undefined && candidate.heartbeat !== null) {
    if (typeof candidate.heartbeat !== "object" || Array.isArray(candidate.heartbeat)) {
      throw apiError.validation("report.heartbeat 必须是对象", { field: "report.heartbeat" });
    }
    const hb = candidate.heartbeat as Record<string, unknown>;
    heartbeat = {
      lastSubstantiveAt: optionalIso(hb.lastSubstantiveAt, "report.heartbeat.lastSubstantiveAt"),
      heartbeatAt: optionalIso(hb.heartbeatAt, "report.heartbeat.heartbeatAt"),
      idleMs:
        hb.idleMs === undefined || hb.idleMs === null
          ? null
          : typeof hb.idleMs === "number" && Number.isFinite(hb.idleMs) && hb.idleMs >= 0
            ? hb.idleMs
            : (() => {
                throw apiError.validation("report.heartbeat.idleMs 必须是非负数", {
                  field: "report.heartbeat.idleMs",
                });
              })(),
    };
  }

  return {
    stage: stage as ProgressStage,
    summary,
    completed,
    nextStep,
    blockers,
    citations,
    evidenceAvailable: candidate.evidenceAvailable === true,
    evidenceNote,
    idle: candidate.idle === true,
    heartbeat,
    rejectedClaims,
    source: source as ProgressSource,
    generatedAt: generatedAt === null ? null : generatedAt.toISOString(),
  };
}

function optionalIso(raw: unknown, field: string): string | null {
  const instant = asInstant(raw, field);
  return instant === null ? null : instant.toISOString();
}

/**
 * 正文指纹。
 *
 * 覆盖「这份报告说了什么」，不覆盖「什么时候收到的」。后者每重发一次就变，
 * 算进指纹里会让每一次网络重试都被判成「两份矛盾的报告」——RP-Q12 踩过
 * 这个坑，退出证明的指纹就是因为塞了 `observedAt` 才永远对不上。
 */
function reportHash(body: ProgressReportBody): string {
  const canonical = JSON.stringify({
    stage: body.stage,
    summary: body.summary,
    completed: (body.completed ?? []).map((claim) => [claim.text, claim.source, claim.citation]),
    nextStep: body.nextStep ?? null,
    blockers: body.blockers ?? [],
    citations: body.citations ?? [],
    evidenceAvailable: body.evidenceAvailable === true,
    evidenceNote: body.evidenceNote ?? null,
    idle: body.idle === true,
    heartbeat: body.heartbeat ?? {},
    rejectedClaims: (body.rejectedClaims ?? []).map((entry) => [entry.claim, entry.reason]),
    source: body.source,
    generatedAt: body.generatedAt ?? null,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/* ================================================================== */
/* 锁与读                                                              */
/* ================================================================== */

async function readRunRow(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
): Promise<RunRow | null> {
  const result = await reader.query<RunRow>(
    `SELECT id, project_id, work_order_id, state, queue_seq::text AS queue_seq
       FROM runs WHERE id = $1`,
    [runId],
  );
  return result.rows[0] ?? null;
}

async function lockRun(client: PoolClient, runId: string): Promise<RunRow | null> {
  const result = await client.query<RunRow>(
    `SELECT id, project_id, work_order_id, state, queue_seq::text AS queue_seq
       FROM runs WHERE id = $1 FOR UPDATE`,
    [runId],
  );
  return result.rows[0] ?? null;
}

async function lockProject(client: PoolClient, projectId: string): Promise<void> {
  const result = await client.query<{ id: string }>(
    "SELECT id FROM projects WHERE id = $1 FOR UPDATE",
    [projectId],
  );
  if (result.rowCount === 0) throw apiError.notFound("项目不存在或无权访问");
}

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

async function readReportBySlot(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
  slotKey: string,
): Promise<ReportRow | null> {
  const result = await reader.query<ReportRow>(
    `SELECT ${REPORT_COLUMNS} FROM run_progress_reports
      WHERE run_id = $1 AND slot_key = $2`,
    [runId, slotKey],
  );
  return result.rows[0] ?? null;
}

async function readReportByOrdinal(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  runId: string,
  ordinal: number,
): Promise<ReportRow | null> {
  const result = await reader.query<ReportRow>(
    `SELECT ${REPORT_COLUMNS} FROM run_progress_reports
      WHERE run_id = $1 AND ordinal = $2`,
    [runId, ordinal],
  );
  return result.rows[0] ?? null;
}

async function lockPointer(
  client: PoolClient,
  projectId: string,
  workOrderId: string,
): Promise<PointerRow | null> {
  const result = await client.query<PointerRow>(
    `SELECT p.project_id, p.work_order_id, p.run_id, p.report_id, p.ordinal, p.stage,
            p.summary, p.run_queue_seq::text AS run_queue_seq, p.updated_at,
            (SELECT MAX(r.queue_seq)::text FROM runs r
              WHERE r.project_id = p.project_id AND r.work_order_id = p.work_order_id) AS latest_seq
       FROM work_order_progress_pointers p
      WHERE p.project_id = $1 AND p.work_order_id = $2
      FOR UPDATE OF p`,
    [projectId, workOrderId],
  );
  return result.rows[0] ?? null;
}

/* ================================================================== */
/* 写路径                                                              */
/* ================================================================== */

/**
 * 收下一条周期进度。
 *
 * 三条单独验收都在返回值与库里看得见：
 *  - 倒序报告只进历史 → `pointer: "held-older"`，指针仍指向 ordinal 大的那条；
 *  - 旧 fence 与不匹配项目拒绝 → `RUN_LEASE_EXPIRED` / `NOT_FOUND`；
 *  - 重放同报告返回原收据 → `replayed: true`，`report.reportId` 不变。
 */
export async function recordProgress(
  deps: RecordProgressDeps,
  principal: Principal,
  runId: string,
  input: RecordProgressInput,
): Promise<RecordProgressOutcome> {
  if (principal.kind !== PROGRESS_REPORTER_KIND) {
    throw apiError.forbidden("只有 Runner 身份可以上报运行进度");
  }

  const id = assertUuid(runId, "runId");
  const workerId = nonBlank(input.workerId, "workerId", MAX_PRINCIPAL_ID_LENGTH);
  const sessionId = nonBlank(input.sessionId, "sessionId", MAX_PRINCIPAL_ID_LENGTH);
  const slotKey = assertSlotKey(input.slotKey);
  const ordinal = assertOrdinal(input.ordinal);
  const body = assertReport(input.report);
  const hash = reportHash(body);

  const now = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) throw apiError.internal("now 不是有效的时间点");
  const newId = deps.newId ?? (() => crypto.randomUUID());

  // 事务外先看一眼这条运行在不在，好把项目锁排到 run 锁前面。
  const peek = await readRunRow(deps.pool, id);
  if (peek === null) throw apiError.notFound("这条运行不存在或无权访问");

  return withTransaction(deps.pool, async (client) => {
    await lockProject(client, peek.project_id);
    const run = await lockRun(client, id);
    if (run === null) throw apiError.notFound("这条运行不存在或无权访问");

    // 已终结的 run 不再收报告：一条被取消的运行继续每五分钟写「进度」，
    // 在页面上看起来就像它还在跑。
    if (run.state === "finished" || run.state === "lost" || run.state === "canceled") {
      throw new ApiError("CONFLICT", `这条运行已结束（${run.state}），不再接收进度报告`, {
        runId: run.id,
        state: run.state,
        reason: "run-terminal" satisfies ProgressRejection,
      });
    }

    const leaseScope =
      run.state === "claimed" ? "start" : run.state === "stopping" ? "stop" : "progress";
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
        reason: "session-conflict" satisfies ProgressRejection,
      });
    }
    if (registeredSession !== sessionId) {
      throw new ApiError("CONFLICT", "这次上报的会话不是这条运行登记的会话", {
        runId: run.id,
        attempt: guard.attempt,
        registeredSessionId: registeredSession,
        reason: "session-conflict" satisfies ProgressRejection,
      });
    }

    // ── 槽键去重：同一个 slot 送两次 ──
    const existingSlot = await readReportBySlot(client, run.id, slotKey);
    if (existingSlot !== null) {
      if (existingSlot.content_hash !== hash) {
        throw new ApiError(
          "CONFLICT",
          `slotKey=${slotKey} 已经有一条内容不同的报告；同一个槽不能代表两份内容`,
          {
            runId: run.id,
            attempt: guard.attempt,
            slotKey,
            reason: "slot-conflict" satisfies ProgressRejection,
          },
        );
      }
      const pointer = await lockPointer(client, run.project_id, run.work_order_id);
      return {
        report: toReport(existingSlot),
        replayed: true,
        // 重放不是「更旧」：指针没动的原因是这次根本没有新内容可指。
        pointer: "held-replay" as PointerDecision,
        current: pointer === null ? null : toPointer(pointer),
      };
    }

    // ── 序号去重：同一个位置两条不同报告 ──
    const existingOrdinal = await readReportByOrdinal(client, run.id, ordinal);
    if (existingOrdinal !== null) {
      throw new ApiError(
        "CONFLICT",
        `ordinal=${ordinal} 在这个工单的时间线上已经有一条不同的报告；位置不能有两个答案`,
        {
          runId: run.id,
          attempt: guard.attempt,
          ordinal,
          existingReportId: existingOrdinal.id,
          reason: "ordinal-conflict" satisfies ProgressRejection,
        },
      );
    }

    const reportId = newId();
    const inserted = await client.query<ReportRow>(
      `INSERT INTO run_progress_reports
         (id, project_id, run_id, work_order_id, attempt, slot_key, ordinal, stage,
          summary, completed, next_step, blockers, citations, evidence_available,
          evidence_note, idle, heartbeat, rejected_claims, source, generated_at,
          content_hash, received_by, recorded_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
               $9, $10::jsonb, $11, $12::jsonb, $13::jsonb, $14,
               $15, $16, $17::jsonb, $18::jsonb, $19, $20::timestamptz,
               $21, $22, $23::timestamptz)
       RETURNING ${REPORT_COLUMNS}`,
      [
        reportId,
        run.project_id,
        run.id,
        run.work_order_id,
        guard.attempt,
        slotKey,
        ordinal,
        body.stage,
        body.summary,
        JSON.stringify(body.completed ?? []),
        body.nextStep ?? null,
        JSON.stringify(body.blockers ?? []),
        JSON.stringify(body.citations ?? []),
        body.evidenceAvailable === true,
        body.evidenceNote ?? null,
        body.idle === true,
        JSON.stringify(body.heartbeat ?? {}),
        JSON.stringify(body.rejectedClaims ?? []),
        body.source,
        body.generatedAt ?? null,
        hash,
        principal.id,
        now.toISOString(),
      ],
    );
    const row = inserted.rows[0];
    if (row === undefined) throw apiError.internal("刚写入的进度报告无法读回");

    // ── 指针：只有「更新的位置」才往前走 ──
    const pointer = await lockPointer(client, run.project_id, run.work_order_id);
    const decision = decidePointer(pointer, run, ordinal);

    if (decision === "advanced") {
      await client.query(
        `INSERT INTO work_order_progress_pointers
           (project_id, work_order_id, run_id, report_id, ordinal, stage, summary, run_queue_seq, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::bigint, $9::timestamptz)
         ON CONFLICT (project_id, work_order_id) DO UPDATE
           SET run_id = EXCLUDED.run_id,
               report_id = EXCLUDED.report_id,
               ordinal = EXCLUDED.ordinal,
               stage = EXCLUDED.stage,
               summary = EXCLUDED.summary,
               run_queue_seq = EXCLUDED.run_queue_seq,
               updated_at = EXCLUDED.updated_at`,
        [
          run.project_id,
          run.work_order_id,
          run.id,
          reportId,
          ordinal,
          body.stage,
          body.summary,
          run.queue_seq,
          now.toISOString(),
        ],
      );
    }

    await appendProjectEvent(client, {
      projectId: run.project_id,
      type: RUN_PROGRESS_EVENT,
      resourceId: run.id,
      version: guard.attempt,
      // 标量 only：报告正文是那条记录本身，时间线上只留「哪条 run 的第几个位置、
      // 什么阶段、指针动没动」。
      summary: {
        runId: run.id,
        workOrderId: run.work_order_id,
        reportId,
        slotKey,
        ordinal,
        stage: body.stage,
        source: body.source,
        pointer: decision,
        idle: body.idle === true,
        evidenceAvailable: body.evidenceAvailable === true,
      },
    });

    // 指针行是本事务刚写的，换一条连接读不到（还没提交）。
    const after = await readPointerIn(client, run.project_id, run.work_order_id);
    return {
      report: toReport(row),
      replayed: false,
      pointer: decision,
      current: after,
    };
  });
}

/**
 * 指针要不要动。
 *
 * 三条判断按顺序，每一条都是「比它年轻/比它旧」的算术，不是状态启发式：
 *  1. 还没有指针 → 前进；
 *  2. 这条 run 的队列位置比指针的旧 → 不动（旧 run 抢不回正文）；
 *  3. 同一条 run 里比 ordinal，大的赢，小的只进历史。
 *
 * 跨 run 时不比 ordinal：新 run 的 ordinal 从 1 重新开始，跟旧 run 的 7 比大小
 * 毫无意义——这正是 `run_queue_seq` 存在的理由。
 */
export function pointerDecision(
  previous: { readonly runQueueSeq: string; readonly ordinal: number } | null,
  incoming: { readonly runQueueSeq: string; readonly ordinal: number },
): PointerDecision {
  if (previous === null) return "advanced";
  const incomingSeq = BigInt(incoming.runQueueSeq);
  const previousSeq = BigInt(previous.runQueueSeq);
  if (incomingSeq < previousSeq) return "held-stale-run";
  if (incomingSeq > previousSeq) return "advanced";
  return incoming.ordinal > previous.ordinal ? "advanced" : "held-older";
}

function decidePointer(
  pointer: PointerRow | null,
  run: RunRow,
  ordinal: number,
): PointerDecision {
  return pointerDecision(
    pointer === null ? null : { runQueueSeq: pointer.run_queue_seq, ordinal: pointer.ordinal },
    { runQueueSeq: run.queue_seq, ordinal },
  );
}

/* ================================================================== */
/* 读路径                                                              */
/* ================================================================== */

async function readPointerIn(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  projectId: string,
  workOrderId: string,
): Promise<ProgressPointer | null> {
  const result = await reader.query<PointerRow>(
    `SELECT p.project_id, p.work_order_id, p.run_id, p.report_id, p.ordinal, p.stage,
            p.summary, p.run_queue_seq::text AS run_queue_seq, p.updated_at,
            (SELECT MAX(r.queue_seq)::text FROM runs r
              WHERE r.project_id = p.project_id AND r.work_order_id = p.work_order_id) AS latest_seq
       FROM work_order_progress_pointers p
      WHERE p.project_id = $1 AND p.work_order_id = $2`,
    [projectId, workOrderId],
  );
  const row = result.rows[0];
  return row === undefined ? null : toPointer(row);
}

/**
 * 「这个工单现在到哪了」。没有报告就是 null——不造一个空指针出来。
 *
 * 与 `readProgressHistory` 同一套授权：先按路径里的 `projectId` 校验调用方在
 * 该项目里的读权限，再要求工单确实属于这个项目。此前只凭一个 workOrderId
 * 就能读到任意项目的进度，而 workOrderId 是可枚举的 UUID。
 */
export async function readCurrentProgress(
  deps: RecordProgressDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
): Promise<ProgressPointer | null> {
  const id = assertUuid(workOrderId, "workOrderId");
  const scoped = assertUuid(projectId, "projectId");
  await requireProjectRole(deps, principal, scoped, "workOrder.read");
  const projectRows = await deps.pool.query<{ project_id: string }>(
    "SELECT project_id FROM work_orders WHERE id = $1 AND project_id = $2",
    [id, scoped],
  );
  const owner = projectRows.rows[0]?.project_id;
  if (owner === undefined) return null;
  return readPointerIn(deps.pool, owner, id);
}

/**
 * 读回一个工单的进度历史。
 *
 * 按 `recorded_at` 倒序（「最近收到的」），不是按 ordinal —— 读者想知道
 * 「刚才那条说了什么」，而 `ordinal` 只是它在时间线上的位置。两者都放进
 * 返回值里，让页面自己决定怎么排。
 */
export async function readProgressHistory(
  deps: RecordProgressDeps,
  principal: Principal,
  workOrderId: string,
  options: ReadProgressOptions = {},
): Promise<ProgressHistory> {
  const id = assertUuid(workOrderId, "workOrderId");
  const limit = assertLimit(options.limit);

  const projectRows = await deps.pool.query<{ project_id: string }>(
    "SELECT project_id FROM work_orders WHERE id = $1",
    [id],
  );
  const projectId = projectRows.rows[0]?.project_id;
  if (projectId === undefined) throw apiError.notFound("工单不存在或无权访问");

  await requireProjectRole(deps, principal, projectId, "workOrder.read");

  const runFilter = options.runId === undefined ? null : assertUuid(options.runId, "runId");
  const values: unknown[] = [projectId, id];
  let where = "project_id = $1 AND work_order_id = $2";
  if (runFilter !== null) {
    values.push(runFilter);
    where += ` AND run_id = $${values.length}`;
  }
  values.push(limit);

  const result = await deps.pool.query<ReportRow>(
    `SELECT ${REPORT_COLUMNS} FROM run_progress_reports
      WHERE ${where}
      ORDER BY recorded_at DESC, ordinal DESC
      LIMIT $${values.length}`,
    values,
  );

  return {
    workOrderId: id,
    reports: result.rows.map(toReport),
    current: await readPointerIn(deps.pool, projectId, id),
  };
}

function assertLimit(raw: unknown): number {
  if (raw === undefined || raw === null) return DEFAULT_REPORT_PAGE_SIZE;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw)) {
    throw apiError.validation("limit 必须是整数", { field: "limit" });
  }
  if (raw < 1 || raw > MAX_REPORT_PAGE_SIZE) {
    throw apiError.validation(`limit 必须在 1 到 ${MAX_REPORT_PAGE_SIZE} 之间`, {
      field: "limit",
      min: 1,
      max: MAX_REPORT_PAGE_SIZE,
    });
  }
  return raw;
}

/**
 * 给别的模块用的判定：这个工单有没有收到过任何进度。
 *
 * 不吃 principal：内部模块已经在别处证明过自己有权限，再校验一次只会
 * 让它们被迫传一个假的 principal 进来。
 */
export async function hasProgress(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  workOrderId: string,
): Promise<boolean> {
  const result = await reader.query<{ present: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM run_progress_reports WHERE work_order_id = $1) AS present",
    [workOrderId],
  );
  return result.rows[0]?.present === true;
}

/** 最后一次「有实质进展」的报告。结单时 RP-R05 要拿它做对照。 */
export async function lastSubstantiveReport(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  workOrderId: string,
): Promise<StoredProgressReport | null> {
  const result = await reader.query<ReportRow>(
    `SELECT ${REPORT_COLUMNS} FROM run_progress_reports
      WHERE work_order_id = $1 AND idle = false
      ORDER BY recorded_at DESC, ordinal DESC
      LIMIT 1`,
    [workOrderId],
  );
  const row = result.rows[0];
  return row === undefined ? null : toReport(row);
}
