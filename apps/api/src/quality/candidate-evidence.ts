import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";

import { apiError, ApiError } from "../http/errors.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { canonicalJson } from "../db/command-receipt.ts";
import { withTransaction } from "../db/pool.ts";
import { requireProjectRole } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";

/**
 * RP-V01 · 校验结单候选的 Git 与制品证据。
 *
 * ## 这份证据为什么长这样
 *
 * 1. **API 不自己跑 Git。** RP-R05 交上来的 `candidateSha` 是执行者说的，
 *    「这个提交真的在受信仓库里、真的能从 base 走到它」只有受信的验证器能回答。
 *    控制面这一层没有 `child_process`，也不该为了校验一件事去 `import` 一个
 *    runner 包——那会让「谁能执行代码」的边界一夜之间消失。所以重建动作是
 *    注入的端口 `CandidateRebuilder`，这个模块只负责「问」和「登记」。
 *
 * 2. **证据只追加，一次结论一行。** 身份是指纹：同样的 closure、同样的候选、
 *    同样的 bundle、同样的路径清单 → 同样的指纹 → 回放。换掉其中任何一项都是
 *    另一条证据，旧的那条留着可查。把「这次为什么通过」的唯一一行覆盖掉，
 *    等于每次复核都从零开始猜。
 *
 * 3. **没有代码改动不是问题，没有解释才是。** 设计单本来就不产出提交。
 *    但那种情况下必须给出理由、并且手上要有替代制品（报告 / 测试输出）——
 *    否则「什么都没做」与「做完没交」在库里长得一模一样。
 *
 * 4. **越界路径一律拒，而不是剔掉。** 有人声明改了 `../../etc/passwd`，
 *    正确的反应是整份证据不通过并留下原因码，不是悄悄把那一条删掉然后
 *    让报告看起来干净。
 *
 * ## 为什么证据落在 project_events 上
 *
 * 本工单的文件写入范围只有这一个模块与它的测试，不包含迁移——也就是说
 * 没有新表可用。时间线 `project_events` 恰好就是本仓库既有的「只追加、
 * 不可改、按项目分序列」的账本（RP-R05 的结单事件已经写在这里，RP-V03
 * 的完成门也读它），把一条校验结论作为事件登记进去，读回时再与 closure
 * 拼起来，语义与新建一张表完全一致：指纹做 `resource_id`，所以同一指纹
 * 只能有一条；`summary` 只放标量，所以不会有「事件里塞了一整份载荷」。
 * 代价是按 closureId 查要过一遍 `summary->>'closureId'`，这是已知的、
 * 可接受的取舍：结单证据的读取频率远低于写入，且永远带着 projectId 分区。
 */

/** 谁能要求校验：与验收签署同一档权限，且必须是人。 */
export const EVIDENCE_PERMISSION = "acceptance.sign" as const;

/** 谁能读：项目内只读即可。审核人要能看到「上一轮为什么没过」。 */
export const EVIDENCE_READ_PERMISSION = "workOrder.read" as const;

/** 证据形状的版本。字段含义变了就 +1，老记录按老含义读。 */
export const CANDIDATE_EVIDENCE_SCHEMA = 1;

/** 结论只有两种：通过，或没通过并留下原因。没有「大概通过」。 */
export const CANDIDATE_STATES = ["verified", "failed"] as const;
export type CandidateState = (typeof CANDIDATE_STATES)[number];

/**
 * 拒绝原因。全部挂在 `details.reason` 上——`ERROR_CODES` 是本仓库对外
 * 错误码的封闭集合，加一个码就是改契约，而这里是「同一种拒绝的不同理由」。
 */
export const CANDIDATE_FAILURES = [
  /** 结单不在审核队列里（诊断 / 失败 / 已被审过）。 */
  "closure-not-reviewable",
  /** 声明完成了代码工作，却没有 candidateSha。 */
  "candidate-missing",
  /** 没有代码改动，也没有给理由。 */
  "no-code-without-evidence",
  /** 有候选提交，却没有 bundle 制品——审核人没法独立重建。 */
  "bundle-missing",
  /** 有候选提交，但声明的 bundle 摘要与库里的行对不上。 */
  "bundle-mismatch",
  /** 引用的制品不是 ready：还在收，或者收坏了。 */
  "artifact-not-usable",
  /** 制品摘要与结单里记的不一致。 */
  "artifact-hash-mismatch",
  /** 制品属于另一个项目——一个项目不能拿别人的字节当自己的证据。 */
  "artifact-cross-project",
  /** 没有装验证器：控制面不知道该怎么重建，就不能假装知道。 */
  "rebuild-unavailable",
  /** 验证器拒绝了这次重建（bundle 打不开、提交不在受信仓库里等）。 */
  "rebuild-refused",
  /** 验证器重建出的候选与登记的不一致。 */
  "rebuild-mismatch",
  /** 证据里出现写范围之外的路径。 */
  "path-out-of-scope",
  /** 校验只能由人发起，服务身份没有「为这次交付签字」的语义。 */
  "not-a-person",
] as const;
export type CandidateFailure = (typeof CANDIDATE_FAILURES)[number];

