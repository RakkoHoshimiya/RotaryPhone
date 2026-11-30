import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";

import { apiError, ApiError } from "../http/errors.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { canonicalJson, hashRequest, withReceipt } from "../db/command-receipt.ts";
import { withTransaction } from "../db/pool.ts";
import { requireProjectRole } from "../auth/project-guard.ts";
import type { ProjectGuardDeps } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";

/**
 * RP-V08 · 集成申请的受理、领取、回执与对账。
 *
 * ## 这个模块负责什么
 *
 * RP-V05 已经会「按旧值条件更新一个 ref」，但它是一段跑在 runner 上的代码：
 * 它拿不到库连接，也不该拿。于是中间需要一层服务：**人在这里提出申请，
 * 受信服务在这里领取，执行结果在这里落成一条可审计的事实**。本模块就是那一层。
 *
 * ## 五条规矩，每一条都对应一种「天真写法会丢掉的证据」
 *
 * 1. **意图先于动作。** 申请一旦受理，076 里就有一行说清了「打算把 ref 从 A
 *    挪到 B，依据是第 V 版批准」。执行进程死在条件更新与记账之间时，这行是
 *    唯一还活着的证据。先做再记，崩溃留下的就是一个被挪走的 ref 和一片沉默。
 *
 * 2. **一个 ref 同时只有一个未决意图。** 076 的部分唯一索引让这件事成为结构
 *    事实，而不是两个调用点都要记得遵守的约定。第二个申请拿到 409，而不是排
 *    在第一个后面——排队意味着它拿着一个可能已经过时的目标值在等。
 *
 * 3. **新值永远不靠推断。** 申请时写下来，执行后读回来比对。条件更新说「成功」
 *    而 ref 其实没动，结论是 `unknown` 不是成功：我们记下看到的，`observed_sha`
 *    就是那一列。**回执不是结论。**
 *
 * 4. **批准是被钉住的，不是事后查出来的。** `approval_id` 与 `approval_version`
 *    在受理时拷进来。事后撤销是**另一个决定**，它不会改写「这次集成在跑的时候
 *    是被批准过的」这个事实。
 *
 * 5. **候选就是工作的身份。** `evidence` 写下这次批准依赖的交付审核、验证记录
 *    与制品摘要，于是「这个 sha 靠哪份测试结果」看这一行就能回答。别的 sha 的
 *    测试结果根本不会出现在这里。
 *
 * ## 谁也不能解锁自己
 *
 * 领取过期后，ref 进入**冻结**：新的领取者拿不到，只有人（指定操作者）带着受信
 * Git 的审计证据与退出证明去 `resolveIntegration` 才能解冻。理由很直接——执行者
 * 说「我什么都没做」这句话本身就不可信，而控制面没有 Git，读不到真相。**无法
 * 核实就保持待裁决**，这不是保守，这是唯一诚实的选择。
 */

/* ------------------------------------------------------------------ */
/* 词表                                                               */
/* ------------------------------------------------------------------ */

/** 谁能提出申请：项目集成申请权，且必须是这个仓库指定的那位操作者。 */
export const INTEGRATION_PERMISSION = "integration.request" as const;

/** 谁能读：功能只读即可。申请人自己要能刷新页面看结果。 */
export const INTEGRATION_READ_PERMISSION = "feature.read" as const;

/** 谁能领取与回执：受托服务，且必须是这个仓库委托的那一个。 */
export const INTEGRATION_EXECUTE_PERMISSION = "integration.execute" as const;

/** 意图形状的版本。字段含义变了就 +1，老行按老含义读。 */
export const INTEGRATION_SCHEMA = 1;

/** 未决的三种状态：还占着这个 ref 的写入口。 */
export const INTENT_OPEN_STATES = ["pending", "unknown", "conflict"] as const;
export type IntentOpenState = (typeof INTENT_OPEN_STATES)[number];

/** 全部五种状态，顺序照 076 的 CHECK。 */
export const INTEGRATION_STATES = ["pending", "applied", "unknown", "conflict", "aborted"] as const;
export type IntegrationState = (typeof INTEGRATION_STATES)[number];

/** 只有 `applied` 能当作「这个候选已交付」。`unknown` 不是，`conflict` 更不是。 */
export const CONFIRMED_STATE = "applied" as const;

/** 没有被任何执行者领取时的占位 owner。服务 id 永远不该长这样。 */
export const UNCLAIMED_OWNER = "unclaimed" as const;

/** 未领取时的 fence。076 要求它形如数字串。 */
export const UNCLAIMED_FENCE = "0" as const;

export const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const FENCE_PATTERN = /^[0-9]{1,32}$/;
export const MAX_REF_LENGTH = 200;
export const MAX_DETAIL_LENGTH = 1_000;
export const MAX_REASON_LENGTH = 1_000;
export const MAX_EVIDENCE_ITEMS = 32;
export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;

/** 领取的有效期。默认一刻钟：足够一次条件更新，短到崩溃后不会长期占着 ref。 */
export const DEFAULT_CLAIM_TTL_MS = 15 * 60_000;
export const MIN_CLAIM_TTL_MS = 30_000;
export const MAX_CLAIM_TTL_MS = 24 * 60 * 60_000;

/**
 * 拒绝理由。
 *
 * 用字符串而不是塞进 message 里，是因为这些理由要被页面、日志和对账脚本
 * 分别消费；把 `candidate-not-approved` 写进一句中文里，第二天就有人开始
 * 匹配那句中文。
 */
export const INTEGRATION_REFUSALS = [
  "invalid-input",
  "feature-not-found",
  "repository-not-found",
  "ref-not-allowed",
  "candidate-missing",
  "candidate-not-approved",
  "approval-missing",
  "approval-revoked",
  "approval-target-mismatch",
  "validation-missing",
  "validation-not-passing",
  "validation-other-candidate",
  "ref-slot-taken",
  "intent-not-found",
  "intent-already-settled",
  "claim-expired",
  "claim-held-elsewhere",
  "not-the-owner",
  "stale-fence",
  "intent-sha-mismatch",
  "evidence-insufficient",
  "attempt-mismatch",
  "state-not-open",
  "target-unchanged",
] as const;
export type IntegrationRefusal = (typeof INTEGRATION_REFUSALS)[number];

/** 一处拒绝：理由码 + 一句人话。页面按码分支，日志按句读。 */
export interface IntegrationRefusalDetail {
  readonly refusal: IntegrationRefusal;
  readonly detail: string;
}

/* ------------------------------------------------------------------ */
/* 类型                                                               */
/* ------------------------------------------------------------------ */

export interface EvidenceRef {
  readonly kind: string;
  readonly id: string;
  readonly sha256?: string | null;
}

/** 一条已经落库的意图。字段与 076 一一对应，不改名不补默认值。 */
export interface IntegrationIntent {
  readonly intentId: string;
  readonly projectId: string;
  readonly repositoryId: string;
  readonly ref: string;
  /** 申请时目标 ref 的值。NULL 表示**从未读过**，不是空串。 */
  readonly oldSha: string | null;
  readonly newSha: string;
  readonly approvalId: string;
  readonly approvalVersion: number;
  readonly workOrderId: string | null;
  readonly evidence: readonly EvidenceRef[];
  readonly owner: string;
  readonly fence: string;
  readonly deadline: string;
  readonly state: IntegrationState;
  readonly attempt: number;
  readonly observedSha: string | null;
  readonly detail: string | null;
  readonly confirmation: Record<string, unknown>;
  readonly reconciledAt: string | null;
  readonly reconciledBy: string | null;
  readonly requestedAt: string;
  readonly settledAt: string | null;
}

