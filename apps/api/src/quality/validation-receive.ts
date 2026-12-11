/**
 * 登记固定候选的测试记录。
 *
 * 一份测试记录回答的是：**这个固定的候选，按当时那套规则，逐条标准各自过了没有**。
 * 它不回答「这个候选能不能集成」（RP-V05），也不回答「工单做完没有」（RP-V03）。
 *
 * 四条规则决定了这个模块的形状：
 *
 * 1. **候选是被钉住的，不是被声称的。** 上报方说「我验的是 c2」。控制面不接受这句话，
 *    它去查这条 run 的结单候选（RP-R05 的 `closure_reports.candidate_sha`）——
 *    对不上就是另一次验证，不能借用这一行的身份。换提交不需要恶意：重跑一次很常见，
 *    而「同一个 testRunId 覆盖了两次不同的验证」是审计时永远查不回来的那种损失。
 *
 * 2. **同一份记录送两次是回放，不是第二行。** 身份是 `(run_id, test_run_id)`。
 *    键相同、内容相同 → 返回原记录并标 `replayed`；键相同、内容不同 → 409。
 *    静默保留先到的那条会让「这台机器到底跑出了什么」变得不可知。
 *
 * 3. **通过与否是算出来的。** 状态由调用方给出的证据（退出码、超时标志、逐条断言、
 *    必选清单）反推，并且与 RP-V02 的 `judgeVerification` 用同一套规则：这里不接受
 *    「我自己觉得通过了」。库层另有一套影子约束（075），挡的是绕过本模块的写入。
 *
 * 4. **失败记录同样是资产。** 红的那条照写：它是 RP-W13 替代工单的依据，也是
 *    「这个候选被拒过几次」的唯一证据。所以没有任何「只保留最新一次」的逻辑。
 *
 * 本模块不做的事：
 *  - 不跑测试。跑测试是 RP-V02 的事，结果怎么来的这里不问，只问「它能不能自洽」。
 *  - 不推进工单。登记一份测试记录不是状态迁移，V03 decides。
 *  - 不判定验证器可信度以外的权限。服务身份与项目授权由网关层负责。
 */

import { createHash } from "node:crypto";

import type { Pool, PoolClient } from "pg";

import type { Principal } from "../auth/principal.ts";
import { requireProjectRole } from "../auth/project-guard.ts";
import type { ProjectGuardDeps } from "../auth/project-guard.ts";
import { withTransaction } from "../db/pool.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { ApiError, apiError } from "../http/errors.ts";
import {
  ASSERTION_OUTCOMES,
  MAX_ASSERTIONS,
  MAX_ASSERTION_ID_LENGTH,
  MAX_DURATION_MS,
  VERIFICATION_REFUSALS,
  VERIFICATION_STATUSES,
  assertVerificationRecord,
  judgeVerification,
  normaliseAssertionId,
  profileFingerprint,
  uncoveredAssertions,
  type AssertionOutcome,
  type AssertionResult,
  type RepositoryCheck,
  type VerificationProfile,
  type VerificationRecord,
  type VerificationRefusal,
  type VerificationStatus,
} from "@rotaryphone/contracts/quality/verification-result";

/* ================================================================== */
/* 词表与常量                                                          */
/* ================================================================== */

/** 只有 Runner 身份有验证能力，也就只有它能报。 */
export const VALIDATION_REPORTER_KIND = "runner";

/** 与 075 的 `run_validation_runs_status_known` 同一套词。 */
export const VALIDATION_STATUSES = VERIFICATION_STATUSES;
export type ValidationStatus = VerificationStatus;

/** 逐条断言的三值，同样与库约束一致。 */
export const VALIDATION_ASSERTION_OUTCOMES = ASSERTION_OUTCOMES;

/** 拒绝登记的原因码。与 075 的 `refusal` 列同一套词，另加几个「登记层面」的。 */
export const VALIDATION_REJECTIONS = [
  "run-not-found",
  "candidate-missing",
  "candidate-mismatch",
  "profile-missing",
  "profile-mismatch",
  "assertions-incomplete",
  "verdict-inconsistent",
  "evidence-unusable",
  "validation-conflict",
  "window-inconsistent",
] as const;
export type ValidationRejection = (typeof VALIDATION_REJECTIONS)[number];

/** 登记成功时发出的时间线事件。 */
export const RUN_VALIDATION_EVENT = "run.validation_recorded";

/** 同一份记录允许的时钟偏差：验证机与数据库之间有 NTP 抖动，别把抖动当伪造。 */
export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

export const MAX_TEST_RUN_ID_LENGTH = 200;
export const MAX_WORKER_ID_LENGTH = 200;
export const MAX_EVIDENCE_ITEMS = 50;
export const MAX_NOTE_LENGTH = 500;
export const MAX_REFUSAL_DETAIL_LENGTH = 500;
export const MAX_ARGV_ITEMS = 64;
export const MAX_ARG_LENGTH = 4096;
export const DEFAULT_VALIDATION_PAGE_SIZE = 20;
export const MAX_VALIDATION_PAGE_SIZE = 100;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const TEST_RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

/* ================================================================== */
/* 类型                                                                */
/* ================================================================== */

/** 证据项：制品引用 + 摘要。写入前逐个核过 ready 与归属。 */
export interface ValidationEvidenceItem {
  readonly artifactId: string;
  readonly kind: string;
  readonly sha256: string;
  readonly byteSize?: number;
}

/** 上报的正文。字段名与 `VerificationRecord` 对齐，少掉服务端自己算的那些。 */
export interface RecordValidationInput {
  readonly testRunId: string;
  readonly workerId: string;
  readonly fence?: string | number | null;
  readonly candidateSha: string;
  readonly baseSha?: string | null;
  readonly profileRev: number;
  readonly profileDigest?: string | null;
  readonly status?: ValidationStatus | null;
  readonly argv: readonly string[];
  readonly exitCode: number | null;
  readonly timedOut?: boolean;
  readonly begunAt: string;
  readonly endedAt: string;
  readonly durationMs?: number | null;
  readonly assertions: readonly AssertionResult[];
  readonly evidence?: readonly ValidationEvidenceItem[];
  readonly logArtifactId?: string | null;
  readonly logSha256?: string | null;
  readonly logBytes?: number | null;
  readonly repositoryCheck?: RepositoryCheck | null;
  readonly refusal?: VerificationRefusal | null;
  readonly refusalDetail?: string | null;
  readonly note?: string | null;
}

