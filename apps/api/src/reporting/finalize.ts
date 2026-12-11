import type { Pool, PoolClient } from "pg";

import { assertTransition, IllegalTransitionError } from "@rotaryphone/domain";
import type { WorkOrderEvent, WorkOrderState } from "@rotaryphone/domain";

import { apiError, ApiError } from "../http/errors.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { canonicalJson, hashRequest } from "../db/command-receipt.ts";
import { withTransaction } from "../db/pool.ts";
import { requireProjectRole } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import {
  ARTIFACT_KINDS,
  type ArtifactKind,
  type ArtifactState,
} from "../artifacts/ingest.ts";

/**
 * RP-R05 · 提交机器可核验的结单候选。
 *
 * ## 这份报告为什么长这样
 *
 * 1. **一次尝试一份，永不覆盖。** 之前每次「结单」都是把 run 的一行状态改掉，
 *    于是「上一次它说了什么」在第二次重试后就再也查不到。审核人复核的恰恰是
 *    *那个时刻* 的判断，所以身份是 (run_id, attempt)。
 *
 * 2. **报告不自己作证。** 退出证明来自 run_exit_proofs，路径来自受信 Git 的
 *    采集结果，制品哈希来自 artifacts 表。任何一项对不上就整份拒收——把三者
 *    合成一段自述文本，等于让执行者替审核人签字。
 *
 * 3. **「没有代码改动」是合法结论，但必须给理由。** 设计单只产出文档制品是
 *    正常结单；「忘了写」与「本来就没改」在库里要能分开，所以 base=candidate
 *    时理由必填，反之必空。
 *
 * 4. **取消意图优先于结单。** 人在取消途中提交的结单只留诊断：把工单从
 *    canceling 拉回 review 等于撤销了一个人刚下达的决定。
 */

export const CLOSURE_REPORTER_KIND = "runner";

/** 结单只能挂在一条已经结账的运行上：没有退出证明就没有结单。 */
export const CLOSURE_REQUIRED_PROOF_DISPOSITION = "released" as const;

/** 受信来源。与 RP-Q12 的 DEFINITIVE_SOURCES 保持一致。 */
export const CLOSURE_TRUSTED_SOURCES = ["native-oci-exit", "supervisor-observed"] as const;

export const CLOSURE_OUTCOMES = ["completed", "failed", "blocked"] as const;
export type ClosureOutcome = (typeof CLOSURE_OUTCOMES)[number];

export const CLOSURE_STATES = ["review", "diagnostic", "failed"] as const;
export type ClosureState = (typeof CLOSURE_STATES)[number];

/** 结单引用的制品类型。patch/bundle 是代码，report/log 是说明，都能当证据。 */
export const CLOSURE_EVIDENCE_KINDS: readonly ArtifactKind[] = ARTIFACT_KINDS;

export const MAX_CLOSURE_SUMMARY_LENGTH = 4000;
export const MAX_NO_CODE_REASON_LENGTH = 1000;
export const MAX_CLOSURE_ITEM_LENGTH = 500;
export const MAX_CLOSURE_EVIDENCE = 50;
export const MAX_CLOSURE_OPEN_ISSUES = 20;
export const MAX_CLOSURE_COMMANDS = 50;
export const MAX_CLOSURE_PATH_LENGTH = 400;
export const MAX_CLOSURE_PATHS = 500;
export const MAX_WORKER_ID_LENGTH = 200;
export const MAX_MISSING_ITEMS = 50;
export const DEFAULT_CLOSURE_PAGE_SIZE = 20;
export const MAX_CLOSURE_PAGE_SIZE = 100;

export const RUN_FINALIZED_EVENT = "run.finalized";

/** SHA-1 十六进制，40 位。Git 的提交号。 */
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const FENCE_PATTERN = /^[0-9]{1,32}$/;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** 结单被拒的原因。全部挂在 details.reason 上，不新增错误码。 */
export const CLOSURE_REFUSALS = [
  /** 这条 run 没有可用的退出证明，或证明不是受信的。 */
  "exit-proof-missing",
  /** 上报的退出证明与库里记下的不一致——伪造或串了 attempt。 */
  "exit-proof-forged",
  /** 退出证明是 held：它没证明进程结束，只证明了我们不知道。 */
  "exit-proof-held",
  /** 引用的制品不存在、不属于这条 run、或不是 ready。 */
  "artifact-not-usable",
  /** 制品哈希与声明的不一致。 */
  "artifact-hash-mismatch",
  /** 声明了 candidateSha 却没带 bundle——审核人没法独立重建。 */
  "bundle-missing",
  /** base=candidate 却没给理由。 */
  "no-code-reason-missing",
  /** 有代码改动却给了「没有代码改动」的理由——两个说法互相矛盾。 */
  "no-code-reason-redundant",
  /** 同一 attempt 已经有一份内容不同的结单。 */
  "closure-conflict",
] as const;
export type ClosureRefusal = (typeof CLOSURE_REFUSALS)[number];

export interface EvidenceItem {
  /** artifacts.id */
  artifactId: string;
  /** 声明这份制品是什么。必须与库里那行一致。 */
  kind: ArtifactKind;
  /** 声明的内容摘要。必须与库里那行一致——否则「引用了哪份字节」就没有答案。 */
  sha256: string;
  /** 可选：声明的字节数。给了就要对上。 */
  byteSize?: number;
}

export interface ExitProofClaim {
  jobId: string;
  status: string;
  exitCode: number | null;
  source: string;
  containerId?: string;
  observedAt?: string;
}

export interface VerificationFact {
  commands?: ReadonlyArray<{ command: string; exitCode: number | null }>;
  outcome?: string;
  source?: string;
}