/** 申请输入。`candidateSha` 省略时取本功能最近一次通过的交付审核。 */
export interface RequestIntegrationInput {
  readonly repositoryId: string;
  readonly ref: string;
  readonly expectedTargetSha: string;
  readonly candidateSha?: string | null;
  readonly approvalId?: string | null;
  readonly workOrderId?: string | null;
  /** 申请人附的证据引用（可省略）。批准与验证引用由本层自己补上。 */
  readonly evidence?: readonly EvidenceRef[];
  readonly claimTtlMs?: number | null;
  readonly commandKey: string;
}

/** 申请结果。`location` 是给人（与 202 的 `Location` 头）的查询地址。 */
export interface IntegrationRequestResult {
  readonly intent: IntegrationIntent;
  readonly location: string;
  readonly replayed: boolean;
}

/** 领取输入。给 `intentId` 就是明确领这一条，否则按仓库与 ref 领最早的那条。 */
export interface ClaimIntegrationInput {
  readonly repositoryId: string;
  readonly ref: string;
  readonly intentId?: string | null;
  readonly claimTtlMs?: number | null;
}

/**
 * 领取结果。
 *
 * `claim === null` 不是一个错误：队列空、ref 被别人占着、意图已经过期，
 * 对一个每秒轮询的服务来说都是正常的一回合。用 4xx 回答它会让每一次空轮询
 * 在服务日志里看起来像一次故障。
 */
export interface ClaimIntegrationResult {
  readonly claim: IntegrationIntent | null;
  readonly reason: IntegrationRefusal | null;
  readonly detail: string | null;
  /** 这一回合之后 ref 是否被冻结：页面据此从「进行中」切到「待裁决」。 */
  readonly frozen: boolean;
}

/** 执行者自己的说法。**它不是结论**，只是读回 ref 时用来打破平局。 */
export interface ExecutorReport {
  readonly completed: boolean;
  readonly status: "ok" | "rejected" | "transport-failed" | "timeout" | "unknown";
  readonly detail?: string | null;
  readonly exitCode?: number | null;
}

export interface ReceiptInput {
  readonly fence: string;
  /** 执行者读回的 ref 值。**必须给**：没有它这条回执什么也证明不了。 */
  readonly observedSha: string | null;
  readonly report: ExecutorReport;
  readonly detail?: string | null;
}

/** 对账决议。`confirm` = 承认这次集成确实落上了；`abort` = 终止并要求复测。 */
export const RESOLVE_DECISIONS = ["confirm", "abort"] as const;
export type ResolveDecision = (typeof RESOLVE_DECISIONS)[number];

export interface ResolveInput {
  /** 操作者看到的 `attempt`。它是对账的并发令牌。 */
  readonly expectedAttempt: number;
  readonly decision: ResolveDecision;
  /** 受信 Git 审计证据：读回来的 ref 值。`confirm` 时必须等于 `newSha`。 */
  readonly observedSha: string | null;
  readonly evidence?: readonly EvidenceRef[];
  readonly reason: string;
  readonly commandKey: string;
}

export interface ResolveResult {
  readonly intent: IntegrationIntent;
  /** 被终止的尝试需要在新基线上重新组合并复测；页面据此给出下一步。 */
  readonly retestRequired: boolean;
  readonly replayed: boolean;
}

export interface IntegrationView {
  readonly schema: number;
  readonly intent: IntegrationIntent;
  readonly featureId: string;
  readonly repositoryName: string;
  readonly confirmed: boolean;
  readonly open: boolean;
  readonly expired: boolean;
}

export interface ListIntegrationsInput {
  readonly state?: string | null;
  readonly limit?: number | null;
}

export interface IntegrationDeps extends ProjectGuardDeps {
  readonly pool: Pool;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

/* ------------------------------------------------------------------ */
/* 小工具                                                             */
/* ------------------------------------------------------------------ */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function asUuid(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !UUID_PATTERN.test(raw.trim())) {
    throw apiError.validation(`${field} 必须是 UUID`, { field });
  }
  return raw.trim().toLowerCase();
}

function asText(raw: unknown, field: string, max: number): string {
  if (typeof raw !== "string") throw apiError.validation(`${field} 必须是字符串`, { field });
  const text = raw.trim();
  if (text === "") throw apiError.validation(`${field} 不能为空`, { field });
  if (text.length > max) {
    throw apiError.validation(`${field} 不得超过 ${max} 个字符`, { field, max });
  }
  return text;
}

function optionalText(raw: unknown, field: string, max: number): string | null {
  if (raw === undefined || raw === null) return null;
  return asText(raw, field, max);
}

function asSha(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !SHA_PATTERN.test(raw.trim())) {
    throw apiError.validation(`${field} 必须是 40 位或 64 位小写十六进制提交号`, { field });
  }
  return raw.trim();
}

function nullableSha(raw: unknown, field: string): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  return asSha(raw, field);
}

/**
 * ref 的形状检查站在 076 的 CHECK 前面，只为给出「哪个字段错、错在哪」。
 *
 * 库里的 CHECK 是最后一道闸，但它只会说「违反约束」，没人能从那条报错里
 * 知道是哪个字出问题。
 */
function assertRefShape(raw: unknown): string {
  const ref = asText(raw, "ref", MAX_REF_LENGTH);
  if (ref.startsWith("-")) {
    throw apiError.validation("ref 不能以连字符开头，否则会被 Git 当成选项", { field: "ref" });
  }
  if (ref === "HEAD") {
    throw apiError.validation("不能用 HEAD 作为受信 ref；请指定具体分支或标签", { field: "ref" });
  }
  if (ref.includes("..") || ref.includes("@{")) {
    throw apiError.validation("ref 不能包含范围或回溯语法", { field: "ref" });
  }
  if (/[\s~^:*?\[\]\\]/.test(ref)) {
    throw apiError.validation("ref 不能包含空白、通配符或特殊字符（~ ^ : * ? [ ] \\）", {
      field: "ref",
    });
  }
  return ref;
}

function ttlOf(raw: number | null | undefined): number {
  if (raw === undefined || raw === null) return DEFAULT_CLAIM_TTL_MS;
  if (!Number.isFinite(raw) || raw < MIN_CLAIM_TTL_MS || raw > MAX_CLAIM_TTL_MS) {
    throw apiError.validation(
      `领取有效期必须在 ${MIN_CLAIM_TTL_MS} 与 ${MAX_CLAIM_TTL_MS} 毫秒之间`,
      { field: "claimTtlMs" },
    );
  }
  return Math.trunc(raw);
}

function pageLimitOf(raw: number | null | undefined): number {
  if (raw === undefined || raw === null) return DEFAULT_PAGE_SIZE;
  if (!Number.isFinite(raw) || raw < 1) {
    throw apiError.validation("limit 必须是正整数", { field: "limit" });
  }
  return Math.min(Math.trunc(raw), MAX_PAGE_SIZE);
}

/**
 * 一处「可以受理但不该受理」的拒绝。
 *
 * 用 VALIDATION_FAILED 而不是 FORBIDDEN：批准不覆盖这个候选，是**输入不成立**，
 * 不是这个人没权限。混用会让页面把「换个候选再试」显示成「你去求管理员」。
 */
function invalid(refusal: IntegrationRefusal, detail: string, field?: string): ApiError {
  return new ApiError("VALIDATION_FAILED", detail, { refusal, field });
}