/** 落库之后的记录。 */
export interface ValidationRecord {
  readonly id: string;
  readonly projectId: string;
  readonly runId: string;
  readonly workOrderId: string;
  readonly attempt: number;
  readonly testRunId: string;
  readonly workerId: string;
  readonly fence: string | null;
  readonly candidateSha: string;
  readonly baseSha: string | null;
  readonly profileRev: number;
  readonly profileDigest: string;
  readonly imageDigest: string;
  readonly suiteDigest: string;
  readonly trustedEntry: string;
  readonly argv: readonly string[];
  readonly status: ValidationStatus;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly begunAt: string;
  readonly endedAt: string;
  readonly durationMs: number;
  readonly assertionTotal: number;
  readonly assertionPassed: number;
  readonly assertionFailed: number;
  readonly assertionMissing: number;
  readonly uncovered: readonly string[];
  readonly assertions: readonly AssertionResult[];
  readonly logArtifactId: string | null;
  readonly logSha256: string | null;
  readonly logBytes: number | null;
  readonly evidence: readonly ValidationEvidenceItem[];
  readonly repositoryCheck: RepositoryCheck | null;
  readonly refusal: VerificationRefusal | null;
  readonly refusalDetail: string | null;
  readonly note: string | null;
  readonly recordedBy: string;
  readonly recordedAt: string;
}

export interface RecordValidationOutcome {
  readonly validation: ValidationRecord;
  readonly replayed: boolean;
  /** 给 RP-V03 的一句话：这条记录有没有资格推进工单。 */
  readonly gatesClosure: boolean;
}

export interface ValidationDeps extends ProjectGuardDeps {
  newId?: () => string;
  now?: () => Date;
}

export interface ReadValidationOptions {
  readonly runId?: string;
  readonly candidateSha?: string;
  readonly limit?: number;
}

/** 给别的模块用的只读探针（不吃 principal）。 */
export type ValidationReader = Pick<Pool, "query"> | Pick<PoolClient, "query">;

export interface LatestValidation {
  readonly validationId: string;
  readonly candidateSha: string;
  readonly status: ValidationStatus;
  readonly testRunId: string;
  readonly recordedAt: string;
  readonly profileRev: number;
}

/* ================================================================== */
/* 校验                                                                */
/* ================================================================== */

function assertUuid(raw: unknown, field: string): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!UUID_PATTERN.test(value)) {
    throw apiError.validation("必须是 UUID", { field });
  }
  return value;
}

function nonBlank(raw: unknown, field: string, max: number): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (value === "") {
    throw apiError.validation("不能为空", { field });
  }
  if (value.length > max) {
    throw apiError.validation(`最多 ${max} 个字符`, { field, length: value.length });
  }
  return value;
}

function optionalBlank(raw: unknown, field: string, max: number): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw apiError.validation("必须是字符串或 null", { field });
  }
  const value = raw.trim();
  if (value === "") return null;
  if (value.length > max) {
    throw apiError.validation(`最多 ${max} 个字符`, { field, length: value.length });
  }
  return value;
}

function assertSha(raw: unknown, field: string, required: false): string | null;
function assertSha(raw: unknown, field: string, required: true): string;
function assertSha(raw: unknown, field: string, required: boolean): string | null {
  if (raw === undefined || raw === null) {
    if (required) throw apiError.validation("不能为空", { field });
    return null;
  }
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!SHA_PATTERN.test(value)) {
    throw apiError.validation("必须是 40 或 64 位小写十六进制提交号", { field });
  }
  return value;
}

function assertTestRunId(raw: unknown): string {
  const value = nonBlank(raw, "testRunId", MAX_TEST_RUN_ID_LENGTH);
  if (!TEST_RUN_ID_PATTERN.test(value)) {
    throw apiError.validation("只能由字母、数字、点、下划线和连字符组成，且以字母或数字开头", {
      field: "testRunId",
    });
  }
  return value;
}

function assertStatus(raw: unknown): ValidationStatus {
  if (typeof raw !== "string" || !(VALIDATION_STATUSES as readonly string[]).includes(raw)) {
    throw apiError.validation("不是已知的验证状态", {
      field: "status",
      allowed: VALIDATION_STATUSES,
    });
  }
  return raw as ValidationStatus;
}

function assertRefusal(raw: unknown): VerificationRefusal | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string" || !(VERIFICATION_REFUSALS as readonly string[]).includes(raw)) {
    throw apiError.validation("不是已知的拒绝原因码", {
      field: "refusal",
      allowed: VERIFICATION_REFUSALS,
    });
  }
  return raw as VerificationRefusal;
}

function assertArgv(raw: unknown): readonly string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw apiError.validation("必须是一条非空命令", { field: "argv" });
  }
  if (raw.length > MAX_ARGV_ITEMS) {
    throw apiError.validation(`最多 ${MAX_ARGV_ITEMS} 段`, { field: "argv" });
  }
  return raw.map((item, index) => {
    if (typeof item !== "string") {
      throw apiError.validation("每一段都必须是字符串", { field: `argv[${index}]` });
    }
    if (item.includes("\u0000")) {
      throw apiError.validation("不能包含 NUL 字符", { field: `argv[${index}]` });
    }
    if (item.length > MAX_ARG_LENGTH) {
      throw apiError.validation(`最多 ${MAX_ARG_LENGTH} 个字符`, { field: `argv[${index}]` });
    }
    return item;
  });
}

function assertInstant(raw: unknown, field: string): Date {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation("必须是 ISO 时间戳", { field });
  }
  const value = new Date(raw);
  if (Number.isNaN(value.getTime())) {
    throw apiError.validation("必须是 ISO 时间戳", { field });
  }
  return value;
}