/** 没有代码改动时，手上必须至少有一种说明性制品。 */
export const EVIDENCE_KINDS_NO_CODE = ["report", "test-output", "log"] as const;

export const MAX_EVIDENCE_NOTE_LENGTH = 500;
export const MAX_PATH_LIST = 500;
export const MAX_PATH_LENGTH = 400;
export const DEFAULT_EVIDENCE_PAGE_SIZE = 20;
export const MAX_EVIDENCE_PAGE_SIZE = 100;

/** 时间线上的证据事件类型。必须带点分层，见 appendProjectEvent 的校验。 */
export const CANDIDATE_EVIDENCE_EVENT = "candidate.evidence_verified";

const SHA_PATTERN = /^[0-9a-f]{40}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------- 输入形状

/** 结单里与证据有关的那几列。读一次，后面的判断都基于它。 */
export interface CandidateClosure {
  closureId: string;
  projectId: string;
  runId: string;
  workOrderId: string;
  attempt: number;
  state: string;
  outcome: string;
  baseSha: string | null;
  candidateSha: string | null;
  noCodeReason: string | null;
  bundleArtifactId: string | null;
  reportArtifactId: string | null;
  packageRevision: number | null;
  evidence: readonly CandidateArtifactRef[];
  claimedPaths: readonly string[];
  observedPaths: readonly string[];
}

export interface CandidateArtifactRef {
  artifactId: string;
  kind: string;
  sha256: string;
}

/** 库里那一行制品。归属、状态、摘要三项都要核。 */
export interface CandidateArtifact {
  artifactId: string;
  projectId: string;
  runId: string | null;
  workOrderId: string;
  kind: string;
  sha256: string;
  byteSize: number;
  state: string;
  storageKey: string;
}

/**
 * 重建一次候选需要的全部输入。
 *
 * `allowedPaths` 为空串表示「整棵工作树」（与 G08 / R05 的写法一致）。
 */
export interface RebuildRequest {
  projectId: string;
  workOrderId: string;
  baseSha: string;
  candidateSha: string;
  bundlePath: string;
  clonePath: string;
  allowedPaths: readonly string[];
}

/**
 * 验证器的回答。
 *
 * `detail` 是给人看的一句话；`refusal` 是机器可读的细分原因。两者都要，
 * 因为「重建失败」在页面上必须能分成「bundle 打不开」和「提交不在仓库里」。
 */
export interface RebuildResult {
  ok: boolean;
  detail: string;
  refusal?: string;
  candidateSha?: string;
  commitCount?: number;
  changeCount?: number;
  paths?: readonly string[];
}

/** 受信重建端口。真实实现是独立进程的验证器，测试里可以给一个假的。 */
export interface CandidateRebuilder {
  rebuild(request: RebuildRequest): Promise<RebuildResult>;
}

export interface VerifyCandidateInput {
  closureId: string;
  /** 允许改动的路径前缀。空数组表示整棵工作树。 */
  allowedPaths?: readonly string[];
  /** 一句人话，解释这次校验为什么现在做。 */
  note?: string;
  commandKey?: string;
}

// ---------------------------------------------------------------- 输出形状

/**
 * 一条不可变的证据引用。
 *
 * 没有 `updatedAt`，也没有「版本」——它不能改。要改就是新建一条。
 */
export interface CandidateEvidenceRecord {
  fingerprint: string;
  schema: number;
  projectId: string;
  workOrderId: string;
  closureId: string;
  runId: string;
  attempt: number;
  state: CandidateState;
  /** 通过时为空；不通过时是机器可读的原因码。 */
  refusal: string | null;
  detail: string | null;
  baseSha: string | null;
  candidateSha: string | null;
  /** 结单当时批准的方案版本，不是包现在的 revision。 */
  packageRevision: number | null;
  bundleArtifactId: string | null;
  bundleSha256: string | null;
  rebuildCommitCount: number | null;
  rebuildChangeCount: number | null;
  pathCount: number;
  pathsSha256: string;
  evidenceCount: number;
  evidenceSha256: string;
  verifierId: string;
  note: string | null;
  verifiedAt: string;
}

export interface CandidateEvidenceDeps {
  pool: Pool;
  services?: Parameters<typeof requireProjectRole>[0]["services"];
  integrations?: Parameters<typeof requireProjectRole>[0]["integrations"];
  /** 受信重建端口。没装就是「不知道该怎么重建」，见 rebuild-unavailable。 */
  rebuilder?: CandidateRebuilder;
  newId?: () => string;
  now?: () => Date;
}