export interface FinalizeInput {
  workerId: string;
  fence: string | number;
  /**
   * 自报的退出证明。与库里那条对不上就整份拒收——这是「拒绝伪造退出」的落点。
   * 允许省略；省略时以库里最新一条已结账的证明为准（runner 重发结单的场景）。
   */
  exitProof?: ExitProofClaim;
  outcome: ClosureOutcome;
  summary: string;
  /** base 与 candidate 相同表示这次尝试没有产生提交。此时理由必填。 */
  baseSha?: string | null;
  candidateSha?: string | null;
  noCodeReason?: string | null;
  evidence?: readonly EvidenceItem[];
  verification?: VerificationFact;
  /** RP-R08 的实现说明，原样保存。 */
  implementationSummary?: Record<string, unknown> | null;
  /** Harness 自报的修改路径。只作为对照，不作为事实。 */
  claimedPaths?: readonly string[];
  /** 受信 Git 采集到的实际修改路径。结单页以此为准。 */
  observedPaths?: readonly string[];
  openIssues?: readonly string[];
  /** 缺 result.json 字段时由调用方带过来的待补项。 */
  missing?: readonly string[];
}

export interface ClosureReport {
  id: string;
  projectId: string;
  runId: string;
  workOrderId: string;
  attempt: number;
  fence: string;
  workerId: string;
  outcome: ClosureOutcome;
  summary: string;
  noCodeReason: string | null;
  baseSha: string | null;
  candidateSha: string | null;
  bundleArtifactId: string | null;
  reportArtifactId: string | null;
  evidence: readonly EvidenceItem[];
  verification: Record<string, unknown>;
  implementationSummary: Record<string, unknown> | null;
  claimedPaths: readonly string[];
  observedPaths: readonly string[];
  pathDiscrepancy: {
    confirmed: readonly string[];
    claimedOnly: readonly string[];
    observedOnly: readonly string[];
  };
  openIssues: readonly string[];
  missing: readonly string[];
  state: ClosureState;
  exitProofId: string | null;
  exitCode: number | null;
  exitSource: string | null;
  orderStateBefore: WorkOrderState;
  orderStateAfter: WorkOrderState;
  contentHash: string;
  recordedBy: string;
  recordedAt: string;
}

export interface FinalizeOutcome {
  report: ClosureReport;
  /** true 表示这次提交的内容与已存报告一致，返回的是旧报告。 */
  replayed: boolean;
  /** 工单被推到哪一步。取消意图已提交时为 null——什么都没推。 */
  advancedTo: WorkOrderState | null;
  /** 容量是否在本次提交里被释放。 */
  slotReleased: boolean;
}

export interface FinalizeDeps {
  pool: Pool;
  services?: Parameters<typeof requireProjectRole>[0]["services"];
  integrations?: Parameters<typeof requireProjectRole>[0]["integrations"];
  newId?: () => string;
  now?: () => Date;
}

export interface ReadClosureOptions {
  limit?: number;
  state?: ClosureState;
}

const CLOSURE_COLUMNS = `id, project_id, run_id, work_order_id, attempt, fence, worker_id,
       outcome, summary, no_code_reason, base_sha, candidate_sha,
       bundle_artifact_id, report_artifact_id, evidence, verification,
       implementation_summary, claimed_paths, observed_paths, path_discrepancy,
       open_issues, missing, state, exit_proof_id, exit_code, exit_source,
       order_state_before, order_state_after, content_hash, recorded_by, recorded_at`;

interface ClosureRow {
  id: string;
  project_id: string;
  run_id: string;
  work_order_id: string;
  attempt: number;
  fence: string;
  worker_id: string;
  outcome: string;
  summary: string;
  no_code_reason: string | null;
  base_sha: string | null;
  candidate_sha: string | null;
  bundle_artifact_id: string | null;
  report_artifact_id: string | null;
  evidence: unknown;
  verification: unknown;
  implementation_summary: unknown;
  claimed_paths: unknown;
  observed_paths: unknown;
  path_discrepancy: unknown;
  open_issues: unknown;
  missing: unknown;
  state: string;
  exit_proof_id: string | null;
  exit_code: number | null;
  exit_source: string | null;
  order_state_before: string;
  order_state_after: string;
  content_hash: string;
  recorded_by: string;
  recorded_at: Date;
}

interface RunRow {
  id: string;
  project_id: string;
  work_order_id: string;
  state: string;
}

interface OrderRow {
  state: WorkOrderState;
  version: number;
}

interface ProofRow {
  id: string;
  attempt: number;
  job_id: string;
  status: string;
  exit_code: number | null;
  source: string;
  container_id: string | null;
  disposition: string;
  reason: string | null;
  proof_key: string;
}

interface ArtifactRow {
  id: string;
  project_id: string;
  run_id: string | null;
  work_order_id: string;
  kind: string;
  sha256: string;
  byte_size: string;
  state: string;
  storage_key: string;
}

// ---------------------------------------------------------------- 输入校验

function assertUuid(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !UUID_PATTERN.test(raw)) {
    throw apiError.validation(`${field} 必须是 UUID`, { field });
  }
  return raw;
}

function nonBlank(raw: unknown, field: string, maxLength: number): string {
  if (typeof raw !== "string") {
    throw apiError.validation(`${field} 必须是字符串`, { field });
  }
  const value = raw.trim();
  if (value === "") {
    throw apiError.validation(`${field} 不能为空`, { field });
  }
  if (value.length > maxLength) {
    throw apiError.validation(`${field} 不能超过 ${maxLength} 个字符`, {
      field,
      maxLength,
      actual: value.length,
    });
  }
  return value;
}

function optionalBlank(raw: unknown, field: string, maxLength: number): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw apiError.validation(`${field} 必须是字符串`, { field });
  }
  const value = raw.trim();
  if (value === "") return null;
  if (value.length > maxLength) {
    throw apiError.validation(`${field} 不能超过 ${maxLength} 个字符`, {
      field,
      maxLength,
      actual: value.length,
    });
  }
  return value;
}