function assertAssertions(raw: unknown): readonly AssertionResult[] {
  if (!Array.isArray(raw)) {
    throw apiError.validation("必须是数组", { field: "assertions" });
  }
  if (raw.length > MAX_ASSERTIONS) {
    throw apiError.validation(`最多 ${MAX_ASSERTIONS} 条`, { field: "assertions" });
  }
  const seen = new Set<string>();
  const out: AssertionResult[] = [];
  raw.forEach((item, index) => {
    if (typeof item !== "object" || item === null) {
      throw apiError.validation("必须是对象", { field: `assertions[${index}]` });
    }
    const record = item as Record<string, unknown>;
    const id = normaliseAssertionId(record["id"]);
    if (id === null || id.length > MAX_ASSERTION_ID_LENGTH) {
      throw apiError.validation("标准 id 不是合法标识", { field: `assertions[${index}].id` });
    }
    if (seen.has(id)) {
      // 同一个标准两个结论时，读的人只能靠猜——猜错的代价是「红的说成绿的」。
      throw apiError.validation("同一个标准出现了两次结论", { field: `assertions[${index}].id` });
    }
    seen.add(id);
    const outcome = record["outcome"];
    if (typeof outcome !== "string" || !(ASSERTION_OUTCOMES as readonly string[]).includes(outcome)) {
      throw apiError.validation("不是已知的断言结论", {
        field: `assertions[${index}].outcome`,
        allowed: ASSERTION_OUTCOMES,
      });
    }
    const detail = optionalBlank(record["detail"], `assertions[${index}].detail`, 500);
    out.push(detail === null ? { id, outcome: outcome as AssertionOutcome } : { id, outcome: outcome as AssertionOutcome, detail });
  });
  return out;
}

function assertEvidence(raw: unknown): readonly ValidationEvidenceItem[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw apiError.validation("必须是数组", { field: "evidence" });
  }
  if (raw.length > MAX_EVIDENCE_ITEMS) {
    throw apiError.validation(`最多 ${MAX_EVIDENCE_ITEMS} 项`, { field: "evidence" });
  }
  return raw.map((item, index) => {
    if (typeof item !== "object" || item === null) {
      throw apiError.validation("必须是对象", { field: `evidence[${index}]` });
    }
    const record = item as Record<string, unknown>;
    const artifactId = assertUuid(record["artifactId"], `evidence[${index}].artifactId`);
    const kind = nonBlank(record["kind"], `evidence[${index}].kind`, 40);
    const raw256 = typeof record["sha256"] === "string" ? record["sha256"].trim().toLowerCase() : "";
    if (!SHA256_PATTERN.test(raw256)) {
      throw apiError.validation("必须是 64 位小写十六进制摘要", {
        field: `evidence[${index}].sha256`,
      });
    }
    const byteSize = record["byteSize"];
    if (byteSize !== undefined && byteSize !== null) {
      if (!Number.isSafeInteger(byteSize) || (byteSize as number) < 1) {
        throw apiError.validation("必须是正整数", { field: `evidence[${index}].byteSize` });
      }
      return { artifactId, kind, sha256: raw256, byteSize: byteSize as number };
    }
    return { artifactId, kind, sha256: raw256 };
  });
}

function assertRepositoryCheck(raw: unknown): RepositoryCheck | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object") {
    throw apiError.validation("必须是对象或 null", { field: "repositoryCheck" });
  }
  const record = raw as Record<string, unknown>;
  const argv = assertArgv(record["argv"]);
  const exitCode = record["exitCode"];
  if (exitCode !== null && (!Number.isInteger(exitCode) || (exitCode as number) < 0)) {
    throw apiError.validation("必须是非负整数或 null", { field: "repositoryCheck.exitCode" });
  }
  const timedOut = record["timedOut"];
  if (typeof timedOut !== "boolean") {
    throw apiError.validation("必须是布尔值", { field: "repositoryCheck.timedOut" });
  }
  const durationMs = record["durationMs"];
  if (!Number.isSafeInteger(durationMs) || (durationMs as number) < 0 || (durationMs as number) > MAX_DURATION_MS) {
    throw apiError.validation("必须是 0 到一天之间的毫秒数", { field: "repositoryCheck.durationMs" });
  }
  return {
    argv,
    exitCode: exitCode === null ? null : (exitCode as number),
    timedOut,
    durationMs: durationMs as number,
  };
}

/* ================================================================== */
/* 行与投影                                                            */
/* ================================================================== */

interface RunRow {
  id: string;
  project_id: string;
  work_order_id: string;
  state: string;
}

interface ProfileRow {
  profile_rev: number;
  image_digest: string;
  suite_ref: string;
  suite_digest: string;
  trusted_entry: string;
  required_assertions: string[];
  auxiliary_commands: string[];
}

interface ValidationRow {
  id: string;
  project_id: string;
  run_id: string;
  work_order_id: string;
  attempt: number;
  test_run_id: string;
  worker_id: string;
  fence: string | null;
  candidate_sha: string;
  base_sha: string | null;
  profile_rev: number;
  profile_digest: string;
  image_digest: string;
  suite_digest: string;
  trusted_entry: string;
  argv: unknown;
  status: string;
  exit_code: number | null;
  timed_out: boolean;
  begun_at: Date;
  ended_at: Date;
  duration_ms: number;
  assertion_total: number;
  assertion_passed: number;
  assertion_failed: number;
  assertion_missing: number;
  uncovered: unknown;
  log_artifact_id: string | null;
  log_sha256: string | null;
  log_bytes: string | null;
  evidence: unknown;
  refusal: string | null;
  refusal_detail: string | null;
  note: string | null;
  content_hash: string;
  recorded_by: string;
  recorded_at: Date;
}

interface AssertionRow {
  validation_id: string;
  assertion_id: string;
  outcome: string;
  detail: string | null;
  position: number;
}

const VALIDATION_COLUMNS = `id, project_id, run_id, work_order_id, attempt, test_run_id,
  worker_id, fence, candidate_sha, base_sha, profile_rev, profile_digest, image_digest,
  suite_digest, trusted_entry, argv, status, exit_code, timed_out, begun_at, ended_at,
  duration_ms, assertion_total, assertion_passed, assertion_failed, assertion_missing,
  uncovered, log_artifact_id, log_sha256, log_bytes::text AS log_bytes, evidence,
  refusal, refusal_detail, note, content_hash, recorded_by, recorded_at`;

function asArray<T>(raw: unknown): T[] {
  return Array.isArray(raw) ? (raw as T[]) : [];
}