export interface VerifyCandidateOutcome {
  evidence: CandidateEvidenceRecord;
  replayed: boolean;
  /** 201 新建 / 200 回放。 */
  status: 200 | 201;
}

export interface ReadEvidenceOptions {
  limit?: number;
}

export interface CandidateEvidencePage {
  workOrderId: string;
  entries: readonly CandidateEvidenceRecord[];
}

type Reader = Pick<Pool, "query"> | Pick<PoolClient, "query">;

// ---------------------------------------------------------------- 校验器

function assertUuid(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !UUID_PATTERN.test(raw.trim())) {
    throw apiError.validation(`${field} 必须是 UUID`, { field });
  }
  return raw.trim();
}

function optionalNote(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw apiError.validation("note 必须是文本", { field: "note" });
  }
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (trimmed.length > MAX_EVIDENCE_NOTE_LENGTH) {
    throw apiError.validation(`note 最多 ${MAX_EVIDENCE_NOTE_LENGTH} 个字符`, {
      field: "note",
      maxLength: MAX_EVIDENCE_NOTE_LENGTH,
    });
  }
  return trimmed;
}

function isSha(value: unknown): value is string {
  return typeof value === "string" && SHA_PATTERN.test(value);
}

/**
 * 归一化一条路径。与 RP-R08 的 `normaliseClaimedPath` 同规则，但这里多一步：
 * 空串、绝对路径、任何一段是 `..` 都直接抛错而不是丢弃——证据里出现这种
 * 路径本身就是「有人想在写范围上做手脚」的信号。
 */
export function normalisePath(raw: unknown): string {
  if (typeof raw !== "string") {
    throw apiError.validation("路径必须是文本", { field: "paths" });
  }
  let value = raw.trim().replace(/\\/g, "/");
  while (value.startsWith("./")) value = value.slice(2);
  while (value.length > 1 && value.endsWith("/")) value = value.slice(0, -1);

  const bad = (why: string): never => {
    throw apiError.validation(`路径 ${JSON.stringify(raw.slice(0, 80))} ${why}`, {
      field: "paths",
      path: raw.slice(0, MAX_PATH_LENGTH),
      reason: why,
    });
  };

  if (value === "") bad("不能为空");
  if (value.length > MAX_PATH_LENGTH) bad(`超过 ${MAX_PATH_LENGTH} 个字符`);
  if (value.startsWith("/")) bad("不能是绝对路径");
  if (value.startsWith("~")) bad("不能以 ~ 开头");
  if (/^[A-Za-z]:/.test(value)) bad("不能是 Windows 盘符路径");

  const parts = value.split("/");
  for (const part of parts) {
    if (part === "") bad("含有空路径段");
    if (part === "." || part === "..") bad("不能含 . 或 .. 段");
  }
  return value;
}

/** 前缀匹配。空串表示整棵树，与 `apps/runner/src/git/changes.ts` 的 pathInScope 一致。 */
export function pathInScope(path: string, allowedPaths: readonly string[]): boolean {
  if (allowedPaths.length === 0) return true;
  if (allowedPaths.includes("")) return true;
  return allowedPaths.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

export function normaliseAllowedPaths(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw apiError.validation("allowedPaths 必须是数组", { field: "allowedPaths" });
  }
  const out = new Set<string>();
  for (const item of raw) {
    out.add(normalisePath(item));
  }
  return [...out].sort();
}

// ---------------------------------------------------------------- 指纹

function sortedCopy(values: readonly string[]): string[] {
  return [...values].sort();
}

function digest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

/**
 * 证据指纹。
 *
 * 覆盖「这次校验看了什么、看到了什么」，不覆盖「谁在什么时候问的」——
 * 换一个人复核同一份东西，得到的应当是同一条证据。
 */
export function candidateFingerprint(input: {
  projectId: string;
  workOrderId: string;
  closureId: string;
  runId: string;
  attempt: number;
  state: CandidateState;
  baseSha: string | null;
  candidateSha: string | null;
  packageRevision: number | null;
  bundleArtifactId: string | null;
  bundleSha256: string | null;
  paths: readonly string[];
  evidenceSha256: string;
  refusal: string | null;
}): string {
  return digest({
    schema: CANDIDATE_EVIDENCE_SCHEMA,
    projectId: input.projectId,
    workOrderId: input.workOrderId,
    closureId: input.closureId,
    runId: input.runId,
    attempt: input.attempt,
    state: input.state,
    baseSha: input.baseSha,
    candidateSha: input.candidateSha,
    packageRevision: input.packageRevision,
    bundleArtifactId: input.bundleArtifactId,
    bundleSha256: input.bundleSha256,
    paths: sortedCopy(input.paths),
    evidenceSha256: input.evidenceSha256,
    refusal: input.refusal,
  });
}