function assertSha(raw: unknown, field: string): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw apiError.validation(`${field} 必须是字符串`, { field });
  }
  const value = raw.trim().toLowerCase();
  if (value === "") return null;
  if (!SHA_PATTERN.test(value)) {
    throw apiError.validation(`${field} 必须是 40 位十六进制提交号`, { field });
  }
  return value;
}

function assertFence(raw: unknown): string {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw <= 0) {
      throw apiError.validation("fence 必须是正整数", { field: "fence" });
    }
    return String(raw);
  }
  if (typeof raw !== "string" || !FENCE_PATTERN.test(raw) || /^0+$/.test(raw)) {
    throw apiError.validation("fence 必须是正整数", { field: "fence" });
  }
  return raw;
}

function assertOutcome(raw: unknown): ClosureOutcome {
  if (typeof raw !== "string" || !(CLOSURE_OUTCOMES as readonly string[]).includes(raw)) {
    throw apiError.validation(`outcome 必须是 ${CLOSURE_OUTCOMES.join(" / ")} 之一`, {
      field: "outcome",
      allowed: CLOSURE_OUTCOMES,
    });
  }
  return raw as ClosureOutcome;
}

function pathList(raw: unknown, field: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw apiError.validation(`${field} 必须是数组`, { field });
  }
  if (raw.length > MAX_CLOSURE_PATHS) {
    throw apiError.validation(`${field} 不能超过 ${MAX_CLOSURE_PATHS} 项`, { field });
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw apiError.validation(`${field} 的每一项都必须是字符串`, { field });
    }
    const value = item.trim();
    if (value === "") continue;
    if (value.length > MAX_CLOSURE_PATH_LENGTH) {
      throw apiError.validation(`${field} 的单条路径不能超过 ${MAX_CLOSURE_PATH_LENGTH} 个字符`, {
        field,
      });
    }
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

function textList(raw: unknown, field: string, max: number, maxLength: number): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw apiError.validation(`${field} 必须是数组`, { field });
  }
  if (raw.length > max) {
    throw apiError.validation(`${field} 不能超过 ${max} 项`, { field });
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw apiError.validation(`${field} 的每一项都必须是字符串`, { field });
    }
    const value = item.trim();
    if (value === "") continue;
    if (value.length > maxLength) {
      throw apiError.validation(`${field} 的单项不能超过 ${maxLength} 个字符`, { field });
    }
    out.push(value);
  }
  return out;
}

function evidenceList(raw: unknown): EvidenceItem[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw apiError.validation("evidence 必须是数组", { field: "evidence" });
  }
  if (raw.length > MAX_CLOSURE_EVIDENCE) {
    throw apiError.validation(`evidence 不能超过 ${MAX_CLOSURE_EVIDENCE} 项`, {
      field: "evidence",
    });
  }
  const out: EvidenceItem[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw apiError.validation("evidence 的每一项都必须是对象", { field: "evidence" });
    }
    const item = entry as Record<string, unknown>;
    const artifactId = assertUuid(item.artifactId, "evidence.artifactId");
    if (seen.has(artifactId)) {
      throw apiError.validation("同一份制品不能在 evidence 里出现两次", {
        field: "evidence",
        artifactId,
      });
    }
    seen.add(artifactId);
    const kind = item.kind;
    if (typeof kind !== "string" || !(CLOSURE_EVIDENCE_KINDS as readonly string[]).includes(kind)) {
      throw apiError.validation(`evidence.kind 必须是 ${CLOSURE_EVIDENCE_KINDS.join(" / ")} 之一`, {
        field: "evidence.kind",
        allowed: CLOSURE_EVIDENCE_KINDS,
      });
    }
    const sha256 = item.sha256;
    if (typeof sha256 !== "string" || !SHA256_PATTERN.test(sha256.toLowerCase())) {
      throw apiError.validation("evidence.sha256 必须是 64 位十六进制摘要", {
        field: "evidence.sha256",
      });
    }
    let byteSize: number | undefined;
    if (item.byteSize !== undefined && item.byteSize !== null) {
      if (
        typeof item.byteSize !== "number" ||
        !Number.isSafeInteger(item.byteSize) ||
        item.byteSize < 0
      ) {
        throw apiError.validation("evidence.byteSize 必须是非负整数", {
          field: "evidence.byteSize",
        });
      }
      byteSize = item.byteSize;
    }
    out.push({ artifactId, kind: kind as ArtifactKind, sha256: sha256.toLowerCase(), byteSize });
  }
  return out;
}

function verificationFact(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw apiError.validation("verification 必须是对象", { field: "verification" });
  }
  const fact = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (fact.outcome !== undefined) {
    if (typeof fact.outcome !== "string" || fact.outcome.trim() === "") {
      throw apiError.validation("verification.outcome 必须是非空字符串", {
        field: "verification.outcome",
      });
    }
    out.outcome = fact.outcome.trim();
  }
  if (fact.source !== undefined) {
    if (typeof fact.source !== "string" || fact.source.trim() === "") {
      throw apiError.validation("verification.source 必须是非空字符串", {
        field: "verification.source",
      });
    }
    out.source = fact.source.trim();
  }
  if (fact.commands !== undefined) {
    if (!Array.isArray(fact.commands)) {
      throw apiError.validation("verification.commands 必须是数组", {
        field: "verification.commands",
      });
    }
    if (fact.commands.length > MAX_CLOSURE_COMMANDS) {
      throw apiError.validation(`verification.commands 不能超过 ${MAX_CLOSURE_COMMANDS} 条`, {
        field: "verification.commands",
      });
    }
    const commands: Array<{ command: string; exitCode: number | null }> = [];
    for (const entry of fact.commands) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        throw apiError.validation("verification.commands 的每一项都必须是对象", {
          field: "verification.commands",
        });
      }
      const item = entry as Record<string, unknown>;
      const command = nonBlank(item.command, "verification.commands.command", MAX_CLOSURE_ITEM_LENGTH);
      let exitCode: number | null = null;
      if (item.exitCode !== undefined && item.exitCode !== null) {
        if (
          typeof item.exitCode !== "number" ||
          !Number.isInteger(item.exitCode) ||
          item.exitCode < 0 ||
          item.exitCode > 255
        ) {
          throw apiError.validation("verification.commands.exitCode 必须是 0–255 的整数", {
            field: "verification.commands.exitCode",
          });
        }
        exitCode = item.exitCode;
      }
      commands.push({ command, exitCode });
    }
    out.commands = commands;
  }
  return out;
}