function toValidation(row: ValidationRow, assertions: readonly AssertionRow[]): ValidationRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    runId: row.run_id,
    workOrderId: row.work_order_id,
    attempt: row.attempt,
    testRunId: row.test_run_id,
    workerId: row.worker_id,
    fence: row.fence,
    candidateSha: row.candidate_sha,
    baseSha: row.base_sha,
    profileRev: row.profile_rev,
    profileDigest: row.profile_digest,
    imageDigest: row.image_digest,
    suiteDigest: row.suite_digest,
    trustedEntry: row.trusted_entry,
    argv: asArray<string>(row.argv),
    status: row.status as ValidationStatus,
    exitCode: row.exit_code,
    timedOut: row.timed_out,
    begunAt: row.begun_at.toISOString(),
    endedAt: row.ended_at.toISOString(),
    durationMs: row.duration_ms,
    assertionTotal: row.assertion_total,
    assertionPassed: row.assertion_passed,
    assertionFailed: row.assertion_failed,
    assertionMissing: row.assertion_missing,
    uncovered: asArray<string>(row.uncovered),
    assertions: assertions
      .slice()
      .sort((left, right) => left.position - right.position)
      .map((entry) =>
        entry.detail === null
          ? { id: entry.assertion_id, outcome: entry.outcome as AssertionOutcome }
          : {
              id: entry.assertion_id,
              outcome: entry.outcome as AssertionOutcome,
              detail: entry.detail,
            },
      ),
    logArtifactId: row.log_artifact_id,
    logSha256: row.log_sha256,
    logBytes: row.log_bytes === null ? null : Number(row.log_bytes),
    evidence: asArray<ValidationEvidenceItem>(row.evidence),
    repositoryCheck: null,
    refusal: (row.refusal as VerificationRefusal | null) ?? null,
    refusalDetail: row.refusal_detail,
    note: row.note,
    recordedBy: row.recorded_by,
    recordedAt: row.recorded_at.toISOString(),
  };
}

/* ================================================================== */
/* 读                                                                  */
/* ================================================================== */

async function readRunRow(reader: ValidationReader, runId: string): Promise<RunRow | null> {
  const result = await reader.query<RunRow>(
    "SELECT id, project_id, work_order_id, state FROM runs WHERE id = $1",
    [runId],
  );
  return result.rows[0] ?? null;
}