/** 证据清单：形状规整、去重、限量。顺序改了但内容没改，不该算另一次申请。 */
export function normaliseEvidence(raw: unknown): EvidenceRef[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw apiError.validation("evidence 必须是数组", { field: "evidence" });
  if (raw.length > MAX_EVIDENCE_ITEMS) {
    throw apiError.validation(`evidence 最多 ${MAX_EVIDENCE_ITEMS} 项`, { field: "evidence" });
  }
  const out: EvidenceRef[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "object" || item === null) {
      throw apiError.validation("evidence 每一项必须是 {kind,id,sha256?}", { field: "evidence" });
    }
    const record = item as Record<string, unknown>;
    const kind = asText(record["kind"], "evidence.kind", 40);
    const id = asText(record["id"], "evidence.id", 200);
    const sha = nullableSha(record["sha256"], "evidence.sha256");
    const key = `${kind}\u0000${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(sha === null ? { kind, id } : { kind, id, sha256: sha });
  }
  // 顺序不是语义：同一批证据两次提交得到同一份指纹，否则「重试」会造出第二条意图。
  out.sort((a, b) => (a.kind + "\u0000" + a.id < b.kind + "\u0000" + b.id ? -1 : 1));
  return out;
}

/** 申请内容指纹。**不含时间**：同一件事重提，指纹必须一样。 */
export function requestFingerprint(input: {
  featureId: string;
  repositoryId: string;
  ref: string;
  expectedTargetSha: string;
  /** 可空：调用方常常不点名候选，让系统挑最新的那次通过审核。 */
  candidateSha: string | null;
  /** 可空：同上，批准也是复核阶段才定下来的。 */
  approvalId: string | null;
  workOrderId: string | null;
  evidence: readonly EvidenceRef[];
}): string {
  return hashRequest({
    schema: `integration-request/${INTEGRATION_SCHEMA}`,
    featureId: input.featureId,
    repositoryId: input.repositoryId,
    ref: input.ref,
    expectedTargetSha: input.expectedTargetSha,
    candidateSha: input.candidateSha,
    approvalId: input.approvalId,
    workOrderId: input.workOrderId,
    evidence: input.evidence.map((ref) => [ref.kind, ref.id, ref.sha256 ?? ""]),
  });
}

/* ------------------------------------------------------------------ */
/* 回执判定（纯函数）                                                  */
/* ------------------------------------------------------------------ */

export interface ReceiptDecision {
  readonly state: IntegrationState;
  readonly detail: string;
  readonly observedSha: string | null;
}

/**
 * 一条回执该落成什么状态。
 *
 * 顺序是本函数的全部内容，写错了就会把「没动」当成「动过了」：
 *
 * 1. **迟到的回执只留诊断。** 有效期已经过去，说明这段时间里可能还有人动过
 *    这个 ref；把失去资格的执行者的说法直接当结论，等于相信一个过期的证人。
 *    落 `unknown`，交给人。
 * 2. **读回优先。** `observed === newSha` 就是落上了，不管回执说成功还是失败
 *    ——回执丢了不代表 ref 没动。反过来 `observed` 既不是旧值也不是新值，就是
 *    别人推进了它，落 `conflict`。
 * 3. **没变才轮到回执说话。** 旧值没变且回执说被拒（`rejected`），说明条件
 *    更新确实没执行，落 `aborted`；旧值没变而回执说 ok，那是 Git 在撒谎，
 *    落 `unknown`——一个自相矛盾的证据不能选出哪一半是真的。
 */
export function decideReceipt(input: {
  oldSha: string | null;
  newSha: string;
  observedSha: string | null;
  report: ExecutorReport;
  late: boolean;
}): ReceiptDecision {
  if (input.late) {
    return {
      state: "unknown",
      observedSha: input.observedSha,
      detail: "回执到达时领取已过期；这次执行的结论不能由它自己给出，需要按受信 Git 证据对账。",
    };
  }
  if (input.observedSha === input.newSha) {
    return {
      state: "applied",
      observedSha: input.observedSha,
      detail: "读回 ref 已指向候选提交；回执说成功还是失败都不改变这个事实。",
    };
  }
  if (input.observedSha === null) {
    return {
      state: "unknown",
      observedSha: null,
      detail: "执行者没有读回 ref；没有观察就没有结论。",
    };
  }
  if (input.oldSha !== null && input.observedSha === input.oldSha) {
    if (input.report.completed && input.report.status === "rejected") {
      return {
        state: "aborted",
        observedSha: input.observedSha,
        detail: "条件更新被拒，ref 未移动；这次集成没有发生。",
      };
    }
    return {
      state: "unknown",
      observedSha: input.observedSha,
      detail: "ref 未移动，但回执没有说明是被拒还是没跑完；这自相矛盾，需要人工核对。",
    };
  }
  return {
    state: "conflict",
    observedSha: input.observedSha,
    detail:
      "ref 既不是旧值也不是候选：这期间有别人推进了它。要由人裁决，不能自动重试——重试会把别人刚放上去的东西顶掉。",
  };
}

/* ------------------------------------------------------------------ */
/* 行映射                                                             */
/* ------------------------------------------------------------------ */

interface IntentRow {
  id: string;
  project_id: string;
  repository_id: string;
  ref: string;
  old_sha: string | null;
  new_sha: string;
  approval_id: string;
  approval_version: number;
  work_order_id: string | null;
  evidence: unknown;
  owner: string;
  fence: string;
  deadline: Date;
  state: string;
  attempt: number;
  observed_sha: string | null;
  detail: string | null;
  confirmation: unknown;
  reconciled_at: Date | null;
  reconciled_by: string | null;
  requested_at: Date;
  settled_at: Date | null;
}

/** `i.` 前缀的列清单——凡是要 JOIN 别的表的查询都得带前缀，否则 `state` 会撞名。 */
const INTENT_COLUMNS = `id, project_id, repository_id, ref, old_sha, new_sha,
  approval_id, approval_version, work_order_id, evidence, owner, fence, deadline,
  state, attempt, observed_sha, detail, confirmation, reconciled_at, reconciled_by,
  requested_at, settled_at`;

const INTENT_COLUMNS_QUALIFIED = INTENT_COLUMNS.split(/,\s*/)
  .map((column) => `i.${column}`)
  .join(", ");

function toIntent(row: IntentRow): IntegrationIntent {
  return {
    intentId: row.id,
    projectId: row.project_id,
    repositoryId: row.repository_id,
    ref: row.ref,
    oldSha: row.old_sha,
    newSha: row.new_sha,
    approvalId: row.approval_id,
    approvalVersion: row.approval_version,
    workOrderId: row.work_order_id,
    evidence: Array.isArray(row.evidence) ? (row.evidence as EvidenceRef[]) : [],
    owner: row.owner,
    fence: row.fence,
    deadline: row.deadline.toISOString(),
    state: row.state as IntegrationState,
    attempt: row.attempt,
    observedSha: row.observed_sha,
    detail: row.detail,
    confirmation:
      typeof row.confirmation === "object" && row.confirmation !== null
        ? (row.confirmation as Record<string, unknown>)
        : {},
    reconciledAt: row.reconciled_at === null ? null : row.reconciled_at.toISOString(),
    reconciledBy: row.reconciled_by,
    requestedAt: row.requested_at.toISOString(),
    settledAt: row.settled_at === null ? null : row.settled_at.toISOString(),
  };
}

type Reader = Pick<Pool, "query"> | Pick<PoolClient, "query">;

async function readIntentRow(reader: Reader, intentId: string): Promise<IntentRow | null> {
  const result = await reader.query<IntentRow>(
    `SELECT ${INTENT_COLUMNS} FROM integration_intents WHERE id = $1::uuid`,
    [intentId],
  );
  return result.rows[0] ?? null;
}

async function lockIntent(client: PoolClient, intentId: string): Promise<IntentRow> {
  const result = await client.query<IntentRow>(
    `SELECT ${INTENT_COLUMNS} FROM integration_intents WHERE id = $1::uuid FOR UPDATE`,
    [intentId],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new ApiError("NOT_FOUND", "集成意图不存在或无权访问", { refusal: "intent-not-found" });
  }
  return row;
}

async function repositoryNameOf(reader: Reader, projectId: string, repositoryId: string): Promise<string> {
  const result = await reader.query<{ name: string; allowed_refs: string[] }>(
    "SELECT name, allowed_refs FROM repositories WHERE project_id = $1 AND id = $2::uuid",
    [projectId, repositoryId],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new ApiError("NOT_FOUND", "仓库不存在或无权访问", { refusal: "repository-not-found" });
  }
  return row.name;
}

async function featureProject(world: Reader, featureId: string): Promise<string> {
  const result = await world.query<{ project_id: string }>(
    "SELECT project_id FROM features WHERE id = $1::uuid",
    [featureId],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new ApiError("NOT_FOUND", "功能不存在或无权访问", { refusal: "feature-not-found" });
  }
  return row.project_id;
}

/* ------------------------------------------------------------------ */
/* 批准与验证的复核                                                    */
/* ------------------------------------------------------------------ */

interface ApprovalRow {
  id: string;
  decision: string;
  candidate_sha: string | null;
  work_order_id: string;
  order_version: number;
  decided_at: Date;
  reason: string | null;
}

/**
 * 这个功能最近一次通过的交付审核。
 *
 * 只认 `decision='pass'`：退回或阻断的审核不是「批准过」，拿它当依据去搬 ref
 * 是这类系统里最典型的一次越权。
 */
async function latestApprovalFor(
  reader: Reader,
  projectId: string,
  featureId: string,
  candidateSha: string | null,
): Promise<ApprovalRow | null> {
  const params: unknown[] = [projectId, featureId];
  let filter = "";
  if (candidateSha !== null) {
    params.push(candidateSha);
    filter = ` AND d.candidate_sha = $${params.length}`;
  }
  const result = await reader.query<ApprovalRow>(
    `SELECT d.id, d.decision, d.candidate_sha, d.work_order_id, d.order_version, d.decided_at, d.reason
       FROM delivery_reviews d
       JOIN work_orders w ON w.project_id = d.project_id AND w.id = d.work_order_id
      WHERE d.project_id = $1 AND w.feature_id = $2::uuid AND d.decision = 'pass'
            AND d.candidate_sha IS NOT NULL${filter}
      ORDER BY d.decided_at DESC, d.order_version DESC, d.id DESC
      LIMIT 1`,
    params,
  );
  return result.rows[0] ?? null;
}

/** 批准可能被撤销：撤销记录是另一条审核行（return/block），所以「最新一条」说了算。 */
async function approvalStillStands(
  reader: Reader,
  workOrderId: string,
  approvalId: string,
): Promise<boolean> {
  const result = await reader.query<{ id: string }>(
    `SELECT id FROM delivery_reviews
      WHERE project_id = (SELECT project_id FROM delivery_reviews WHERE id = $2::uuid)
        AND work_order_id = $1::uuid
      ORDER BY decided_at DESC, order_version DESC, id DESC
      LIMIT 1`,
    [workOrderId, approvalId],
  );
  return result.rows[0]?.id === approvalId;
}

interface ValidationRow {
  id: string;
  candidate_sha: string;
  status: string;
  test_run_id: string;
  profile_rev: number;
  recorded_at: Date;
}

async function latestValidation(
  reader: Reader,
  projectId: string,
  candidateSha: string,
): Promise<ValidationRow | null> {
  const result = await reader.query<ValidationRow>(
    `SELECT id, candidate_sha, status, test_run_id, profile_rev, recorded_at
       FROM run_validation_runs
      WHERE project_id = $1 AND candidate_sha = $2
      ORDER BY recorded_at DESC, id DESC
      LIMIT 1`,
    [projectId, candidateSha],
  );
  return result.rows[0] ?? null;
}

/* ------------------------------------------------------------------ */
/* 申请                                                               */
/* ------------------------------------------------------------------ */

/**
 * 受理一次集成申请。
 *
 * 事务里的顺序不是随便排的：**先锁项目，再复核批准与验证，最后写意图**。若把
 * 复核放在事务外，复核与写入之间可以插进一次撤销，于是「被批准过的」只在提交
 * 前那一瞬成立。锁项目把同一项目的并发申请串起来，是这套代码里既有的顺序
 * （`packages/publish.ts`、`reporting/finalize.ts` 都一样）。
 */
export async function requestIntegration(
  deps: IntegrationDeps,
  principal: Principal,
  featureId: string,
  input: RequestIntegrationInput,
): Promise<IntegrationRequestResult> {
  const where = asUuid(featureId, "featureId");
  const repositoryId = asUuid(input.repositoryId, "repositoryId");
  const ref = assertRefShape(input.ref);
  const expectedTargetSha = asSha(input.expectedTargetSha, "expectedTargetSha");
  const candidateInput = nullableSha(input.candidateSha, "candidateSha");
  const approvalInput =
    input.approvalId === undefined || input.approvalId === null
      ? null
      : asUuid(input.approvalId, "approvalId");
  const workOrderInput =
    input.workOrderId === undefined || input.workOrderId === null
      ? null
      : asUuid(input.workOrderId, "workOrderId");
  const ttl = ttlOf(input.claimTtlMs);
  if (typeof input.commandKey !== "string" || input.commandKey.trim() === "") {
    throw apiError.validation("commandKey 必填：没有它，双击会造出两条意图", {
      field: "commandKey",
    });
  }
  const commandKey = input.commandKey.trim();

  const projectId = await featureProject(deps.pool, where);
  const repositoryName = await repositoryNameOf(deps.pool, projectId, repositoryId);
  await requireProjectRole(deps, principal, projectId, INTEGRATION_PERMISSION, {
    repository: repositoryName,
  });

  const now = deps.now?.() ?? new Date();

  // 幂等指纹只由**请求输入**决定。若拿复核出来的批准号去算，第一次调用与重放
  // 之间只要多了一次审核，同一份请求就会被判成另一件事，重放就变成了再申请一次。
  const fingerprint = requestFingerprint({
    featureId: where,
    repositoryId,
    ref,
    expectedTargetSha,
    candidateSha: candidateInput,
    approvalId: approvalInput,
    workOrderId: workOrderInput,
    evidence: normaliseEvidence(input.evidence ?? []),
  });

  return withTransaction(deps.pool, async (client) => {
    await client.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [projectId]);

    const allowed = await client.query<{ allowed_refs: string[] }>(
      "SELECT allowed_refs FROM repositories WHERE project_id = $1 AND id = $2::uuid",
      [projectId, repositoryId],
    );
    const allowedRefs = allowed.rows[0]?.allowed_refs ?? [];
    if (!allowedRefs.includes(ref)) {
      throw new ApiError("VALIDATION_FAILED", `ref ${ref} 不在这个仓库的受信列表里`, {
        refusal: "ref-not-allowed",
        field: "ref",
        allowedRefs,
      });
    }

    // 候选：显式给的，或本功能最近一次通过的交付审核里的那个。
    const approval = await latestApprovalFor(client, projectId, where, candidateInput);
    if (approval === null) {
      throw invalid(
        candidateInput === null ? "candidate-missing" : "candidate-not-approved",
        candidateInput === null
          ? "这个功能还没有通过的交付审核，没有可集成的候选；先完成一次交付审核。"
          : `候选 ${candidateInput} 没有被这个功能通过审核，不能集成。`,
        "candidateSha",
      );
    }
    const candidateSha = approval.candidate_sha ?? "";
    if (candidateSha === "") {
      throw invalid("candidate-missing", "通过的审核没有记录候选提交，无法集成。", "candidateSha");
    }
    if (approvalInput !== null && approvalInput !== approval.id) {
      // 指定了一份不是最新通过的那条批准：只可能是陈旧的页面在提交。
      throw invalid(
        "approval-revoked",
        "指定的批准不是这个功能最新通过的那一条；它可能已被撤销或已被新的审核取代。",
        "approvalId",
      );
    }
    if (!(await approvalStillStands(client, approval.work_order_id, approval.id))) {
      throw invalid(
        "approval-revoked",
        "这次批准已被后续审核取代或撤销；请基于最新的审核重新申请。",
        "approvalId",
      );
    }
    const workOrderId = workOrderInput ?? approval.work_order_id;
    if (workOrderId !== approval.work_order_id) {
      throw invalid(
        "approval-target-mismatch",
        "指定的工单不是这次批准覆盖的那张；集成只能依据批准所针对的工作。",
        "workOrderId",
      );
    }

    const validation = await latestValidation(client, projectId, candidateSha);
    if (validation === null) {
      throw invalid(
        "validation-missing",
        "这个候选没有独立测试记录；没有验证过的提交不允许进入集成。",
        "candidateSha",
      );
    }
    if (validation.candidate_sha !== candidateSha) {
      // 到不了这里（查询按 candidate_sha 过滤过），留着是为了让规则显式：
      // 测试结果不随 SHA 迁移。
      throw invalid("validation-other-candidate", "验证记录测的是另一个提交。", "candidateSha");
    }
    if (validation.status !== "passed") {
      throw invalid(
        "validation-not-passing",
        `这个候选的验证结论是 ${validation.status}，只有通过才能集成。`,
        "candidateSha",
      );
    }

    const evidence = normaliseEvidence([
      { kind: "delivery-review", id: approval.id },
      { kind: "validation", id: validation.id },
      ...normaliseEvidence(input.evidence ?? []),
    ]);

    // 收据在业务写入的同一事务里落：要么「有一次成功」和「那一行意图」同时
    // 成立，要么都不成立。回头第二次同样的请求读到收据，回的是原来那条意图。
    return withReceipt(
      client,
      {
        projectId,
        principalId: principal.id,
        operation: "feature.integrationRequest",
        resourceId: where,
      },
      commandKey,
      fingerprint,
      async () => {
        const existing = await client.query<IntentRow>(
          `SELECT ${INTENT_COLUMNS} FROM integration_intents
            WHERE repository_id = $1::uuid AND ref = $2 AND state IN ('pending','unknown','conflict')
            ORDER BY requested_at ASC LIMIT 1`,
          [repositoryId, ref],
        );
        const open = existing.rows[0];
        if (open !== undefined) {
          // 一个 ref 只有一个未决意图。排队会让「我排在第几个」变成一条谁都不
          // 维护的顺序，而 ref 上的下一次写入本来就必须等人裁决。
          throw new ApiError("CONFLICT", "这个 ref 上已经有一条未决的集成意图，先处理它再申请新的", {
            refusal: "ref-slot-taken",
            intentId: open.id,
            state: open.state,
            ref,
          });
        }
        if (expectedTargetSha === candidateSha) {
          throw invalid(
            "target-unchanged",
            "目标已经指向这个候选，不需要再集成一次。",
            "expectedTargetSha",
          );
        }

        const intentId = deps.newId?.() ?? randomUUID();
        const deadline = new Date(now.getTime() + ttl);
        const inserted = await client.query<IntentRow>(
          `INSERT INTO integration_intents
             (id, project_id, repository_id, ref, old_sha, new_sha, approval_id,
              approval_version, work_order_id, evidence, owner, fence, deadline,
              state, attempt, requested_at)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7::uuid, $8, $9::uuid,
                   $10::jsonb, $11, $12, $13, 'pending', 0, $14)
           RETURNING ${INTENT_COLUMNS}`,
          [
            intentId,
            projectId,
            repositoryId,
            ref,
            expectedTargetSha,
            candidateSha,
            approval.id,
            approval.order_version,
            workOrderId,
            JSON.stringify(evidence),
            UNCLAIMED_OWNER,
            UNCLAIMED_FENCE,
            deadline.toISOString(),
            now.toISOString(),
          ],
        );
        const row = inserted.rows[0];
        if (row === undefined) throw new Error("integration intent insert returned no row");

        await appendProjectEvent(client, {
          projectId,
          type: "feature.integration_requested",
          resourceId: row.id,
          version: 1,
          summary: {
            intentId: row.id,
            featureId: where,
            repositoryId,
            ref,
            candidateSha,
            targetSha: expectedTargetSha,
            approvalId: approval.id,
            workOrderId,
            requestedBy: principal.id,
            // 事件里不放 evidence 全文：它是给审核页读的清单，不是广播内容。
            evidenceCount: evidence.length,
          },
        });

        return {
          intent: toIntent(row),
          location: `/integrations/${row.id}`,
          replayed: false,
        } satisfies IntegrationRequestResult;
      },
    ).then((outcome) => ({ ...outcome.value, replayed: outcome.replayed }));
  });
}

/** 读一条意图。服务与人都能用：服务要按 id 回执，人要刷新页面。 */
export async function readIntegration(
  deps: IntegrationDeps,
  principal: Principal,
  intentId: string,
): Promise<IntegrationView> {
  const id = asUuid(intentId, "intentId");
  const row = await readIntentRow(deps.pool, id);
  if (row === null) {
    throw new ApiError("NOT_FOUND", "集成意图不存在或无权访问", { refusal: "intent-not-found" });
  }
  const repositoryName = await repositoryNameOf(deps.pool, row.project_id, row.repository_id);
  if (principal.kind === "human") {
    await requireProjectRole(deps, principal, row.project_id, INTEGRATION_READ_PERMISSION);
  } else {
    await requireProjectRole(deps, principal, row.project_id, INTEGRATION_EXECUTE_PERMISSION, {
      repository: repositoryName,
    });
  }
  const featureId = await featureOfWorkOrder(deps.pool, row.project_id, row.work_order_id);
  return toView(row, featureId, repositoryName, deps.now?.() ?? new Date());
}

async function featureOfWorkOrder(
  reader: Reader,
  projectId: string,
  workOrderId: string | null,
): Promise<string | null> {
  if (workOrderId === null) return null;
  const result = await reader.query<{ feature_id: string | null }>(
    "SELECT feature_id FROM work_orders WHERE project_id = $1 AND id = $2::uuid",
    [projectId, workOrderId],
  );
  return result.rows[0]?.feature_id ?? null;
}

function toView(
  row: IntentRow,
  featureId: string | null,
  repositoryName: string,
  now: Date,
): IntegrationView {
  const intent = toIntent(row);
  const open = (INTENT_OPEN_STATES as readonly string[]).includes(intent.state);
  return {
    schema: INTEGRATION_SCHEMA,
    intent,
    featureId: featureId ?? "",
    repositoryName,
    confirmed: intent.state === CONFIRMED_STATE,
    open,
    expired: open && Date.parse(intent.deadline) <= now.getTime(),
  };
}

/**
 * 一个功能下的集成意图列表。
 *
 * 状态过滤遇到不认识的词直接拒，而不是返回空页：「没有 runing 状态的意图」
 * 与「这个功能没申请过集成」在页面上长得一模一样，而前者是调用方打错了字。
 */
export async function listFeatureIntegrations(
  deps: IntegrationDeps,
  principal: Principal,
  featureId: string,
  input: ListIntegrationsInput = {},
): Promise<readonly IntegrationView[]> {
  const where = asUuid(featureId, "featureId");
  const projectId = await featureProject(deps.pool, where);
  await requireProjectRole(deps, principal, projectId, INTEGRATION_READ_PERMISSION);

  const limit = pageLimitOf(input.limit ?? null);
  let state: IntegrationState | null = null;
  if (input.state !== undefined && input.state !== null && input.state !== "") {
    const raw = String(input.state);
    if (!(INTEGRATION_STATES as readonly string[]).includes(raw)) {
      throw apiError.validation(`未知的集成状态：${raw}`, {
        field: "state",
        allowed: INTEGRATION_STATES,
      });
    }
    state = raw as IntegrationState;
  }

  const params: unknown[] = [projectId, where];
  let filter = "";
  if (state !== null) {
    params.push(state);
    filter = ` AND i.state = $${params.length}`;
  }
  params.push(limit);

  const result = await deps.pool.query<IntentRow & { repository_name: string }>(
    `SELECT ${INTENT_COLUMNS_QUALIFIED},
            r.name AS repository_name
       FROM integration_intents i
       JOIN work_orders w ON w.project_id = i.project_id AND w.id = i.work_order_id
       JOIN repositories r ON r.id = i.repository_id AND r.project_id = i.project_id
      WHERE i.project_id = $1 AND w.feature_id = $2::uuid${filter}
      ORDER BY i.requested_at DESC, i.id DESC
      LIMIT $${params.length}`,
    params,
  );
  const now = deps.now?.() ?? new Date();
  return result.rows.map((row) => toView(row, where, row.repository_name, now));
}

/**
 * 「这个功能当前已确认的交付」——V06 的验收草稿只认这一个。
 *
 * `applied` 之外的状态一律不算：`unknown` 是「可能落了但没人核实」，
 * `conflict` 是「ref 上现在是别人的东西」。把三者合成一个「已集成」布尔值，
 * 验收报告就会为一份说不清来源的提交背书。
 */
export async function confirmedIntegrationFor(
  reader: Reader,
  projectId: string,
  featureId: string,
): Promise<IntegrationIntent | null> {
  const result = await reader.query<IntentRow>(
    `SELECT ${INTENT_COLUMNS_QUALIFIED}
       FROM integration_intents i
       JOIN work_orders w ON w.project_id = i.project_id AND w.id = i.work_order_id
      WHERE i.project_id = $1 AND w.feature_id = $2::uuid AND i.state = 'applied'
      ORDER BY i.settled_at DESC NULLS LAST, i.requested_at DESC, i.id DESC
      LIMIT 1`,
    [projectId, featureId],
  );
  const row = result.rows[0];
  return row === undefined ? null : toIntent(row);
}

/* ------------------------------------------------------------------ */
/* 领取                                                               */
/* ------------------------------------------------------------------ */

/**
 * 受信服务领取一条待执行的意图。
 *
 * 三条规则：
 *
 * 1. **同一 ref 只有一个执行者。** 领取是「按仓库与 ref 找最早的那条未决意图
 *    并原子地写上自己」——`FOR UPDATE SKIP LOCKED` 让并发的两个服务不会领到
 *    同一条，也不会互相排队。
 *
 * 2. **占有他人的意图要等它过期，且过期不等于可以接手。** 旧执行者过期后，
 *    ref **冻结**：这一回合返回 `claim-expired` 并把状态推到 `unknown`，等人
 *    带着受信证据对账。控制面没有 Git，读不到真相，所以「它应该没动过吧」
 *    不是可以接手的前提。
 *
 * 3. **领取会换 fence。** fence 是这次尝试的编号，回执必须带着它。旧执行的
 *    回执带着旧 fence 回来时会被识别成陈旧而不是被当成新结论。
 */
export async function claimIntegration(
  deps: IntegrationDeps,
  principal: Principal,
  input: ClaimIntegrationInput,
): Promise<ClaimIntegrationResult> {
  if (principal.kind === "human") {
    throw apiError.forbidden("集成只能由受托服务领取执行");
  }
  const repositoryId = asUuid(input.repositoryId, "repositoryId");
  const ref = assertRefShape(input.ref);
  const intentId = input.intentId === undefined || input.intentId === null
    ? null
    : asUuid(input.intentId, "intentId");
  const ttl = ttlOf(input.claimTtlMs);
  const now = deps.now?.() ?? new Date();

  const probe = await deps.pool.query<{ project_id: string }>(
    `SELECT project_id FROM repositories WHERE id = $1::uuid`,
    [repositoryId],
  );
  const projectId = probe.rows[0]?.project_id;
  if (projectId === undefined) {
    throw new ApiError("NOT_FOUND", "仓库不存在或无权访问", { refusal: "repository-not-found" });
  }
  const repositoryName = await repositoryNameOf(deps.pool, projectId, repositoryId);
  await requireProjectRole(deps, principal, projectId, INTEGRATION_EXECUTE_PERMISSION, {
    repository: repositoryName,
  });

  return withTransaction(deps.pool, async (client) => {
    const found =
      intentId === null
        ? await client.query<IntentRow>(
            `SELECT ${INTENT_COLUMNS} FROM integration_intents
              WHERE project_id = $1::uuid AND repository_id = $2::uuid AND ref = $3
                AND state IN ('pending','unknown','conflict')
              ORDER BY requested_at ASC
              LIMIT 1
              FOR UPDATE SKIP LOCKED`,
            [projectId, repositoryId, ref],
          )
        : await client.query<IntentRow>(
            `SELECT ${INTENT_COLUMNS} FROM integration_intents
              WHERE project_id = $1::uuid AND id = $4::uuid
              FOR UPDATE SKIP LOCKED`,
            [projectId, repositoryId, ref, intentId],
          );

    const row = found.rows[0];
    if (row === undefined) {
      return {
        claim: null,
        reason: intentId === null ? null : ("intent-not-found" as IntegrationRefusal),
        detail: intentId === null ? null : "这条意图不存在，或正在被另一个执行者处理。",
        frozen: false,
      };
    }
    if (!(INTENT_OPEN_STATES as readonly string[]).includes(row.state)) {
      return {
        claim: null,
        reason: "intent-already-settled" as IntegrationRefusal,
        detail: `这条意图已经落定（${row.state}），不会再有执行者领取它。`,
        frozen: false,
      };
    }

    const expired = row.deadline.getTime() <= now.getTime();
    const heldElsewhere = row.owner !== UNCLAIMED_OWNER && row.owner !== principal.id;

    if (expired && heldElsewhere) {
      // 旧执行者的窗口过去了：冻结这个 ref，等对账。**不接手。**
      const frozenRow = await client.query<IntentRow>(
        `UPDATE integration_intents
            SET state = 'unknown', settled_at = $2, detail = $3
          WHERE id = $1::uuid
          RETURNING ${INTENT_COLUMNS}`,
        [
          row.id,
          now.toISOString(),
          `领取方 ${row.owner} 的执行窗口已过期；ref 已冻结，需按受信 Git 证据对账后再决定是否重试。`,
        ],
      );
      const frozen = frozenRow.rows[0] ?? row;
      await appendProjectEvent(client, {
        projectId,
        type: "feature.integration_frozen",
        resourceId: row.id,
        version: row.attempt + 1,
        summary: {
          intentId: row.id,
          ref: row.ref,
          previousOwner: row.owner,
          attempt: row.attempt,
          deadline: row.deadline.toISOString(),
        },
      });
      return {
        claim: null,
        reason: "claim-expired" as IntegrationRefusal,
        detail: "上一个执行者的领取已过期，这个 ref 已冻结；需要按受信证据对账后才能重新领取。",
        frozen: frozen.state === "unknown",
      };
    }

    if (heldElsewhere) {
      return {
        claim: null,
        reason: "claim-held-elsewhere" as IntegrationRefusal,
        detail: `这个 ref 目前由 ${row.owner} 持有，过期前不能换人。`,
        frozen: false,
      };
    }

    const nextAttempt = row.attempt + 1;
    const deadline = new Date(now.getTime() + ttl);
    const claimedRow = await client.query<IntentRow>(
      `UPDATE integration_intents
          SET owner = $2, fence = $3, deadline = $4, attempt = $5,
              state = 'pending', settled_at = NULL
        WHERE id = $1::uuid
        RETURNING ${INTENT_COLUMNS}`,
      [row.id, principal.id, String(nextAttempt), deadline.toISOString(), nextAttempt],
    );
    const claimed = claimedRow.rows[0];
    if (claimed === undefined) throw new Error("integration claim update returned no row");

    await appendProjectEvent(client, {
      projectId,
      type: "feature.integration_claimed",
      resourceId: row.id,
      version: nextAttempt,
      summary: {
        intentId: row.id,
        ref: row.ref,
        owner: principal.id,
        fence: String(nextAttempt),
        attempt: nextAttempt,
        deadline: deadline.toISOString(),
        // 「谁领的」要能查：一个 ref 被换过几次手，是判断它为什么难集成的重要线索。
        previousOwner: row.owner,
      },
    });

    return { claim: toIntent(claimed), reason: null, detail: null, frozen: false };
  });
}

/* ------------------------------------------------------------------ */
/* 回执                                                               */
/* ------------------------------------------------------------------ */

/**
 * 执行者上报一次执行结果。
 *
 * 身份、fence、意图三者必须同时对上：换了人、换了尝试编号、或者意图的 sha 在
 * 这期间被改过（不可能，但检查是白给的），都不收。过期回执**不丢**：它落进
 * `confirmation` 并标 `lateReceipt`，供对账的人看——丢掉一张迟到的回执，就等
 * 于让后来的人重新猜这段时间发生过什么。
 */
export async function recordIntegrationReceipt(
  deps: IntegrationDeps,
  principal: Principal,
  intentId: string,
  input: ReceiptInput,
): Promise<IntegrationIntent> {
  if (principal.kind === "human") {
    throw apiError.forbidden("回执只能由受托服务上报");
  }
  const id = asUuid(intentId, "intentId");
  const fence = typeof input.fence === "string" ? input.fence.trim() : "";
  if (!FENCE_PATTERN.test(fence)) {
    throw apiError.validation("fence 必须是不超过 32 位的数字串", { field: "fence" });
  }
  const observedSha = nullableSha(input.observedSha, "observedSha");
  const report: ExecutorReport = {
    completed: input.report?.completed === true,
    status: input.report?.status ?? "unknown",
    detail: optionalText(input.report?.detail, "report.detail", MAX_DETAIL_LENGTH),
    exitCode:
      typeof input.report?.exitCode === "number" && Number.isInteger(input.report.exitCode)
        ? input.report.exitCode
        : null,
  };
  const detail = optionalText(input.detail, "detail", MAX_DETAIL_LENGTH);
  const now = deps.now?.() ?? new Date();

  const head = await readIntentRow(deps.pool, id);
  if (head === null) {
    throw new ApiError("NOT_FOUND", "集成意图不存在或无权访问", { refusal: "intent-not-found" });
  }
  const repositoryName = await repositoryNameOf(deps.pool, head.project_id, head.repository_id);
  await requireProjectRole(deps, principal, head.project_id, INTEGRATION_EXECUTE_PERMISSION, {
    repository: repositoryName,
  });

  return withTransaction(deps.pool, async (client) => {
    const row = await lockIntent(client, id);

    if (row.owner !== principal.id) {
      throw new ApiError("FORBIDDEN", `这条意图由 ${row.owner} 持有，不是当前服务`, {
        refusal: "not-the-owner",
        owner: row.owner,
      });
    }
    if (row.fence !== fence) {
      throw new ApiError("CONFLICT", "回执的 fence 不是当前尝试的；这是一张陈旧的回执", {
        refusal: "stale-fence",
        expected: row.fence,
        received: fence,
      });
    }
    if (!(INTENT_OPEN_STATES as readonly string[]).includes(row.state)) {
      throw new ApiError("CONFLICT", `这条意图已经落定为 ${row.state}，不再接收回执`, {
        refusal: "intent-already-settled",
        state: row.state,
      });
    }

    const late = row.deadline.getTime() <= now.getTime();
    const decision = decideReceipt({
      oldSha: row.old_sha,
      newSha: row.new_sha,
      observedSha,
      report,
      late,
    });

    const confirmation = {
      receipt: {
        owner: principal.id,
        fence,
        completed: report.completed,
        status: report.status,
        detail: report.detail ?? null,
        exitCode: report.exitCode ?? null,
        observedSha,
        receivedAt: now.toISOString(),
        lateReceipt: late,
      },
      note: detail,
    };

    const updated = await client.query<IntentRow>(
      `UPDATE integration_intents
          SET state = $2, observed_sha = $3, detail = $4, confirmation = $5::jsonb,
              settled_at = $6
        WHERE id = $1::uuid
        RETURNING ${INTENT_COLUMNS}`,
      [
        id,
        decision.state,
        decision.observedSha,
        detail ?? decision.detail,
        JSON.stringify(confirmation),
        // `pending` 不允许带 settled_at（076 的 _settled_paired）；本函数永远
        // 给出一个落定状态，所以这里总能写。
        now.toISOString(),
      ],
    );
    const settled = updated.rows[0];
    if (settled === undefined) throw new Error("integration receipt update returned no row");

    await appendProjectEvent(client, {
      projectId: row.project_id,
      type: "feature.integration_receipt",
      resourceId: id,
      version: row.attempt + 1,
      summary: {
        intentId: id,
        ref: row.ref,
        owner: principal.id,
        fence,
        observedSha,
        executorStatus: report.status,
        completed: report.completed,
        lateReceipt: late,
        state: decision.state,
      },
    });

    const intent = toIntent(settled);
    if (decision.state === "applied") {
      assertObserved(settled);
    }
    return intent;
  });
}

function assertObserved(row: IntentRow): void {
  if (row.observed_sha === null) {
    throw new ApiError("INTERNAL", "集成结论缺少读回值，已拒绝写入", { intentId: row.id });
  }
}

/* ------------------------------------------------------------------ */
/* 对账                                                               */
/* ------------------------------------------------------------------ */

/**
 * 人（指定操作者）对一条待裁决的意图下结论。
 *
 * 两种出路，没有第三种：
 *
 * - `confirm`：**带着读回的 ref 值**承认这次集成确实落上了。要求
 *   `observedSha === newSha`：确认「它成功了」的唯一依据是 ref 真的在新值上，
 *   一纸证明说「我们执行过」不是依据。
 * - `abort`：终止这次尝试，并明确要求在新基线上重新组合、复测。`aborted` 是
 *   076 里唯一不要求 `old_sha` 的状态，因为它的意思就是「这次什么都没发生」。
 *
 * 证据不足时**不改状态**：抛 `evidence-insufficient`，ref 继续冻结。这不是
 * 犹豫，这是唯一不会把「说不清」写成「已确认」的做法。
 */
export async function resolveIntegration(
  deps: IntegrationDeps,
  principal: Principal,
  intentId: string,
  input: ResolveInput,
): Promise<ResolveResult> {
  if (principal.kind !== "human") {
    throw apiError.forbidden("对账只能由人执行：服务不能给自己的失败下结论");
  }
  const id = asUuid(intentId, "intentId");
  if (!Number.isInteger(input.expectedAttempt) || input.expectedAttempt < 0) {
    throw apiError.validation("expectedAttempt 必须是非负整数", { field: "expectedAttempt" });
  }
  if (!(RESOLVE_DECISIONS as readonly string[]).includes(input.decision)) {
    throw apiError.validation(`未知的对账决议：${String(input.decision)}`, {
      field: "decision",
      allowed: RESOLVE_DECISIONS,
    });
  }
  const reason = asText(input.reason, "reason", MAX_REASON_LENGTH);
  const observedSha = nullableSha(input.observedSha, "observedSha");
  const evidence = normaliseEvidence(input.evidence ?? []);
  if (typeof input.commandKey !== "string" || input.commandKey.trim() === "") {
    throw apiError.validation("commandKey 必填", { field: "commandKey" });
  }
  const commandKey = input.commandKey.trim();
  const now = deps.now?.() ?? new Date();

  const head = await readIntentRow(deps.pool, id);
  if (head === null) {
    throw new ApiError("NOT_FOUND", "集成意图不存在或无权访问", { refusal: "intent-not-found" });
  }
  const repositoryName = await repositoryNameOf(deps.pool, head.project_id, head.repository_id);
  await requireProjectRole(deps, principal, head.project_id, INTEGRATION_PERMISSION, {
    repository: repositoryName,
  });

  const fingerprint = hashRequest({
    schema: `integration-resolve/${INTEGRATION_SCHEMA}`,
    intentId: id,
    expectedAttempt: input.expectedAttempt,
    decision: input.decision,
    observedSha,
    evidence: evidence.map((ref) => [ref.kind, ref.id, ref.sha256 ?? ""]),
    reason,
  });

  return withTransaction(deps.pool, async (client) => {
    await client.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [head.project_id]);
    const row = await lockIntent(client, id);

    if (row.state === "applied" || row.state === "aborted") {
      const settled = toIntent(row);
      const matchesDecision =
        (input.decision === "confirm" && row.state === "applied") ||
        (input.decision === "abort" && row.state === "aborted");
      if (matchesDecision) return { intent: settled, retestRequired: row.state === "aborted", replayed: true };
      throw new ApiError("CONFLICT", `这条意图已经落定为 ${row.state}，不能改判`, {
        refusal: "intent-already-settled",
        state: row.state,
      });
    }

    return withReceipt(
      client,
      {
        projectId: row.project_id,
        principalId: principal.id,
        operation: "feature.integrationResolve",
        resourceId: id,
      },
      commandKey,
      fingerprint,
      async () => {
        if (row.attempt !== input.expectedAttempt) {
          throw new ApiError("STALE_VERSION", "这条意图在你打开之后又被领取过，请刷新后再决定", {
            refusal: "attempt-mismatch",
            expectedAttempt: input.expectedAttempt,
            currentAttempt: row.attempt,
          });
        }

        if (input.decision === "confirm") {
          if (observedSha === null || observedSha !== row.new_sha) {
            throw new ApiError(
              "VALIDATION_FAILED",
              "确认集成成功必须给出读回的 ref 值，且等于候选提交；证据不足时保持冻结。",
              { refusal: "evidence-insufficient", field: "observedSha", newSha: row.new_sha },
            );
          }
          if (evidence.length === 0) {
            throw new ApiError(
              "VALIDATION_FAILED",
              "确认集成必须附上受信 Git 的审计证据引用；没有出处的结论不能进审计。",
              { refusal: "evidence-insufficient", field: "evidence" },
            );
          }
          const merged = mergeEvidence(row.evidence, evidence);
          const updated = await client.query<IntentRow>(
            `UPDATE integration_intents
                SET state = 'applied', observed_sha = $2, detail = $3, evidence = $4::jsonb,
                    confirmation = confirmation || $5::jsonb, settled_at = $6,
                    reconciled_at = $6, reconciled_by = $7
              WHERE id = $1::uuid
              RETURNING ${INTENT_COLUMNS}`,
            [
              id,
              observedSha,
              reason,
              JSON.stringify(merged),
              JSON.stringify({ resolved: { decision: "confirm", by: principal.id, at: now.toISOString(), reason } }),
              now.toISOString(),
              principal.id,
            ],
          );
          const settled = updated.rows[0];
          if (settled === undefined) throw new Error("resolve confirm update returned no row");
          await appendProjectEvent(client, {
            projectId: row.project_id,
            type: "feature.integration_resolved",
            resourceId: id,
            version: row.attempt + 1,
            summary: {
              intentId: id,
              ref: row.ref,
              decision: "confirm",
              observedSha,
              attempt: row.attempt,
              resolvedBy: principal.id,
            },
          });
          return { intent: toIntent(settled), retestRequired: false, replayed: false };
        }

        // abort：terminate the attempt and require a rebuild on a new baseline.
        const merged = mergeEvidence(row.evidence, evidence);
        const updated = await client.query<IntentRow>(
          `UPDATE integration_intents
              SET state = 'aborted', observed_sha = $2, detail = $3, evidence = $4::jsonb,
                  confirmation = confirmation || $5::jsonb, settled_at = $6,
                  reconciled_at = $6, reconciled_by = $7
            WHERE id = $1::uuid
            RETURNING ${INTENT_COLUMNS}`,
          [
            id,
            observedSha,
            reason,
            JSON.stringify(merged),
            JSON.stringify({ resolved: { decision: "abort", by: principal.id, at: now.toISOString(), reason } }),
            now.toISOString(),
            principal.id,
          ],
        );
        const settled = updated.rows[0];
        if (settled === undefined) throw new Error("resolve abort update returned no row");
        await appendProjectEvent(client, {
          projectId: row.project_id,
          type: "feature.integration_resolved",
          resourceId: id,
          version: row.attempt + 1,
          summary: {
            intentId: id,
            ref: row.ref,
            decision: "abort",
            observedSha,
            attempt: row.attempt,
            resolvedBy: principal.id,
            retestRequired: true,
          },
        });
        return { intent: toIntent(settled), retestRequired: true, replayed: false };
      },
    ).then((outcome) => outcome.value);
  });
}

function mergeEvidence(base: unknown, extra: readonly EvidenceRef[]): EvidenceRef[] {
  const current = Array.isArray(base) ? (base as EvidenceRef[]) : [];
  const seen = new Set(current.map((ref) => `${ref.kind}\u0000${ref.id}`));
  const merged = [...current];
  for (const ref of extra) {
    const key = `${ref.kind}\u0000${ref.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(ref);
  }
  return merged;
}