// ---------------------------------------------------------------- 读

interface ClosureRow {
  id: string;
  project_id: string;
  run_id: string;
  work_order_id: string;
  attempt: number;
  state: string;
  outcome: string;
  base_sha: string | null;
  candidate_sha: string | null;
  no_code_reason: string | null;
  bundle_artifact_id: string | null;
  report_artifact_id: string | null;
  evidence: unknown;
  claimed_paths: unknown;
  observed_paths: unknown;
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

interface EventRow {
  seq: string;
  summary: unknown;
  recorded_at: Date;
}

function asStrings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function toArtifactRef(value: unknown): CandidateArtifactRef[] {
  if (!Array.isArray(value)) return [];
  const out: CandidateArtifactRef[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const artifactId = record.artifactId;
    const kind = record.kind;
    const sha256 = record.sha256;
    if (typeof artifactId !== "string") continue;
    if (typeof kind !== "string") continue;
    if (typeof sha256 !== "string") continue;
    out.push({ artifactId, kind, sha256 });
  }
  return out;
}

async function readClosureRow(
  reader: Reader,
  projectId: string,
  closureId: string,
): Promise<ClosureRow | null> {
  const result = await reader.query<ClosureRow>(
    `SELECT id, project_id, run_id, work_order_id, attempt, state, outcome,
            base_sha, candidate_sha, no_code_reason,
            bundle_artifact_id, report_artifact_id,
            evidence, claimed_paths, observed_paths
       FROM closure_reports
      WHERE id = $1 AND project_id = $2`,
    [closureId, projectId],
  );
  return result.rows[0] ?? null;
}

/**
 * 结单表本身不存包版本，版本在 runs 那一行上（RP-R05 发布时定下的
 * publication_revision）。所以「批准的方案版本」要顺着 run 读回来。
 */
async function readPublicationRevision(reader: Reader, runId: string): Promise<number | null> {
  const result = await reader.query<{ publication_revision: number | null }>(
    "SELECT publication_revision FROM runs WHERE id = $1",
    [runId],
  );
  return result.rows[0]?.publication_revision ?? null;
}

async function readArtifacts(
  reader: Reader,
  projectId: string,
  artifactIds: readonly string[],
): Promise<Map<string, CandidateArtifact>> {
  const unique = [...new Set(artifactIds)];
  if (unique.length === 0) return new Map();
  const result = await reader.query<ArtifactRow>(
    `SELECT id, project_id, run_id, work_order_id, kind, sha256,
            byte_size::text AS byte_size, state, storage_key
       FROM artifacts
      WHERE id = ANY($1::uuid[])`,
    [unique],
  );
  const map = new Map<string, CandidateArtifact>();
  for (const row of result.rows) {
    map.set(row.id, {
      artifactId: row.id,
      projectId: row.project_id,
      runId: row.run_id,
      workOrderId: row.work_order_id,
      kind: row.kind,
      sha256: row.sha256,
      byteSize: Number(row.byte_size),
      state: row.state,
      storageKey: row.storage_key,
    });
  }
  return map;
}

/**
 * 把事件里的 summary 拼回一条证据。
 *
 * `closureId` 与 `paths` 不进 summary（一个是查询键，一个是数组），读回时
 * 从结单那一行补。这样 summary 保持「全是标量」，而证据本身仍然自洽。
 */
function toEvidence(
  projectId: string,
  summary: Record<string, unknown>,
  recordedAt: Date,
): CandidateEvidenceRecord {
  const text = (key: string): string | null => {
    const value = summary[key];
    return typeof value === "string" && value !== "" ? value : null;
  };
  const num = (key: string): number | null => {
    const value = summary[key];
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  };
  return {
    fingerprint: text("fingerprint") ?? "",
    schema: num("schema") ?? CANDIDATE_EVIDENCE_SCHEMA,
    projectId,
    workOrderId: text("workOrderId") ?? "",
    closureId: text("closureId") ?? "",
    runId: text("runId") ?? "",
    attempt: num("attempt") ?? 0,
    state: (text("state") ?? "failed") as CandidateState,
    refusal: text("refusal"),
    detail: text("detail"),
    baseSha: text("baseSha"),
    candidateSha: text("candidateSha"),
    packageRevision: num("packageRevision"),
    bundleArtifactId: text("bundleArtifactId"),
    bundleSha256: text("bundleSha256"),
    rebuildCommitCount: num("rebuildCommitCount"),
    rebuildChangeCount: num("rebuildChangeCount"),
    pathCount: num("pathCount") ?? 0,
    pathsSha256: text("pathsSha256") ?? "",
    evidenceCount: num("evidenceCount") ?? 0,
    evidenceSha256: text("evidenceSha256") ?? "",
    verifierId: text("verifierId") ?? "",
    note: text("note"),
    verifiedAt: recordedAt.toISOString(),
  } satisfies CandidateEvidenceRecord;
}

function summaryOf(row: EventRow): Record<string, unknown> {
  const value = row.summary;
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function readEvidenceByFingerprint(
  reader: Reader,
  projectId: string,
  fingerprint: string,
): Promise<CandidateEvidenceRecord | null> {
  const result = await reader.query<EventRow>(
    `SELECT seq::text AS seq, summary, recorded_at
       FROM project_events
      WHERE project_id = $1 AND type = $2 AND resource_id = $3
      ORDER BY seq ASC
      LIMIT 1`,
    [projectId, CANDIDATE_EVIDENCE_EVENT, fingerprint],
  );
  const row = result.rows[0];
  return row === undefined ? null : toEvidence(projectId, summaryOf(row), row.recorded_at);
}

/** 某份结单最新一条证据。没有就是 null。 */
export async function readCandidateEvidence(
  deps: CandidateEvidenceDeps,
  principal: Principal,
  projectId: string,
  closureId: string,
): Promise<CandidateEvidenceRecord | null> {
  const project = assertUuid(projectId, "projectId");
  const closure = assertUuid(closureId, "closureId");
  await requireProjectRole(deps, principal, project, EVIDENCE_READ_PERMISSION);
  const result = await deps.pool.query<EventRow>(
    `SELECT seq::text AS seq, summary, recorded_at
       FROM project_events
      WHERE project_id = $1
        AND type = $2
        AND summary->>'closureId' = $3
      ORDER BY seq DESC
      LIMIT 1`,
    [project, CANDIDATE_EVIDENCE_EVENT, closure],
  );
  const row = result.rows[0];
  return row === undefined ? null : toEvidence(project, summaryOf(row), row.recorded_at);
}

/** 一张工单的全部证据，新的在前。 */
export async function listCandidateEvidence(
  deps: CandidateEvidenceDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
  options: ReadEvidenceOptions = {},
): Promise<CandidateEvidencePage> {
  const project = assertUuid(projectId, "projectId");
  const order = assertUuid(workOrderId, "workOrderId");
  await requireProjectRole(deps, principal, project, EVIDENCE_READ_PERMISSION);
  const limit = clampLimit(options.limit);
  const result = await deps.pool.query<EventRow>(
    `SELECT seq::text AS seq, summary, recorded_at
       FROM project_events
      WHERE project_id = $1
        AND type = $2
        AND summary->>'workOrderId' = $3
      ORDER BY seq DESC
      LIMIT $4`,
    [project, CANDIDATE_EVIDENCE_EVENT, order, limit],
  );
  return {
    workOrderId: order,
    entries: result.rows.map((row) => toEvidence(project, summaryOf(row), row.recorded_at)),
  };
}

/**
 * 给别的模块用的判定：这张工单有没有一条「通过了」的候选证据。
 *
 * 不吃 principal、用 reader 双型——RP-V03 的完成门要在一个事务里问这句话。
 */
export async function hasVerifiedCandidate(reader: Reader, workOrderId: string): Promise<boolean> {
  const result = await reader.query<{ present: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM project_events
        WHERE type = $1
          AND summary->>'workOrderId' = $2
          AND summary->>'state' = 'verified'
     ) AS present`,
    [CANDIDATE_EVIDENCE_EVENT, workOrderId],
  );
  return result.rows[0]?.present === true;
}

/** 最新一条通过的候选证据；没有就 null。 */
export async function latestVerifiedCandidate(
  reader: Reader,
  projectId: string,
  workOrderId: string,
): Promise<CandidateEvidenceRecord | null> {
  const result = await reader.query<EventRow>(
    `SELECT seq::text AS seq, summary, recorded_at
       FROM project_events
      WHERE project_id = $1
        AND type = $2
        AND summary->>'workOrderId' = $3
        AND summary->>'state' = 'verified'
      ORDER BY seq DESC
      LIMIT 1`,
    [projectId, CANDIDATE_EVIDENCE_EVENT, workOrderId],
  );
  const row = result.rows[0];
  return row === undefined ? null : toEvidence(projectId, summaryOf(row), row.recorded_at);
}

function clampLimit(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_EVIDENCE_PAGE_SIZE;
  if (!Number.isInteger(raw) || raw < 1) {
    throw apiError.validation("limit 必须是正整数", { field: "limit" });
  }
  return Math.min(raw, MAX_EVIDENCE_PAGE_SIZE);
}

// ---------------------------------------------------------------- 判定

/** 结单是否在审核队列里。诊断与失败都不该再被「校验通过」。 */
export function closureIsReviewable(state: string): boolean {
  return state === "review";
}

/**
 * 一次通过还是没通过。
 *
 * 这个函数把「校验」拆成两步答案：先问「这份结单本身说得通吗」（没有代码
 * 改动有没有理由、有没有替代制品），再问「验证器重建出来的是不是它」。
 * 前一步失败不需要调用验证器——连候选都不存在，去重建什么也说不出来。
 */
export interface EvidenceJudgement {
  state: CandidateState;
  refusal: CandidateFailure | null;
  detail: string | null;
}

export function judgeEvidence(input: {
  closureState: string;
  baseSha: string | null;
  candidateSha: string | null;
  noCodeReason: string | null;
  evidenceKinds: readonly string[];
  hasRebuilder: boolean;
  rebuild: RebuildResult | null;
}): EvidenceJudgement {
  if (!closureIsReviewable(input.closureState)) {
    return {
      state: "failed",
      refusal: "closure-not-reviewable",
      detail: `结单当前是 ${input.closureState}，只有 review 的结单需要候选证据`,
    };
  }

  const noCode = input.baseSha !== null && input.baseSha === input.candidateSha;
  if (noCode) {
    if (input.noCodeReason === null || input.noCodeReason.trim() === "") {
      return {
        state: "failed",
        refusal: "no-code-without-evidence",
        detail: "结单没有代码改动，也没有说明为什么",
      };
    }
    const supporting = input.evidenceKinds.filter((kind) =>
      (EVIDENCE_KINDS_NO_CODE as readonly string[]).includes(kind),
    );
    if (supporting.length === 0) {
      return {
        state: "failed",
        refusal: "no-code-without-evidence",
        detail: `没有代码改动时必须附至少一份 ${EVIDENCE_KINDS_NO_CODE.join(" / ")} 制品`,
      };
    }
    return { state: "verified", refusal: null, detail: null };
  }

  if (input.candidateSha === null || !isSha(input.candidateSha)) {
    return {
      state: "failed",
      refusal: "candidate-missing",
      detail: "结单声称完成了代码工作，却没有给出合法的候选提交号",
    };
  }

  if (!input.hasRebuilder) {
    return {
      state: "failed",
      refusal: "rebuild-unavailable",
      detail: "控制面没有接入受信验证器，无法重建候选提交",
    };
  }

  const rebuild = input.rebuild;
  if (rebuild === null) {
    return { state: "failed", refusal: "rebuild-refused", detail: "验证器没有给出结果" };
  }
  if (!rebuild.ok) {
    return {
      state: "failed",
      refusal: "rebuild-refused",
      detail: `验证器拒绝重建：${rebuild.detail}`,
    };
  }
  if (rebuild.candidateSha !== undefined && rebuild.candidateSha !== input.candidateSha) {
    return {
      state: "failed",
      refusal: "rebuild-mismatch",
      detail: `验证器重建出 ${rebuild.candidateSha}，与登记的 ${input.candidateSha} 不一致`,
    };
  }
  return { state: "verified", refusal: null, detail: null };
}

// ---------------------------------------------------------------- 写

function failure(
  reason: CandidateFailure,
  message: string,
  extra: Record<string, unknown> = {},
): ApiError {
  const code =
    reason === "closure-not-reviewable" || reason === "bundle-missing" || reason === "bundle-mismatch"
      ? "CONFLICT"
      : reason === "not-a-person"
        ? "FORBIDDEN"
        : reason === "rebuild-unavailable"
          ? "DEPENDENCY_NOT_READY"
          : reason === "artifact-cross-project"
            ? "FORBIDDEN"
            : "VALIDATION_FAILED";
  return new ApiError(code, message, { reason, ...extra });
}

async function lockProject(client: PoolClient, projectId: string): Promise<void> {
  const result = await client.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [
    projectId,
  ]);
  if (result.rowCount === 0) throw apiError.notFound("项目不存在或无权访问");
}

/**
 * 校验一份结单候选，登记一条不可变的证据。
 *
 * 顺序：锁定项目行（时间线序号与「同一指纹只一条」都靠它串行化）→ 读结单 →
 * 先做不需要验证器的判断 → 需要时调验证器 → 算指纹 → 已有就回放，没有才写。
 * 验证器调用在**事务之外**：重建一次候选是几十秒的磁盘活，把它放进持着项目
 * 行锁的事务里，整个项目的写入都会排队等它。
 */
export async function verifyCandidateEvidence(
  deps: CandidateEvidenceDeps,
  principal: Principal,
  projectId: string,
  input: VerifyCandidateInput,
): Promise<VerifyCandidateOutcome> {
  if (principal.kind !== "human") {
    throw failure("not-a-person", "只有人能要求校验交付候选", { kind: principal.kind });
  }
  const project = assertUuid(projectId, "projectId");
  if (typeof input !== "object" || input === null) {
    throw apiError.validation("请求体必须是一个对象");
  }
  const closureId = assertUuid(input.closureId, "closureId");
  const allowedPaths = normaliseAllowedPaths(input.allowedPaths);
  const note = optionalNote(input.note);

  await requireProjectRole(deps, principal, project, EVIDENCE_PERMISSION);

  const now = deps.now ?? (() => new Date());
  const stamp = now();
  if (Number.isNaN(stamp.getTime())) throw apiError.internal("系统时钟不可用");

  const closureRow = await readClosureRow(deps.pool, project, closureId);
  if (closureRow === null) throw apiError.notFound("结单不存在或无权访问");
  const packageRevision = await readPublicationRevision(deps.pool, closureRow.run_id);

  const refs = toArtifactRef(closureRow.evidence);
  const artifactIds: string[] = refs.map((ref) => ref.artifactId);
  if (closureRow.bundle_artifact_id !== null) artifactIds.push(closureRow.bundle_artifact_id);
  if (closureRow.report_artifact_id !== null) artifactIds.push(closureRow.report_artifact_id);
  const artifacts = await readArtifacts(deps.pool, project, artifactIds);

  // 归属与状态先核：跨项目或未 ready 的字节，连当证据的资格都没有。
  for (const artifactId of new Set(artifactIds)) {
    const row = artifacts.get(artifactId);
    if (row === undefined) {
      throw failure("artifact-not-usable", `引用的制品 ${artifactId} 不存在`, { artifactId });
    }
    if (row.projectId !== project) {
      throw failure("artifact-cross-project", `制品 ${artifactId} 属于另一个项目`, {
        artifactId,
        artifactProjectId: row.projectId,
      });
    }
    if (row.state !== "ready") {
      throw failure("artifact-not-usable", `制品 ${artifactId} 当前是 ${row.state}`, {
        artifactId,
        state: row.state,
      });
    }
  }
  for (const ref of refs) {
    const row = artifacts.get(ref.artifactId);
    if (row !== undefined && row.sha256 !== ref.sha256) {
      throw failure("artifact-hash-mismatch", `制品 ${ref.artifactId} 的摘要与结单记录不一致`, {
        artifactId: ref.artifactId,
        declaredSha256: ref.sha256,
        storedSha256: row.sha256,
      });
    }
  }

  const baseSha = isSha(closureRow.base_sha) ? closureRow.base_sha : null;
  const candidateSha = isSha(closureRow.candidate_sha) ? closureRow.candidate_sha : null;
  const noCode = baseSha !== null && baseSha === candidateSha;

  let bundleSha256: string | null = null;
  let bundlePath = "";
  if (!noCode && candidateSha !== null) {
    if (closureRow.bundle_artifact_id === null) {
      throw failure("bundle-missing", "结单有候选提交却没有附 bundle，审核人无法独立重建", {
        candidateSha,
      });
    }
    const bundle = artifacts.get(closureRow.bundle_artifact_id);
    if (bundle === undefined) {
      throw failure("bundle-missing", "结单引用的 bundle 制品已不存在", {
        artifactId: closureRow.bundle_artifact_id,
      });
    }
    bundleSha256 = bundle.sha256;
    bundlePath = bundle.storageKey;
  }

  // 路径检查在调验证器之前：越界路径与「能不能重建」无关，先拒掉省一次重启。
  // 声明里出现一条根本归一不了的路径（绝对路径、`..`、盘符），整份拒收。
  // 悄悄剔掉它会让报告看起来干净，而这个模块存在的意义恰恰是「不干净就说」。
  const declaredRaw = [
    ...asStrings(closureRow.observed_paths),
    ...asStrings(closureRow.claimed_paths),
  ];
  const declaredPaths: string[] = [];
  for (const raw of declaredRaw) {
    try {
      declaredPaths.push(normalisePath(raw));
    } catch {
      throw failure("path-out-of-scope", `结单里有一条无法归一的路径：${raw.slice(0, 80)}`, {
        path: raw.slice(0, MAX_PATH_LENGTH),
      });
    }
  }
  if (declaredPaths.length > MAX_PATH_LIST) {
    throw apiError.validation(`路径清单最多 ${MAX_PATH_LIST} 条`, {
      field: "paths",
      count: declaredPaths.length,
    });
  }
  const escaped = [...new Set(declaredPaths)].filter((path) => !pathInScope(path, allowedPaths));
  if (escaped.length > 0) {
    throw failure("path-out-of-scope", `证据里有 ${escaped.length} 条路径不在允许范围内`, {
      paths: escaped.slice(0, 20),
      allowedPaths,
    });
  }

  let rebuild: RebuildResult | null = null;
  let rebuiltPaths: string[] = [];
  const needsRebuild = !noCode && candidateSha !== null;
  if (needsRebuild && deps.rebuilder !== undefined && baseSha !== null) {
    rebuild = await deps.rebuilder.rebuild({
      projectId: project,
      workOrderId: closureRow.work_order_id,
      baseSha,
      candidateSha,
      bundlePath,
      clonePath: `${project}/${closureRow.work_order_id}/${closureRow.attempt}`,
      allowedPaths,
    });
    if (rebuild.ok && Array.isArray(rebuild.paths)) {
      rebuiltPaths = rebuild.paths.map((raw) => {
        try {
          return normalisePath(raw);
        } catch {
          throw failure("path-out-of-scope", "验证器回报的变更路径里有非法项", { path: raw });
        }
      });
      const outOfScope = rebuiltPaths.filter((path) => !pathInScope(path, allowedPaths));
      if (outOfScope.length > 0) {
        throw failure("path-out-of-scope", `验证器发现 ${outOfScope.length} 条越界改动`, {
          paths: outOfScope.slice(0, 20),
          allowedPaths,
        });
      }
    }
  }

  // 「有没有替代制品」要连 report_artifact_id 一起看：它是 R05 单独记的那一列，
  // 不保证同时出现在 evidence 数组里。
  const evidenceKinds = [
    ...new Set(
      [...refs.map((ref) => ref.kind)]
        .concat(closureRow.report_artifact_id === null ? [] : [artifacts.get(closureRow.report_artifact_id)?.kind ?? ""])
        .filter((kind) => kind !== ""),
    ),
  ];
  const judgement = judgeEvidence({
    closureState: closureRow.state,
    baseSha,
    candidateSha,
    noCodeReason: closureRow.no_code_reason,
    evidenceKinds,
    hasRebuilder: deps.rebuilder !== undefined,
    rebuild,
  });

  const paths = [...new Set([...declaredPaths, ...rebuiltPaths])].sort();
  const evidenceRefs = [...refs]
    .map((ref) => `${ref.artifactId}:${ref.kind}:${ref.sha256}`)
    .sort();
  const evidenceSha256 = digest(evidenceRefs);
  const fingerprint = candidateFingerprint({
    projectId: project,
    workOrderId: closureRow.work_order_id,
    closureId,
    runId: closureRow.run_id,
    attempt: closureRow.attempt,
    state: judgement.state,
    baseSha,
    candidateSha,
    packageRevision,
    bundleArtifactId: closureRow.bundle_artifact_id,
    bundleSha256,
    paths,
    evidenceSha256,
    refusal: judgement.refusal,
  });

  const summary: Record<string, string | number | boolean | null> = {
    schema: CANDIDATE_EVIDENCE_SCHEMA,
    fingerprint,
    closureId,
    runId: closureRow.run_id,
    workOrderId: closureRow.work_order_id,
    attempt: closureRow.attempt,
    state: judgement.state,
    refusal: judgement.refusal,
    detail: judgement.detail,
    baseSha,
    candidateSha,
    packageRevision,
    bundleArtifactId: closureRow.bundle_artifact_id,
    bundleSha256,
    rebuildCommitCount: rebuild?.ok === true ? (rebuild.commitCount ?? null) : null,
    rebuildChangeCount: rebuild?.ok === true ? (rebuild.changeCount ?? 0) : null,
    pathCount: paths.length,
    pathsSha256: digest(paths),
    evidenceCount: evidenceRefs.length,
    evidenceSha256,
    verifierId: `human:${principal.id}`,
    note,
  };

  return withTransaction(deps.pool, async (client) => {
    await lockProject(client, project);

    const existing = await readEvidenceByFingerprint(client, project, fingerprint);
    if (existing !== null) {
      return { evidence: existing, replayed: true, status: 200 as const };
    }

    await appendProjectEvent(client, {
      projectId: project,
      type: CANDIDATE_EVIDENCE_EVENT,
      resourceId: fingerprint,
      version: Math.max(1, closureRow.attempt),
      summary,
    });

    const written = await readEvidenceByFingerprint(client, project, fingerprint);
    if (written === null) throw apiError.internal("登记后的证据读不回来");

    return { evidence: written, replayed: false, status: 201 as const };
  });
}

/** 只读的诊断入口：给测试与运维看一条证据长什么样。 */
export function describeEvidence(record: CandidateEvidenceRecord): string {
  if (record.state === "verified") {
    const commit = record.candidateSha === null ? "无代码改动" : record.candidateSha.slice(0, 12);
    return `候选证据 ${record.fingerprint.slice(0, 12)} 通过（${commit}，${record.pathCount} 条路径）`;
  }
  return `候选证据 ${record.fingerprint.slice(0, 12)} 未通过：${record.refusal ?? "unknown"}——${
    record.detail ?? ""
  }`;
}

/** SHA-256 小工具，导出给测试核对指纹覆盖范围。 */
export function sha256OfBytes(payload: Uint8Array | string): string {
  return createHash("sha256").update(payload).digest("hex");
}