function implementationSummary(raw: unknown): Record<string, unknown> | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw apiError.validation("implementationSummary 必须是对象", {
      field: "implementationSummary",
    });
  }
  return raw as Record<string, unknown>;
}

// ---------------------------------------------------------------- 路径对账

/**
 * 自报与实际的差集。
 *
 * 三组都要保留：只剩「交集」会让人以为漏报的路径没发生，只剩「差集」又看不出
 * 哪些是对得上的。审核人需要同时知道「它说了也算了的」和「它没说但确实改了的」。
 */
export function reconcilePaths(
  claimed: readonly string[],
  observed: readonly string[],
): { confirmed: string[]; claimedOnly: string[]; observedOnly: string[] } {
  const claimedSet = new Set(claimed);
  const observedSet = new Set(observed);
  const confirmed: string[] = [];
  const claimedOnly: string[] = [];
  const observedOnly: string[] = [];
  for (const path of claimed) {
    if (observedSet.has(path)) confirmed.push(path);
    else claimedOnly.push(path);
  }
  for (const path of observed) {
    if (!claimedSet.has(path)) observedOnly.push(path);
  }
  return { confirmed, claimedOnly, observedOnly };
}

// ---------------------------------------------------------------- 内容指纹

/**
 * 结单内容的指纹。
 *
 * 刻意不含 recordedAt / observedAt：重传同一份结单时这两处本来就会往后挪，
 * 把它们算进指纹，每一次网络重试都会被判成「两份矛盾的结单」。
 */
export function closureContentHash(input: {
  runId: string;
  attempt: number;
  outcome: ClosureOutcome;
  summary: string;
  baseSha: string | null;
  candidateSha: string | null;
  noCodeReason: string | null;
  evidence: readonly EvidenceItem[];
  claimedPaths: readonly string[];
  observedPaths: readonly string[];
  openIssues: readonly string[];
}): string {
  return hashRequest(
    canonicalJson({
      runId: input.runId,
      attempt: input.attempt,
      outcome: input.outcome,
      summary: input.summary,
      baseSha: input.baseSha,
      candidateSha: input.candidateSha,
      noCodeReason: input.noCodeReason,
      evidence: [...input.evidence]
        .map((item) => `${item.artifactId}:${item.kind}:${item.sha256}`)
        .sort(),
      claimedPaths: [...input.claimedPaths].sort(),
      observedPaths: [...input.observedPaths].sort(),
      openIssues: [...input.openIssues].sort(),
    }),
  );
}

// ---------------------------------------------------------------- 读

function toReport(row: ClosureRow): ClosureReport {
  const discrepancy = (row.path_discrepancy ?? {}) as {
    confirmed?: unknown;
    claimedOnly?: unknown;
    observedOnly?: unknown;
  };
  const asStrings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  return {
    id: row.id,
    projectId: row.project_id,
    runId: row.run_id,
    workOrderId: row.work_order_id,
    attempt: row.attempt,
    fence: row.fence,
    workerId: row.worker_id,
    outcome: row.outcome as ClosureOutcome,
    summary: row.summary,
    noCodeReason: row.no_code_reason,
    baseSha: row.base_sha,
    candidateSha: row.candidate_sha,
    bundleArtifactId: row.bundle_artifact_id,
    reportArtifactId: row.report_artifact_id,
    evidence: Array.isArray(row.evidence) ? (row.evidence as EvidenceItem[]) : [],
    verification: (row.verification ?? {}) as Record<string, unknown>,
    implementationSummary:
      row.implementation_summary === null
        ? null
        : ((row.implementation_summary ?? null) as Record<string, unknown> | null),
    claimedPaths: asStrings(row.claimed_paths),
    observedPaths: asStrings(row.observed_paths),
    pathDiscrepancy: {
      confirmed: asStrings(discrepancy.confirmed),
      claimedOnly: asStrings(discrepancy.claimedOnly),
      observedOnly: asStrings(discrepancy.observedOnly),
    },
    openIssues: asStrings(row.open_issues),
    missing: asStrings(row.missing),
    state: row.state as ClosureState,
    exitProofId: row.exit_proof_id,
    exitCode: row.exit_code,
    exitSource: row.exit_source,
    orderStateBefore: row.order_state_before as WorkOrderState,
    orderStateAfter: row.order_state_after as WorkOrderState,
    contentHash: row.content_hash,
    recordedBy: row.recorded_by,
    recordedAt: row.recorded_at.toISOString(),
  };
}

type Reader = Pick<Pool, "query"> | Pick<PoolClient, "query">;

async function readRunRow(reader: Reader, runId: string): Promise<RunRow | null> {
  const result = await reader.query<RunRow>(
    "SELECT id, project_id, work_order_id, state FROM runs WHERE id = $1",
    [runId],
  );
  return result.rows[0] ?? null;
}

async function readClosureByAttempt(
  reader: Reader,
  runId: string,
  attempt: number,
): Promise<ClosureReport | null> {
  const result = await reader.query<ClosureRow>(
    `SELECT ${CLOSURE_COLUMNS} FROM closure_reports WHERE run_id = $1 AND attempt = $2`,
    [runId, attempt],
  );
  const row = result.rows[0];
  return row === undefined ? null : toReport(row);
}