/* ------------------------------------------------------------------ */
/* 杂项                                                               */
/* ------------------------------------------------------------------ */


/** 一句话说清一条意图现在处于什么处境。页面与日志共用，避免两处措辞不一致。 */
export function describeIntegration(view: IntegrationView): string {
  const { intent } = view;
  switch (intent.state) {
    case "pending":
      return view.expired
        ? `已受理，但没有执行者在有效期内领取（${intent.ref}）。`
        : `已受理，等待受信服务领取执行（${intent.ref}）。`;
    case "applied":
      return `已确认落上 ${intent.ref}：候选 ${intent.newSha.slice(0, 12)} 已在该 ref 上。`;
    case "unknown":
      return "执行结果未确定：ref 的实际值需要按受信 Git 证据核对后才能下结论。";
    case "conflict":
      return `目标 ref 被外部推进到 ${intent.observedSha?.slice(0, 12) ?? "未知"}；需要人裁决，不能自动重试。`;
    case "aborted":
      return "这次集成已终止；需要在新基线上重新组合候选并复测。";
    default:
      return "集成意图状态未知。";
  }
}

/** 让 `canonicalJson` 参与导出，页面侧拼指纹时与后端一致（防止两边算法漂移）。 */
export { canonicalJson as integrationCanonicalJson };