async function lockRun(client: PoolClient, runId: string): Promise<RunRow | null> {
  const result = await client.query<RunRow>(
    "SELECT id, project_id, work_order_id, state FROM runs WHERE id = $1 FOR UPDATE",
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

async function readValidationAssertions(
  reader: ValidationReader,
  validationId: string,
): Promise<AssertionRow[]> {
  const result = await reader.query<AssertionRow>(
    `SELECT validation_id, assertion_id, outcome, detail, position
       FROM run_validation_assertions
      WHERE validation_id = $1
      ORDER BY position ASC`,
    [validationId],
  );
  return result.rows;
}

async function readValidationByKey(
  reader: ValidationReader,
  runId: string,
  testRunId: string,
): Promise<ValidationRecord | null> {
  const result = await reader.query<ValidationRow>(
    `SELECT ${VALIDATION_COLUMNS} FROM run_validation_runs
      WHERE run_id = $1 AND test_run_id = $2`,
    [runId, testRunId],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  return toValidation(row, await readValidationAssertions(reader, row.id));
}

async function readAttemptForRun(reader: ValidationReader, runId: string): Promise<number | null> {
  const result = await reader.query<{ attempt: number }>(
    "SELECT attempt FROM run_leases WHERE run_id = $1 ORDER BY attempt DESC LIMIT 1",
    [runId],
  );
  return result.rows[0]?.attempt ?? null;
}

async function readCandidateForRun(reader: ValidationReader, runId: string): Promise<string | null> {
  // 结单候选是「这条 run 实际产出了什么」的唯一受信答案（RP-R05）。
  const result = await reader.query<{ candidate_sha: string | null }>(
    `SELECT candidate_sha FROM closure_reports
      WHERE run_id = $1
      ORDER BY attempt DESC, recorded_at DESC
      LIMIT 1`,
    [runId],
  );
  return result.rows[0]?.candidate_sha ?? null;
}

async function readProfile(
  reader: ValidationReader,
  projectId: string,
): Promise<ProfileRow | null> {
  const result = await reader.query<ProfileRow>(
    `SELECT profile_rev, image_digest, suite_ref, suite_digest, trusted_entry,
            required_assertions, auxiliary_commands
       FROM verification_profiles
      WHERE project_id = $1`,
    [projectId],
  );
  return result.rows[0] ?? null;
}

function profileOf(row: ProfileRow): VerificationProfile {
  return {
    profileRev: row.profile_rev,
    imageDigest: row.image_digest,
    suiteRef: row.suite_ref,
    suiteDigest: row.suite_digest,
    trustedEntry: row.trusted_entry,
    // 必选清单先归一：库里的写法（`ac_1`、`AC 1`）与断言里的写法（`AC-1`）
    // 是同一件事，判定时不能因为大小写差异把「覆盖了」读成「没覆盖」。
    // 指印也因此建立在归一之后的值上——否则改个大小写就换一个 profile 指印。
    requiredAssertions: row.required_assertions.map(
      (entry) => normaliseAssertionId(entry) ?? entry,
    ),
    auxiliaryCommands: [...row.auxiliary_commands],
  };
}

/* ================================================================== */
/* 写入                                                                */
/* ================================================================== */

function rejection(
  reason: ValidationRejection,
  message: string,
  details: Record<string, unknown>,
): ApiError {
  return new ApiError("CONFLICT", message, { reason, ...details });
}

function hashValidation(input: {
  runId: string;
  testRunId: string;
  candidateSha: string;
  baseSha: string | null;
  profileRev: number;
  profileDigest: string;
  status: ValidationStatus;
  exitCode: number | null;
  timedOut: boolean;
  assertions: readonly AssertionResult[];
  uncovered: readonly string[];
  evidence: readonly ValidationEvidenceItem[];
  refusal: VerificationRefusal | null;
}): string {
  // 指纹不含 begunAt/endedAt/durationMs：同一份结果重送一次，时钟本来就会挪。
  const payload = JSON.stringify([
    input.runId,
    input.testRunId,
    input.candidateSha,
    input.baseSha,
    input.profileRev,
    input.profileDigest,
    input.status,
    input.exitCode,
    input.timedOut,
    input.assertions.map((item) => [item.id, item.outcome, item.detail ?? null]),
    [...input.uncovered],
    input.evidence.map((item) => [item.artifactId, item.kind, item.sha256, item.byteSize ?? null]),
    input.refusal,
  ]);
  return createHashHex(payload);
}

function createHashHex(value: string): string {
  // 与契约包的 sha256Hex 同一算法；这里只要一个稳定指纹。
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function countOutcomes(assertions: readonly AssertionResult[]): {
  passed: number;
  failed: number;
  missing: number;
} {
  const counts = { passed: 0, failed: 0, missing: 0 };
  for (const entry of assertions) counts[entry.outcome] += 1;
  return counts;
}

async function judgeEvidence(
  reader: ValidationReader,
  projectId: string,
  runId: string,
  evidence: readonly ValidationEvidenceItem[],
  logArtifactId: string | null,
): Promise<void> {
  const ids = new Set<string>(evidence.map((item) => item.artifactId));
  if (logArtifactId !== null) ids.add(logArtifactId);
  if (ids.size === 0) return;

  const result = await reader.query<{
    id: string;
    project_id: string;
    run_id: string | null;
    state: string;
    sha256: string;
    byte_size: string;
  }>(
    `SELECT id, project_id, run_id, state, sha256, byte_size::text AS byte_size
       FROM artifacts
      WHERE id = ANY($1::uuid[])`,
    [[...ids]],
  );
  const byId = new Map(result.rows.map((row) => [row.id, row]));

  for (const item of evidence) {
    const row = byId.get(item.artifactId);
    if (row === undefined || row.project_id !== projectId) {
      // 别人的制品不能当我的证据——包括「读得到但属于另一个项目」的情况。
      throw rejection("evidence-unusable", "证据制品不存在或不属于这个项目", {
        artifactId: item.artifactId,
      });
    }
    if (row.state !== "ready") {
      throw rejection("evidence-unusable", `证据制品还没就绪（${row.state}）`, {
        artifactId: item.artifactId,
        state: row.state,
      });
    }
    if (row.sha256 !== item.sha256) {
      throw rejection("evidence-unusable", "证据制品的摘要与声明不符", {
        artifactId: item.artifactId,
        expected: item.sha256,
        actual: row.sha256,
      });
    }
    if (item.byteSize !== undefined && Number(row.byte_size) !== item.byteSize) {
      throw rejection("evidence-unusable", "证据制品的长度与声明不符", {
        artifactId: item.artifactId,
        expected: item.byteSize,
        actual: Number(row.byte_size),
      });
    }
    // 制品若挂在某条 run 上，就必须是同一条——跨 run 引用等于替别人作证。
    if (row.run_id !== null && row.run_id !== runId) {
      throw rejection("evidence-unusable", "证据制品属于另一条运行", {
        artifactId: item.artifactId,
        runId: row.run_id,
      });
    }
  }

  if (logArtifactId !== null) {
    const log = byId.get(logArtifactId);
    if (log === undefined || log.project_id !== projectId || log.state !== "ready") {
      throw rejection("evidence-unusable", "日志制品不存在、不属于这个项目或尚未就绪", {
        artifactId: logArtifactId,
      });
    }
  }
}

/**
 * 登记一份验证记录。
 *
 * 顺序是刻意的：先把「身份」钉死（哪条 run、哪个候选、哪套规则），再判断
 * 「这份结果自不自洽」，最后才落库。反过来的话，一份自洽但张冠李戴的记录
 * 会被当成有效证据。
 */
export async function recordValidation(
  deps: ValidationDeps,
  principal: Principal,
  runId: string,
  input: RecordValidationInput,
): Promise<RecordValidationOutcome> {
  if (principal.kind !== VALIDATION_REPORTER_KIND) {
    throw apiError.forbidden("只有受信验证器可以登记测试记录");
  }

  const id = assertUuid(runId, "runId");
  const testRunId = assertTestRunId(input.testRunId);
  const workerId = nonBlank(input.workerId, "workerId", MAX_WORKER_ID_LENGTH);
  const fence =
    input.fence === undefined || input.fence === null || input.fence === ""
      ? null
      : String(input.fence);
  if (fence !== null && !/^[0-9]{1,32}$/.test(fence)) {
    throw apiError.validation("fence 必须是十进制数字", { field: "fence" });
  }
  const candidateSha = assertSha(input.candidateSha, "candidateSha", true);
  const baseSha = assertSha(input.baseSha, "baseSha", false);
  if (!Number.isSafeInteger(input.profileRev) || input.profileRev < 1) {
    throw apiError.validation("必须是正整数", { field: "profileRev" });
  }
  const argv = assertArgv(input.argv);
  const assertions = assertAssertions(input.assertions);
  const evidence = assertEvidence(input.evidence);
  const repositoryCheck = assertRepositoryCheck(input.repositoryCheck);
  const refusal = assertRefusal(input.refusal);
  const note = optionalBlank(input.note, "note", MAX_NOTE_LENGTH);
  const refusalDetail = optionalBlank(
    input.refusalDetail,
    "refusalDetail",
    MAX_REFUSAL_DETAIL_LENGTH,
  );
  const logArtifactIdRaw = input.logArtifactId;
  const logArtifactId =
    logArtifactIdRaw === undefined || logArtifactIdRaw === null
      ? null
      : assertUuid(logArtifactIdRaw, "logArtifactId");
  const logSha256Raw =
    typeof input.logSha256 === "string" ? input.logSha256.trim().toLowerCase() : null;
  if (logSha256Raw !== null && !SHA256_PATTERN.test(logSha256Raw)) {
    throw apiError.validation("必须是 64 位小写十六进制摘要", { field: "logSha256" });
  }
  const logBytes = input.logBytes ?? null;
  if (logBytes !== null && (!Number.isSafeInteger(logBytes) || logBytes < 0)) {
    throw apiError.validation("必须是非负整数", { field: "logBytes" });
  }
  if ((logSha256Raw === null) !== (logBytes === null)) {
    // 只有一半的日志引用无法复核：摘要对不上的时候，没人知道该拿什么去比。
    throw apiError.validation("日志摘要与长度必须同时给出或同时省略", { field: "logSha256" });
  }

  const begunAt = assertInstant(input.begunAt, "begunAt");
  const endedAt = assertInstant(input.endedAt, "endedAt");
  if (endedAt.getTime() < begunAt.getTime()) {
    throw rejection("window-inconsistent", "结束时间早于开始时间", {
      begunAt: begunAt.toISOString(),
      endedAt: endedAt.toISOString(),
    });
  }
  const durationMs =
    input.durationMs ?? Math.max(0, endedAt.getTime() - begunAt.getTime());
  if (!Number.isSafeInteger(durationMs) || durationMs < 0 || durationMs > MAX_DURATION_MS) {
    throw apiError.validation("必须是 0 到一天之间的毫秒数", { field: "durationMs" });
  }

  const now = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) throw apiError.internal("运行时钟不可用");
  if (endedAt.getTime() > now.getTime() + MAX_CLOCK_SKEW_MS) {
    throw rejection("window-inconsistent", "结束时间在将来", {
      endedAt: endedAt.toISOString(),
      now: now.toISOString(),
      skewMs: MAX_CLOCK_SKEW_MS,
    });
  }
  const newId = deps.newId ?? (() => globalThis.crypto.randomUUID());

  const peek = await readRunRow(deps.pool, id);
  if (peek === null) throw apiError.notFound("这条运行不存在或无权访问");
  // Being *a* runner is not being *this project's* runner. Without the
  // project-scoped grant, any service account could file a "passed" validation
  // against any project's run — and the review gate reads exactly these rows.
  await requireProjectRole(deps, principal, peek.project_id, "workOrder.read");

  return withTransaction(deps.pool, async (client) => {
    await lockProject(client, peek.project_id);
    const run = await lockRun(client, id);
    if (run === null) throw apiError.notFound("这条运行不存在或无权访问");

    /* --- 1. 身份：这条 run 到底产出了哪个候选 ------------------ */

    const attempt = await readAttemptForRun(client, run.id);
    if (attempt === null) {
      throw rejection("candidate-missing", "这条运行从来没有被领取过，没有可验证的候选", {
        runId: run.id,
      });
    }

    const closureCandidate = await readCandidateForRun(client, run.id);
    if (closureCandidate === null) {
      throw rejection(
        "candidate-missing",
        "这条运行还没有经过复核的结单候选；没有候选就没有可钉住的东西",
        { runId: run.id },
      );
    }
    if (closureCandidate !== candidateSha) {
      throw rejection("candidate-mismatch", "上报的候选与这条运行结单时的候选不一致", {
        expected: closureCandidate,
        actual: candidateSha,
      });
    }
    if (baseSha !== null && baseSha !== baseSha.trim().toLowerCase()) {
      throw apiError.validation("baseSha 必须是小写", { field: "baseSha" });
    }

    /* --- 2. 规则：当时那套 profile ------------------------------ */

    const profileRow = await readProfile(client, run.project_id);
    if (profileRow === null) {
      throw rejection(
        "profile-missing",
        "这个项目还没有定过验证规则，无法判断这次跑的是不是批准的那一套",
        { projectId: run.project_id },
      );
    }
    const approved = profileOf(profileRow);
    const approvedDigest = profileFingerprint(approved);
    if (input.profileRev !== approved.profileRev) {
      throw rejection("profile-mismatch", "profileRev 不是当前批准的那一版", {
        expected: approved.profileRev,
        actual: input.profileRev,
      });
    }
    const declaredDigest =
      typeof input.profileDigest === "string" && input.profileDigest.trim() !== ""
        ? input.profileDigest.trim().toLowerCase()
        : null;
    if (declaredDigest !== null && declaredDigest !== approvedDigest) {
      throw rejection("profile-mismatch", "上报的规则指印与批准内容不符", {
        expected: approvedDigest,
        actual: declaredDigest,
      });
    }

    /* --- 3. 结果：自不自洽 -------------------------------------- */

    const timedOut = input.timedOut === true;
    const exitCode = input.exitCode;
    if (exitCode !== null && (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255)) {
      throw apiError.validation("退出码必须在 0 到 255 之间", { field: "exitCode" });
    }
    const declaredStatus =
      input.status === undefined || input.status === null ? null : assertStatus(input.status);

    // 用 RP-V02 的同一套规则重算一遍：不采信「我自己觉得通过了」。
    const judgement = judgeVerification({
      refused: refusal,
      timedOut,
      exitCode,
      assertions,
      requiredAssertions: approved.requiredAssertions,
    });
    if (declaredStatus !== null && declaredStatus !== judgement.status) {
      throw rejection("verdict-inconsistent", "上报的状态与证据推出的状态不一致", {
        declared: declaredStatus,
        computed: judgement.status,
        reasons: judgement.reasons,
      });
    }
    const status = judgement.status;
    const uncovered = uncoveredAssertions(approved.requiredAssertions, assertions);

    if (status === "passed") {
      // 通过之后仍然缺标准，说明判定与清单不同步——这种行不能进库。
      if (uncovered.length > 0) {
        throw rejection("assertions-incomplete", "判定为通过，但必选标准没有覆盖全", {
          uncovered,
        });
      }
      if (refusal !== null) {
        throw rejection("verdict-inconsistent", "判定为通过却带着拒绝原因码", { refusal });
      }
      // `judgeVerification` 只看必选清单；但「通过」这句话在读者眼里意味着
      // 「没有红的标准」。多报出来的标准红了却整体通过，是最容易被误读的那种行，
      // 库层的 `passed_has_no_missing` 也挡它——这里先给出能看懂的拒绝。
      const red = assertions.filter((entry) => entry.outcome !== "passed").map((entry) => entry.id);
      if (red.length > 0) {
        throw rejection("verdict-inconsistent", "判定为通过，但还有标准不是绿的", {
          assertions: red,
        });
      }
    }
    if (status !== "passed" && refusal !== null && status !== "refused") {
      throw rejection("verdict-inconsistent", "拒绝原因码只能出现在 refused 记录上", {
        status,
        refusal,
      });
    }

    /* --- 4. 证据：制品要能作证 ---------------------------------- */

    await judgeEvidence(client, run.project_id, run.id, evidence, logArtifactId);

    /* --- 5. 幂等：同一个 testRunId 送两次 ----------------------- */

    const contentHash = hashValidation({
      runId: run.id,
      testRunId,
      candidateSha,
      baseSha,
      profileRev: input.profileRev,
      profileDigest: approvedDigest,
      status,
      exitCode,
      timedOut,
      assertions,
      uncovered,
      evidence,
      refusal,
    });

    const existing = await readValidationByKey(client, run.id, testRunId);
    if (existing !== null) {
      const stored = await client.query<{ content_hash: string }>(
        "SELECT content_hash FROM run_validation_runs WHERE id = $1",
        [existing.id],
      );
      if (stored.rows[0]?.content_hash !== contentHash) {
        throw rejection(
          "validation-conflict",
          "这次测试跑已经登记过内容不同的记录；同一个测试跑不能有两个结论",
          { runId: run.id, testRunId, validationId: existing.id },
        );
      }
      return { validation: existing, replayed: true, gatesClosure: existing.status === "passed" };
    }

    /* --- 6. 落库 ------------------------------------------------ */

    const counts = countOutcomes(assertions);
    const validationId = newId();
    const inserted = await client.query<ValidationRow>(
      `INSERT INTO run_validation_runs
         (id, project_id, run_id, work_order_id, attempt, test_run_id, worker_id, fence,
          candidate_sha, base_sha, profile_rev, profile_digest, image_digest, suite_digest,
          trusted_entry, argv, status, exit_code, timed_out, begun_at, ended_at, duration_ms,
          assertion_total, assertion_passed, assertion_failed, assertion_missing, uncovered,
          log_artifact_id, log_sha256, log_bytes, evidence, refusal, refusal_detail, note,
          content_hash, recorded_by, recorded_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
               $9, $10, $11, $12, $13, $14,
               $15, $16::jsonb, $17, $18, $19, $20::timestamptz, $21::timestamptz, $22,
               $23, $24, $25, $26, $27::jsonb,
               $28, $29, $30::bigint, $31::jsonb, $32, $33, $34,
               $35, $36, $37::timestamptz)
       RETURNING ${VALIDATION_COLUMNS}`,
      [
        validationId,
        run.project_id,
        run.id,
        run.work_order_id,
        attempt,
        testRunId,
        workerId,
        fence,
        candidateSha,
        baseSha,
        input.profileRev,
        approvedDigest,
        approved.imageDigest,
        approved.suiteDigest,
        approved.trustedEntry,
        JSON.stringify(argv),
        status,
        exitCode,
        timedOut,
        begunAt.toISOString(),
        endedAt.toISOString(),
        durationMs,
        assertions.length,
        counts.passed,
        counts.failed,
        counts.missing,
        JSON.stringify(uncovered),
        logArtifactId,
        logSha256Raw,
        logBytes === null ? null : logBytes,
        JSON.stringify(evidence),
        refusal,
        refusalDetail,
        note,
        contentHash,
        principal.id,
        now.toISOString(),
      ],
    );
    const row = inserted.rows[0];
    if (row === undefined) throw apiError.internal("刚写入的测试记录无法读回");

    // 断言行：位置按批准清单的顺序排，未列在清单里的排在后面按 id 排。
    const order = new Map<string, number>(
      approved.requiredAssertions.map((entry, index) => [normaliseAssertionId(entry) ?? entry, index]),
    );
    const sorted = assertions
      .slice()
      .sort((left, right) => {
        const leftIndex = order.get(left.id) ?? Number.MAX_SAFE_INTEGER;
        const rightIndex = order.get(right.id) ?? Number.MAX_SAFE_INTEGER;
        if (leftIndex !== rightIndex) return leftIndex - rightIndex;
        return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
      });

    // 一条 `UNNEST` 代替逐条 INSERT。
    //
    // 原来是 `MAX_ASSERTIONS`（500）次串行 INSERT，而整段都在项目行锁之内 ——
    // 峰值时这会长时间占着锁，其它写路径只能排队。数据量本身就是个数组，
    // 分列展开一次写入是最直白的形状。
    if (sorted.length > 0) {
      await client.query(
        `INSERT INTO run_validation_assertions
           (id, project_id, validation_id, assertion_id, outcome, detail, position)
         SELECT * FROM unnest(
           $1::uuid[], $2::uuid[], $3::uuid[], $4::text[], $5::text[], $6::text[], $7::int[]
         )`,
        [
          sorted.map(() => newId()),
          sorted.map(() => run.project_id),
          sorted.map(() => validationId),
          sorted.map((entry) => entry.id),
          sorted.map((entry) => entry.outcome),
          sorted.map((entry) => entry.detail ?? null),
          sorted.map((_entry, position) => position),
        ],
      );
    }

    await appendProjectEvent(client, {
      projectId: run.project_id,
      type: RUN_VALIDATION_EVENT,
      resourceId: run.id,
      version: attempt,
      // 标量 only：正文是这一行记录本身，时间线上只留「哪条 run、哪个候选、什么结论」。
      summary: {
        validationId,
        runId: run.id,
        workOrderId: run.work_order_id,
        attempt,
        testRunId,
        candidateSha,
        profileRev: approved.profileRev,
        status,
        exitCode,
        timedOut,
        assertionTotal: assertions.length,
        assertionFailed: counts.failed,
        uncoveredCount: uncovered.length,
        evidenceCount: evidence.length,
      },
    });

    const assertionsRows = await readValidationAssertions(client, validationId);
    return {
      validation: toValidation(row, assertionsRows),
      replayed: false,
      // 只有通过才够格推进工单；红的那条留在库里给替代工单引用（RP-W13）。
      gatesClosure: status === "passed",
    };
  });
}

/* ================================================================== */
/* 读接口                                                              */
/* ================================================================== */

/** 读一条运行最新的测试记录。 */
export async function readValidation(
  deps: ValidationDeps,
  principal: Principal,
  runId: string,
): Promise<ValidationRecord | null> {
  const id = assertUuid(runId, "runId");
  const run = await readRunRow(deps.pool, id);
  if (run === null) return null;
  await requireProjectRole(deps, principal, run.project_id, "workOrder.read");
  const result = await deps.pool.query<ValidationRow>(
    `SELECT ${VALIDATION_COLUMNS} FROM run_validation_runs
      WHERE run_id = $1
      ORDER BY recorded_at DESC, test_run_id ASC
      LIMIT 1`,
    [id],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  return toValidation(row, await readValidationAssertions(deps.pool, row.id));
}

/** 工单的测试历史，新的在前。可以按候选或按某条 run 过滤。 */
export async function listValidations(
  deps: ValidationDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
  options: ReadValidationOptions = {},
): Promise<readonly ValidationRecord[]> {
  const project = assertUuid(projectId, "projectId");
  const order = assertUuid(workOrderId, "workOrderId");
  await requireProjectRole(deps, principal, project, "workOrder.read");

  const limit = clampLimit(options.limit);
  const values: unknown[] = [project, order];
  const where: string[] = ["project_id = $1", "work_order_id = $2"];
  if (options.runId !== undefined) {
    values.push(assertUuid(options.runId, "runId"));
    where.push(`run_id = $${values.length}`);
  }
  if (options.candidateSha !== undefined) {
    const sha = assertSha(options.candidateSha, "candidateSha", true);
    values.push(sha);
    where.push(`candidate_sha = $${values.length}`);
  }
  values.push(limit);

  const result = await deps.pool.query<ValidationRow>(
    `SELECT ${VALIDATION_COLUMNS} FROM run_validation_runs
      WHERE ${where.join(" AND ")}
      ORDER BY recorded_at DESC, test_run_id ASC
      LIMIT $${values.length}`,
    values,
  );
  if (result.rows.length === 0) return [];

  // 一次查出这一页所有记录的断言，再按 validation_id 分组。
  // 原来是每行一次 `readValidationAssertions`：一页 50 条就是 51 次往返，
  // 而它们要的只是同一张表里按外键分组的那些行。
  const ids = result.rows.map((row) => row.id);
  const assertions = await deps.pool.query<AssertionRow>(
    `SELECT validation_id, assertion_id, outcome, detail, position
       FROM run_validation_assertions
      WHERE validation_id = ANY($1::uuid[])
      ORDER BY validation_id, position ASC`,
    [ids],
  );
  const byValidation = new Map<string, AssertionRow[]>();
  for (const row of assertions.rows) {
    const list = byValidation.get(row.validation_id) ?? [];
    list.push(row);
    byValidation.set(row.validation_id, list);
  }

  return result.rows.map((row) => toValidation(row, byValidation.get(row.id) ?? []));
}

function clampLimit(raw: number | undefined): number {
  if (raw === undefined || raw === null) return DEFAULT_VALIDATION_PAGE_SIZE;
  if (!Number.isSafeInteger(raw) || raw < 1) {
    throw apiError.validation("limit 必须是正整数", { field: "limit" });
  }
  return Math.min(raw, MAX_VALIDATION_PAGE_SIZE);
}

/* ================================================================== */
/* 给别的模块用的探针（不吃 principal）                                 */
/* ================================================================== */

/** 这个工单有没有一份通过的测试记录。RP-V03 的完成门用它。 */
export async function hasPassingValidation(
  reader: ValidationReader,
  workOrderId: string,
): Promise<boolean> {
  const result = await reader.query<{ present: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM run_validation_runs
        WHERE work_order_id = $1 AND status = 'passed'
     ) AS present`,
    [workOrderId],
  );
  return result.rows[0]?.present === true;
}

/** 这个候选最近一次验证的结论。审核页每次刷新都要问。 */
export async function latestValidationForCandidate(
  reader: ValidationReader,
  projectId: string,
  candidateSha: string,
): Promise<LatestValidation | null> {
  const result = await reader.query<{
    id: string;
    candidate_sha: string;
    status: string;
    test_run_id: string;
    recorded_at: Date;
    profile_rev: number;
  }>(
    `SELECT id, candidate_sha, status, test_run_id, recorded_at, profile_rev
       FROM run_validation_runs
      WHERE project_id = $1 AND candidate_sha = $2
      ORDER BY recorded_at DESC
      LIMIT 1`,
    [projectId, candidateSha],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    validationId: row.id,
    candidateSha: row.candidate_sha,
    status: row.status as ValidationStatus,
    testRunId: row.test_run_id,
    recordedAt: row.recorded_at.toISOString(),
    profileRev: row.profile_rev,
  };
}

/**
 * 有哪些必选标准从来没在通过的记录里出现过。
 *
 * 替代工单（RP-W13）用它界定返工范围：只覆盖真红过的那些，而不是「全都重来」。
 */
export async function failedAssertionsFor(
  reader: ValidationReader,
  projectId: string,
  candidateSha: string,
): Promise<readonly string[]> {
  const result = await reader.query<{ assertion_id: string }>(
    `SELECT a.assertion_id
       FROM run_validation_assertions a
       JOIN run_validation_runs r ON r.id = a.validation_id
      WHERE r.project_id = $1 AND r.candidate_sha = $2 AND a.outcome <> 'passed'
      ORDER BY a.assertion_id ASC`,
    [projectId, candidateSha],
  );
  return result.rows.map((row) => row.assertion_id);
}

/**
 * 把一条记录还原成 RP-V02 的 `VerificationRecord`。
 *
 * 存在的理由是「同一份证据只有一种形状」：下游（RP-V05 / RP-V07）拿到的是
 * 契约类型，而不是这张表的列名。缺字段的旧记录会在这里被拒绝——重新取证
 * 比让一份读不全的证据流下去安全。
 */
export function toVerificationRecord(record: ValidationRecord): VerificationRecord {
  return assertVerificationRecord({
    status: record.status,
    testRunId: record.testRunId,
    candidateSha: record.candidateSha,
    baseSha: record.baseSha ?? "",
    profileDigest: record.profileDigest,
    profileRev: record.profileRev,
    imageDigest: record.imageDigest,
    suiteDigest: record.suiteDigest,
    trustedEntry: record.trustedEntry,
    argv: record.argv,
    exitCode: record.exitCode,
    timedOut: record.timedOut,
    startedAt: record.begunAt,
    finishedAt: record.endedAt,
    durationMs: record.durationMs,
    assertions: record.assertions,
    uncovered: record.uncovered,
    logSha256: record.logSha256 ?? "0".repeat(64),
    logBytes: record.logBytes ?? 0,
    repositoryCheck: record.repositoryCheck,
    refusal: record.refusal,
    refusalDetail: record.refusalDetail,
    note: record.note,
  });
}