/** 库里最新一条退出证明。结单必须挂在它上面。 */
/**
 * 这一**次尝试**的退出证明。
 *
 * 必须按 `attempt` 过滤：`ORDER BY attempt DESC` 只取最新一条，当 attempt 1
 * 已有 `released` 证明、attempt 2 还没退出时，attempt 2 的结单会拿 attempt 1
 * 的证明去通过「已确认退出」这道门 —— 一次根本没结束的运行就这样结了单。
 */
async function readLatestProof(
  reader: Reader,
  runId: string,
  attempt: number,
): Promise<ProofRow | null> {
  const result = await reader.query<ProofRow>(
    `SELECT id, attempt, job_id, status, exit_code, source, container_id,
            disposition, reason, proof_key
       FROM run_exit_proofs
      WHERE run_id = $1 AND attempt = $2
      ORDER BY recorded_at DESC
      LIMIT 1`,
    [runId, attempt],
  );
  return result.rows[0] ?? null;
}

/**
 * 这条工单上是否已经有比 `runId` 更新的 run。
 *
 * 结单时的处境和退出确认不同：那时本 run 往往已经 `finished`（`confirmStop`
 * 先做），所以「找当前活跃 run」会返回 null，正常结单反而会被误判成迟报。
 *
 * 真正要回答的是「之后有没有人重试派发了新的尝试」。按 `queue_seq` 判断比按
 * 状态判断更贴切：新 run 出现在队列里就说明工单已经翻页了，无论它此刻是
 * queued、running 还是也已经结束。
 */
async function hasNewerRun(
  client: PoolClient,
  projectId: string,
  workOrderId: string,
  runId: string,
): Promise<boolean> {
  const result = await client.query<{ n: string }>(
    `SELECT count(*)::text AS n
       FROM runs newer
      WHERE newer.project_id = $1 AND newer.work_order_id = $2
        AND newer.queue_seq > (SELECT queue_seq FROM runs WHERE id = $3)`,
    [projectId, workOrderId, runId],
  );
  return Number(result.rows[0]?.n ?? "0") > 0;
}

async function readArtifactRows(
  reader: Reader,
  projectId: string,
  artifactIds: readonly string[],
): Promise<Map<string, ArtifactRow>> {
  if (artifactIds.length === 0) return new Map();
  const result = await reader.query<ArtifactRow>(
    `SELECT id, project_id, run_id, work_order_id, kind, sha256,
            byte_size::text AS byte_size, state, storage_key
       FROM artifacts
      WHERE project_id = $1 AND id = ANY($2::uuid[])`,
    [projectId, [...artifactIds]],
  );
  return new Map(result.rows.map((row) => [row.id, row]));
}

/** 单条结单。跨项目一律 404，不泄漏存在性。 */
export async function readClosureReport(
  deps: FinalizeDeps,
  principal: Principal,
  runId: string,
): Promise<ClosureReport | null> {
  assertUuid(runId, "runId");
  const run = await readRunRow(deps.pool, runId);
  if (run === null) return null;
  await requireProjectRole(deps, principal, run.project_id, "workOrder.read");
  const result = await deps.pool.query<ClosureRow>(
    `SELECT ${CLOSURE_COLUMNS}
       FROM closure_reports
      WHERE run_id = $1
      ORDER BY attempt DESC
      LIMIT 1`,
    [runId],
  );
  const row = result.rows[0];
  return row === undefined ? null : toReport(row);
}

/** 工单的结单历史，新的在前。 */
export async function listClosureReports(
  deps: FinalizeDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
  options: ReadClosureOptions = {},
): Promise<readonly ClosureReport[]> {
  assertUuid(projectId, "projectId");
  assertUuid(workOrderId, "workOrderId");
  await requireProjectRole(deps, principal, projectId, "workOrder.read");
  const limit = clampLimit(options.limit);
  if (options.state !== undefined && !(CLOSURE_STATES as readonly string[]).includes(options.state)) {
    throw apiError.validation("state 不是已知的结单状态", {
      field: "state",
      allowed: CLOSURE_STATES,
    });
  }
  const values: unknown[] = [projectId, workOrderId];
  let where = "project_id = $1 AND work_order_id = $2";
  if (options.state !== undefined) {
    values.push(options.state);
    where += ` AND state = $${values.length}`;
  }
  values.push(limit);
  const result = await deps.pool.query<ClosureRow>(
    `SELECT ${CLOSURE_COLUMNS}
       FROM closure_reports
      WHERE ${where}
      ORDER BY recorded_at DESC, attempt DESC
      LIMIT $${values.length}`,
    values,
  );
  return result.rows.map(toReport);
}

/**
 * 给别的模块用的判定：这条工单有没有一份进了审核队列的结单。
 *
 * 不吃 principal、用 reader 双型——RP-V03 的完成门要在一个事务里问这句话。
 */
export async function hasReviewableClosure(reader: Reader, workOrderId: string): Promise<boolean> {
  const result = await reader.query<{ present: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM closure_reports WHERE work_order_id = $1 AND state = 'review'
     ) AS present`,
    [workOrderId],
  );
  return result.rows[0]?.present === true;
}

/** 最新一条进审核队列的结单；没有就 null。 */
export async function latestReviewableClosure(
  reader: Reader,
  projectId: string,
  workOrderId: string,
): Promise<ClosureReport | null> {
  const result = await reader.query<ClosureRow>(
    `SELECT ${CLOSURE_COLUMNS}
       FROM closure_reports
      WHERE project_id = $1 AND work_order_id = $2 AND state = 'review'
      ORDER BY recorded_at DESC
      LIMIT 1`,
    [projectId, workOrderId],
  );
  const row = result.rows[0];
  return row === undefined ? null : toReport(row);
}

function clampLimit(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_CLOSURE_PAGE_SIZE;
  if (!Number.isInteger(raw) || raw < 1) {
    throw apiError.validation("limit 必须是正整数", { field: "limit" });
  }
  return Math.min(raw, MAX_CLOSURE_PAGE_SIZE);
}

// ---------------------------------------------------------------- 写

async function lockProject(client: PoolClient, projectId: string): Promise<void> {
  const result = await client.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [projectId]);
  if (result.rowCount === 0) throw apiError.notFound("项目不存在或无权访问");
}

async function lockRun(client: PoolClient, runId: string): Promise<RunRow> {
  const result = await client.query<RunRow>(
    "SELECT id, project_id, work_order_id, state FROM runs WHERE id = $1 FOR UPDATE",
    [runId],
  );
  const row = result.rows[0];
  if (row === undefined) throw apiError.notFound("运行不存在");
  return row;
}

async function lockOrder(
  client: PoolClient,
  projectId: string,
  workOrderId: string,
): Promise<OrderRow> {
  const result = await client.query<OrderRow>(
    "SELECT state, version FROM work_orders WHERE project_id = $1 AND id = $2 FOR UPDATE",
    [projectId, workOrderId],
  );
  const row = result.rows[0];
  if (row === undefined) throw apiError.notFound("工单不存在");
  return row;
}

function refusal(reason: ClosureRefusal, detail: string, extra: Record<string, unknown> = {}): ApiError {
  const code = reason === "closure-conflict" ? "CONFLICT" : "VALIDATION_FAILED";
  return new ApiError(code, detail, { reason, ...extra });
}

/**
 * 提交一次结单候选。
 *
 * 顺序上刻意把「核对证据」全部放在写之前：任何一种拒绝都不该留下半份工单状态。
 */
export async function finalizeRun(
  deps: FinalizeDeps,
  principal: Principal,
  runId: string,
  input: FinalizeInput,
): Promise<FinalizeOutcome> {
  if (principal.kind !== CLOSURE_REPORTER_KIND) {
    throw apiError.forbidden("只有执行者可以提交结单");
  }
  if (typeof input !== "object" || input === null) {
    throw apiError.validation("请求体必须是一个对象");
  }

  const id = assertUuid(runId, "runId");
  const workerId = nonBlank(input.workerId, "workerId", MAX_WORKER_ID_LENGTH);
  const fence = assertFence(input.fence);
  const outcome = assertOutcome(input.outcome);
  const summary = nonBlank(input.summary, "summary", MAX_CLOSURE_SUMMARY_LENGTH);
  const baseSha = assertSha(input.baseSha, "baseSha");
  const candidateSha = assertSha(input.candidateSha, "candidateSha");
  const noCodeReason = optionalBlank(
    input.noCodeReason,
    "noCodeReason",
    MAX_NO_CODE_REASON_LENGTH,
  );
  const evidence = evidenceList(input.evidence);
  const verification = verificationFact(input.verification);
  const implementation = implementationSummary(input.implementationSummary);
  const claimedPaths = pathList(input.claimedPaths, "claimedPaths");
  const observedPaths = pathList(input.observedPaths, "observedPaths");
  const openIssues = textList(
    input.openIssues,
    "openIssues",
    MAX_CLOSURE_OPEN_ISSUES,
    MAX_CLOSURE_ITEM_LENGTH,
  );
  const missing = textList(input.missing, "missing", MAX_MISSING_ITEMS, MAX_CLOSURE_ITEM_LENGTH);

  // 「没有代码改动」必须给理由，这是库约束之外的第一道门（给出人能读的错误文案）。
  if (baseSha !== null && candidateSha !== null && baseSha === candidateSha && noCodeReason === null) {
    throw refusal(
      "no-code-reason-missing",
      "base 与 candidate 相同表示这次尝试没有产生提交，必须说明为什么没有代码改动",
      { baseSha, candidateSha },
    );
  }

  // 反过来也要拦：有改动却给了「没有代码改动」的理由，是一句自相矛盾的话。
  // 库约束是最后一道门，但让调用方拿到 500 不是好错误。
  if (baseSha !== null && candidateSha !== null && baseSha !== candidateSha && noCodeReason !== null) {
    throw refusal(
      "no-code-reason-redundant",
      "这次尝试确实产生了提交，不应该再说明「没有代码改动」",
      { baseSha, candidateSha },
    );
  }

  const now = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) {
    throw apiError.internal("运行时钟不可用");
  }
  const newId = deps.newId ?? (() => globalThis.crypto.randomUUID());

  const run = await readRunRow(deps.pool, id);
  if (run === null) throw apiError.notFound("运行不存在");

  return withTransaction(deps.pool, async (client) => {
    // 全局锁序：项目 → 工单 → 运行。工单排在运行前面，因为 `stop-confirmation`
    // 与 `reconcile` 都是先锁工单再锁运行；这里反过来会让两个事务互相等对方。
    // 实测过：finalize 持 run 等 order、stop 持 order 等 run，PostgreSQL 直接报
    // `40P01 deadlock_detected`。
    // `run.work_order_id` 来自事务外的那次读，只用来决定锁谁；锁到之后仍然用
    // `lockedRun` 刷新一次，避免中途被改。
    await lockProject(client, run.project_id);
    const order = await lockOrder(client, run.project_id, run.work_order_id);
    const lockedRun = await lockRun(client, id);
    if (lockedRun.work_order_id !== run.work_order_id) {
      // 事务开始前读到的工单和锁到的运行对不上：数据在中间被改了。重来一次比
      // 在错误的工单上继续加锁安全。
      throw apiError.conflict("运行的工单在事务期间发生了变化，请重试");
    }

    // 租约的身份校验：只比 fence 与 worker，不要求租约还活着——
    // 结单本来就是在退出证明之后提交的，那时租约早就释放了。
    const lease = await client.query<{ attempt: number; fence: string; worker_id: string; state: string }>(
      `SELECT attempt, fence, worker_id, state
         FROM run_leases
        WHERE run_id = $1
        ORDER BY attempt DESC
        LIMIT 1`,
      [id],
    );
    const current = lease.rows[0];
    if (current === undefined) {
      throw refusal("exit-proof-missing", "这条运行从来没有被领取过，没有可结单的尝试", { runId: id });
    }
    if (current.fence !== fence || current.worker_id !== workerId) {
      throw new ApiError("CONFLICT", "这份结单不属于当前这次尝试", {
        runId: id,
        reason: "exit-proof-forged",
        attempt: current.attempt,
      });
    }
    const attempt = current.attempt;

    // 幂等：同一 attempt 已有同内容报告就回放。
    const existing = await readClosureByAttempt(client, id, attempt);
    const contentHash = closureContentHash({
      runId: id,
      attempt,
      outcome,
      summary,
      baseSha,
      candidateSha,
      noCodeReason,
      evidence,
      claimedPaths,
      observedPaths,
      openIssues,
    });
    if (existing !== null) {
      if (existing.contentHash !== contentHash) {
        throw refusal(
          "closure-conflict",
          "这一次尝试已经提交过内容不同的结单，不能覆盖",
          { runId: id, attempt, closureId: existing.id },
        );
      }
      return { report: existing, replayed: true, advancedTo: null, slotReleased: false };
    }

    // 退出证明：必须有、必须受信、必须已结账、必须与上报内容一致。
    const proof = await readLatestProof(client, id, attempt);
    if (proof === null) {
      throw refusal("exit-proof-missing", "这条运行没有任何退出证明，结单必须建立在已确认的退出上", {
        runId: id,
      });
    }
    if (!(CLOSURE_TRUSTED_SOURCES as readonly string[]).includes(proof.source)) {
      throw refusal("exit-proof-forged", `退出证明的来源 ${proof.source} 不是受信来源`, {
        runId: id,
        source: proof.source,
      });
    }
    if (proof.disposition !== CLOSURE_REQUIRED_PROOF_DISPOSITION) {
      throw refusal(
        "exit-proof-held",
        "退出证明仍是 held：它只说明我们不知道进程是否结束，不足以结单",
        { runId: id, heldReason: proof.reason },
      );
    }
    if (input.exitProof !== undefined) {
      const claimed = input.exitProof;
      const jobId = nonBlank(claimed.jobId, "exitProof.jobId", 64);
      const mismatched =
        jobId !== proof.job_id ||
        claimed.status !== proof.status ||
        (claimed.exitCode ?? null) !== (proof.exit_code ?? null) ||
        claimed.source !== proof.source;
      if (mismatched) {
        throw refusal("exit-proof-forged", "上报的退出证明与库里记录的不一致", {
          runId: id,
          jobId: proof.job_id,
          status: proof.status,
          exitCode: proof.exit_code,
          source: proof.source,
        });
      }
    }

    // 制品：存在、属于这条 run、ready、哈希与长度都对上。
    const rows = await readArtifactRows(
      client,
      lockedRun.project_id,
      evidence.map((item) => item.artifactId),
    );
    for (const item of evidence) {
      const stored = rows.get(item.artifactId);
      if (stored === undefined) {
        throw refusal("artifact-not-usable", `制品 ${item.artifactId} 不存在`, {
          artifactId: item.artifactId,
        });
      }
      if (stored.state !== ("ready" satisfies ArtifactState)) {
        throw refusal("artifact-not-usable", `制品 ${item.artifactId} 还不是 ready`, {
          artifactId: item.artifactId,
          state: stored.state,
        });
      }
      if (stored.run_id !== null && stored.run_id !== id) {
        throw refusal("artifact-not-usable", `制品 ${item.artifactId} 属于另一条运行`, {
          artifactId: item.artifactId,
          runId: stored.run_id,
        });
      }
      if (stored.work_order_id !== lockedRun.work_order_id) {
        throw refusal("artifact-not-usable", `制品 ${item.artifactId} 属于另一张工单`, {
          artifactId: item.artifactId,
        });
      }
      if (stored.kind !== item.kind) {
        throw refusal("artifact-not-usable", `制品 ${item.artifactId} 的类型是 ${stored.kind}`, {
          artifactId: item.artifactId,
          kind: stored.kind,
        });
      }
      if (stored.sha256 !== item.sha256) {
        throw refusal("artifact-hash-mismatch", `制品 ${item.artifactId} 的摘要与声明不一致`, {
          artifactId: item.artifactId,
          stored: stored.sha256,
          claimed: item.sha256,
        });
      }
      if (item.byteSize !== undefined && Number(stored.byte_size) !== item.byteSize) {
        throw refusal("artifact-hash-mismatch", `制品 ${item.artifactId} 的长度与声明不一致`, {
          artifactId: item.artifactId,
          stored: Number(stored.byte_size),
          claimed: item.byteSize,
        });
      }
    }

    // 产生了新提交就必须带 bundle：审核人要能独立重建那个 SHA。
    // base 与 candidate 相同时没有新提交，自然也没有 bundle 可带。
    const bundleArtifact = evidence.find((item) => item.kind === "bundle") ?? null;
    const producedCommit = candidateSha !== null && candidateSha !== baseSha;
    if (producedCommit && bundleArtifact === null) {
      throw refusal("bundle-missing", "声明了 candidateSha 就必须附上可导入的 bundle 制品", {
        candidateSha,
      });
    }
    const reportArtifact = evidence.find((item) => item.kind === "report") ?? null;

    // 取消意图优先：人在取消途中，晚到的结单只留诊断。
    const cancelIntent = await client.query<{ present: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM run_stop_requests WHERE run_id = $1) AS present`,
      [id],
    );
    const canceling =
      order.state === ("canceling" satisfies WorkOrderState) ||
      cancelIntent.rows[0]?.present === true;

    let nextState: WorkOrderState;
    let closureState: ClosureState;
    let advancedTo: WorkOrderState | null = null;
    let slotReleased = false;

    if (canceling) {
      closureState = "diagnostic";
      nextState = order.state;
    } else if (outcome === "completed") {
      assertTransitionOrExplain(order.state, "submit");
      closureState = "review";
      nextState = "review";
      advancedTo = "review";
      slotReleased = true;
    } else if (outcome === "failed") {
      assertTransitionOrExplain(order.state, "fail");
      closureState = "failed";
      nextState = "failed";
      advancedTo = "failed";
      slotReleased = true;
    } else {
      assertTransitionOrExplain(order.state, "block");
      closureState = "failed";
      nextState = "blocked";
      advancedTo = "blocked";
      slotReleased = true;
    }

    const discrepancy = reconcilePaths(claimedPaths, observedPaths);
    const closureId = newId();

    const inserted = await client.query<ClosureRow>(
      `INSERT INTO closure_reports (
         id, project_id, run_id, work_order_id, attempt, fence, worker_id,
         outcome, summary, no_code_reason, base_sha, candidate_sha,
         bundle_artifact_id, report_artifact_id, evidence, verification,
         implementation_summary, claimed_paths, observed_paths, path_discrepancy,
         open_issues, missing, state, exit_proof_id, exit_code, exit_source,
         order_state_before, order_state_after, content_hash, recorded_by, recorded_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7,
         $8, $9, $10, $11, $12,
         $13, $14, $15::jsonb, $16::jsonb,
         $17::jsonb, $18::jsonb, $19::jsonb, $20::jsonb,
         $21::jsonb, $22::jsonb, $23, $24, $25, $26,
         $27, $28, $29, $30, $31
       )
       RETURNING ${CLOSURE_COLUMNS}`,
      [
        closureId,
        lockedRun.project_id,
        id,
        lockedRun.work_order_id,
        attempt,
        fence,
        workerId,
        outcome,
        summary,
        noCodeReason,
        baseSha,
        candidateSha,
        bundleArtifact?.artifactId ?? null,
        reportArtifact?.artifactId ?? null,
        JSON.stringify(evidence),
        JSON.stringify(verification),
        implementation === null ? null : JSON.stringify(implementation),
        JSON.stringify(claimedPaths),
        JSON.stringify(observedPaths),
        JSON.stringify(discrepancy),
        JSON.stringify(openIssues),
        JSON.stringify(missing),
        closureState,
        proof.id,
        proof.exit_code,
        proof.source,
        order.state,
        nextState,
        contentHash,
        principal.id,
        now,
      ],
    );
    const stored = inserted.rows[0];
    if (stored === undefined) throw apiError.internal("结单报告写入后读不回来");

    // 推进工单。诊断路径一个字段都不动——这正是「没有审核推进」。
    //
    // 推进之前必须确认这条 run 仍是工单当前的 run。迟到的结单（Run 1 已退出、
    // 工单经重试派发了 Run 2 并进入 running）会把正在跑的 Run 2 强行改写为
    // review/failed/blocked。`stop-confirmation` 与 `reconcile` 都做了这项检查，
    // 这里是漏掉的那一处。
    if (advancedTo !== null) {
      const superseded = await hasNewerRun(
        client,
        lockedRun.project_id,
        lockedRun.work_order_id,
        id,
      );
      if (superseded) {
        // 不是当前 run：结单仍然记下来（它是事实），但不推进工单。
        // `advancedTo: null` 就是「什么都没推」，与取消意图已提交时的表达一致。
        return {
          report: toReport(stored as ClosureRow),
          replayed: false,
          advancedTo: null,
          slotReleased: false,
        };
      }
      await client.query(
        `UPDATE work_orders
            SET state = $3, version = version + 1, updated_at = $4
          WHERE project_id = $1 AND id = $2`,
        [lockedRun.project_id, lockedRun.work_order_id, nextState, now],
      );
    }

    // 释放容量：租约置 released，run 推到 finished。
    // 这一步幂等——RP-Q12 往往已经做过，重复执行只是再确认一次。
    if (slotReleased) {
      await client.query(
        `UPDATE run_leases
            SET state = 'released', closed_at = $2
          WHERE run_id = $1 AND state = 'active'`,
        [id, now],
      );
      await client.query(
        `UPDATE runs
            SET state = 'finished'
          WHERE id = $1 AND state IN ('claimed', 'running', 'stopping')`,
        [id],
      );
    }

    await appendProjectEvent(client, {
      projectId: lockedRun.project_id,
      type: RUN_FINALIZED_EVENT,
      resourceId: id,
      version: advancedTo === null ? order.version : order.version + 1,
      summary: {
        closureId,
        runId: id,
        workOrderId: lockedRun.work_order_id,
        attempt,
        outcome,
        closureState,
        candidateSha,
        baseSha,
        evidenceCount: evidence.length,
        missingCount: missing.length,
        claimedOnlyCount: discrepancy.claimedOnly.length,
        observedOnlyCount: discrepancy.observedOnly.length,
        slotReleased,
      },
    });

    return {
      report: toReport(stored),
      replayed: false,
      advancedTo,
      slotReleased,
    };
  });
}

/**
 * 走真正的状态机，而不是在这里再写一遍「running 才能 submit」。
 *
 * 状态机拒绝时把原因带出去：审核人看到 `工单当前处于 review，无法提交结单`
 * 比看到 `CONFLICT` 有用得多。
 */
function assertTransitionOrExplain(from: WorkOrderState, event: WorkOrderEvent): void {
  try {
    assertTransition({ from, event, mode: "agent", actorKind: "system" });
  } catch (error) {
    if (error instanceof IllegalTransitionError) {
      throw new ApiError("CONFLICT", `工单当前处于 ${from}，无法完成结单：${error.reason}`, {
        state: from,
        event,
        transitionReason: error.reason,
      });
    }
    throw error;
  }
}
