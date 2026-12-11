/**
 * Handing in a manual work order — the screen where a person turns "I did it"
 * into something a reviewer can actually check.
 *
 * A manual order has no run to close, so RP-W12 accepts a submission only with
 * artefacts attached, and the form has to make that requirement legible *before*
 * the reader has typed three paragraphs. Four rules follow, and the shape of the
 * screen comes from them:
 *
 * 1. **Upload first, submit second — and the two are separate failures.**
 *    Each file is uploaded on its own, and each one that succeeds leaves a
 *    `ready` artefact id behind. A file that fails keeps its row in the list with
 *    its own error and its own retry button; the others do not have to be
 *    re-uploaded, and the summary survives untouched. This is what "含一次上传
 *   失败时保留摘要且可单独重试该文件" asks for, and it is the reason uploads
 *    are not one batch.
 *
 * 2. **The submit key is minted per submission and kept across retries.** A
 *    network failure after the server wrote the submission must not produce a
 *    second one; the key is what turns the second click into a replay. It is
 *    reset only when the *content* changes, because then it is a different
 *    claim, not a retry of the same one.
 *
 * 3. **Refusals are shown at the field they belong to.** "这条证据来自别的项目"
 *    is a problem with one row; "工单已被修改" is a problem with the whole page.
 *    Folding both into one banner would leave the reader hunting.
 *
 * 4. **The screen never claims the work is done.** It says "已提交审核", names who
 *    submitted and which artefacts back it, and then stops. Approval is RP-U26's;
 *    a form that showed "完成" here would be a second source of truth next to the
 *    order's own state — and the plan is explicit that a human attachment is never
 *    a test pass and never a signature.
 */
import { useEffect, useRef, useState, type ReactElement } from "react";

import { ApiRequestError, DEFAULT_BASE_PREFIX, toDisplayMessage,
  toStaticMessage,
} from "../lib/http.ts";

/** Matches the server's `HUMAN_SUBMIT_PERMISSION` (RP-W12). */
export const HUMAN_SUBMIT_PERMISSION = "workOrder.human" as const;

/** The only state a person may submit from. Mirrors `HUMAN_SUBMITTABLE_STATES`. */
export const SUBMITTABLE_STATES = ["running"] as const;

/** Where a successful submission puts the order. */
export const SUBMITTED_STATE = "review" as const;

/**
 * The database value for "a person works this".
 *
 * The plan says `mode=human`; the column stores `manual` (see
 * `work_orders_mode_known` in `030-work-orders.sql`), and that is the wire value.
 */
export const MANUAL_MODE = "manual" as const;

/** Mirror of the server limits, so the counter and the refusal agree. */
export const MAX_SUBMIT_SUMMARY_LENGTH = 500;
export const MAX_EVIDENCE_REFS = 12;

/**
 * Artefact kinds a person may upload.
 *
 * Mirrors `HUMAN_ARTIFACT_KINDS` in RP-W14. `test-output` is deliberately absent:
 * a human transcript is not an independent test record, and offering the option
 * would invite exactly the confusion the plan warns about.
 */
export const UPLOADABLE_KINDS = ["attachment", "screenshot", "log", "report"] as const;

/** Kinds the server refuses to count as evidence when a person uploaded them. */
export const NON_VALIDATION_KINDS = ["test-output"] as const;

/** Refetch key for the order detail once a submission lands. */
export const HUMAN_SUBMIT_QUERY_KEY = ["work-orders", "detail"] as const;

export const KIND_LABELS: Readonly<Record<string, string>> = {
  attachment: "附件",
  screenshot: "截图",
  log: "日志",
  report: "说明文档",
};

/** Coerce any kind to one a person may upload; unknown kinds fall back to `attachment`. */
export function normaliseKind(raw: string): string {
  return (UPLOADABLE_KINDS as readonly string[]).includes(raw) ? raw : "attachment";
}

export const MODE_LABELS: Readonly<Record<string, string>> = {
  agent: "自动执行",
  manual: "人工执行",
};

/** What the form needs to know about the order. */
export interface SubmittableOrder {
  readonly id: string;
  /** One of `agent` | `manual`. */
  readonly mode: string;
  readonly state: string;
  /** The version the caller read, for the compare-and-set. */
  readonly version: number;
  readonly key?: string | null;
}

/** One file row in the upload list. */
export interface UploadRow {
  /** Stable local id: the same row survives a failed upload and a retry. */
  readonly rowId: string;
  readonly filename: string;
  readonly kind: string;
  readonly bytes: number;
  readonly status: "pending" | "uploading" | "ready" | "failed";
  /** Set once the server has made the artefact `ready`. */
  readonly artifactId: string | null;
  readonly sha256: string | null;
  /** The server's sentence, kept verbatim when the upload failed. */
  readonly error: string | null;
  /** True when re-pressing upload could plausibly work (network, 5xx). */
  readonly retryable: boolean;
}

/** A file the person picked, already read into memory. */
export interface PickedFile {
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly kind: string;
}

export const EMPTY_SUBMISSION: SubmissionDraft = { summary: "", manualRefs: "" };

export interface SubmissionDraft {
  readonly summary: string;
  /** Artifact ids typed by hand — existing evidence the person already knows. */
  readonly manualRefs: string;
}

export interface HumanArtifactUploadRequest {
  readonly workOrderId: string;
  readonly kind: string;
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly commandKey: string;
}

export interface HumanArtifactUploadResponse {
  readonly artifactId: string;
  readonly sha256: string;
  readonly state: string;
  /** True when the server already had these exact bytes for this order. */
  readonly duplicate: boolean;
}

export type HumanArtifactUploader = (request: HumanArtifactUploadRequest) => Promise<HumanArtifactUploadResponse>;

export interface HumanSubmitRequest {
  readonly summary: string;
  readonly evidenceRefs: readonly string[];
  readonly expectedVersion: number;
  readonly commandKey: string;
}

export interface HumanSubmitResponse {
  readonly submission: {
    readonly submissionId: string;
    readonly workOrderId: string;
    readonly summary: string;
    readonly evidenceRefs: readonly string[];
    readonly evidenceHash: string;
    readonly submittedBy: string;
    readonly submittedAt: string;
    readonly fromState: string;
    readonly toState: string;
  };
  readonly duplicate: boolean;
  readonly replayed: boolean;
}

export type HumanSubmitTransport = (request: HumanSubmitRequest) => Promise<HumanSubmitResponse>;

export interface SubmitFailure {
  readonly message: string;
  readonly kind: "forbidden" | "conflict" | "invalid" | "stale" | "offline" | "server" | "unknown";
  /** True when the page must re-read the order (stale version or server-side conflict). */
  readonly reloadRequired: boolean;
  readonly retryable: boolean;
  /** Which evidence reference the server pointed at, 1-based, when it said. */
  readonly evidenceIndex: number | null;
  /** The server's machine-readable refusal, when it gave one. */
  readonly refusal: string | null;
}

export interface SubmitAvailability {
  readonly submittable: boolean;
  readonly reason: string | null;
  readonly forbidden: boolean;
}

/**
 * Decide whether the form applies, and say why when it does not.
 *
 * Exported so the order detail page renders the same sentence instead of
 * re-deriving what "submittable" means — the same split `progressAvailability`
 * and `startAvailability` use.
 */
export function submitAvailability(order: SubmittableOrder, canSubmit: boolean): SubmitAvailability {
  if (order.mode !== MANUAL_MODE) {
    return {
      submittable: false,
      reason: `这张工单是${MODE_LABELS[order.mode] ?? order.mode}，交付由运行自己结单；人工提交只服务人工工单。`,
      forbidden: false,
    };
  }
  if (!(SUBMITTABLE_STATES as readonly string[]).includes(order.state)) {
    return {
      submittable: false,
      reason:
        order.state === "review"
          ? "这张工单已经在审核中，不用再提交一次。"
          : order.state === "ready"
            ? "这张人工工单还没有开始。先在详情页点「开始」，做完之后再来提交。"
            : `这张工单当前是 ${order.state}，只有运行中的人工工单可以提交审核。`,
      forbidden: false,
    };
  }
  if (!canSubmit) {
    return {
      submittable: false,
      reason: "你没有 workOrder.human 权限，可以查看这张单，但不能代他人交付。",
      forbidden: true,
    };
  }
  return { submittable: true, reason: null, forbidden: false };
}

/* ------------------------------------------------------------------ */
/* Evidence bookkeeping                                                */
/* ------------------------------------------------------------------ */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Parse the "existing evidence" box: ids separated by whitespace, commas or semicolons. */
export function parseEvidenceIds(text: string): string[] {
  return text
    .split(/[\s,;，；]+/)
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

/**
 * Check the ids typed by hand *before* sending them.
 *
 * Only shape is checked here. Whether an id exists, lives in this project, is
 * `ready`, or may be cited by this order is the server's call — the answer
 * depends on rows this screen does not have, and guessing it locally would
 * produce a refusal that contradicts the server's.
 */
export function validateEvidenceIds(ids: readonly string[]): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (!UUID_PATTERN.test(id)) {
      problems.push(`「${id}」不是有效的证据编号（需要 36 位 UUID）。`);
      continue;
    }
    const key = id.toLowerCase();
    if (seen.has(key)) {
      problems.push(`证据编号 ${id} 写了不止一次，重复引用没有意义。`);
      continue;
    }
    seen.add(key);
  }
  return problems;
}

/**
 * Everything that will be sent as `evidenceRefs`, in a stable order.
 *
 * Uploaded rows come first (they are the ones this screen just vouched for),
 * then the hand-typed ids. Duplicates are dropped: the server dedupes too, but
 * the count shown to the reader must match what the server will store.
 */
export function collectEvidence(rows: readonly UploadRow[], manualIds: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.status !== "ready" || row.artifactId === null) continue;
    const key = row.artifactId.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row.artifactId);
  }
  for (const id of manualIds) {
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(id);
  }
  return out;
}

/**
 * True when the order may be submitted with what is on screen.
 *
 * A row still uploading is *not* a blocker by itself (its id is simply not
 * there yet), but a *failed* row is: submitting while a file the person meant to
 * attach is missing would file a claim that cannot be checked, which is the one
 * thing RP-W12 refuses outright.
 */
export function readyToSubmit(
  rows: readonly UploadRow[],
  draft: SubmissionDraft,
): { ok: boolean; problems: readonly string[] } {
  const problems: string[] = [];
  const summary = draft.summary.trim();
  if (summary === "") {
    problems.push("请写一句交付说明：服务端不接受空摘要。");
  } else if (summary.length > MAX_SUBMIT_SUMMARY_LENGTH) {
    problems.push(`交付说明最多 ${MAX_SUBMIT_SUMMARY_LENGTH} 字，当前 ${summary.length} 字。`);
  }

  const failed = rows.filter((row) => row.status === "failed");
  if (failed.length > 0) {
    problems.push(
      `有 ${failed.length} 个文件没有传成功（${failed.map((row) => row.filename).join("、")}）；先重试或移除，否则交上去的证据会缺一块。`,
    );
  }

  const uploading = rows.filter((row) => row.status === "uploading" || row.status === "pending");
  if (uploading.length > 0) {
    problems.push(`还有 ${uploading.length} 个文件在上传，等它们落定再提交。`);
  }

  const evidence = collectEvidence(rows, parseEvidenceIds(draft.manualRefs));
  if (evidence.length === 0) {
    problems.push("至少附一件证据：没有东西可核对时，「已完成」不是可以审的说法。");
  } else if (evidence.length > MAX_EVIDENCE_REFS) {
    problems.push(`证据最多 ${MAX_EVIDENCE_REFS} 条，当前 ${evidence.length} 条。`);
  }
  return { ok: problems.length === 0, problems };
}

/** The line shown once a submission lands. */
export function submittedNotice(response: HumanSubmitResponse, who: string): string {
  const count = response.submission.evidenceRefs.length;
  const submitter = response.submission.submittedBy === "" ? who : response.submission.submittedBy;
  const when = formatSubmittedAt(response.submission.submittedAt);
  if (response.replayed || response.duplicate) {
    return `这次提交服务端已经有了（${submitter}，${when}），本次是重复回放，没有生成第二个审核候选。`;
  }
  return `已提交审核（${submitter}，${when}），附 ${count} 件证据。审核由审核人决定，这一步不代表通过。`;
}

/**
 * Render an ISO instant for the operator.
 *
 * Falls back to the raw string rather than inventing a time: a made-up clock next
 * to a submission record is worse than the value we were given.
 */
export function formatSubmittedAt(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso === "" ? "未知时间" : iso;
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ` +
    `${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`
  );
}

export function classifySubmitFailure(error: unknown): SubmitFailure {
  if (!(error instanceof ApiRequestError)) {
    return {
      message: "提交失败，请稍后重试。",
      kind: "unknown",
      reloadRequired: false,
      retryable: false,
      evidenceIndex: null,
      refusal: null,
    };
  }
  const refusal = readRefusal(error.details);
  const evidenceIndex = readEvidenceIndex(error.details);
  if (error.kind === "network" || error.kind === "timeout" || error.kind === "unavailable") {
    return {
      message:
        error.kind === "timeout"
          ? "请求超时，这次提交是否已记录不确定；摘要和证据都还在，原样重试即可（同一个命令键不会记两条）。"
          : "网络不可达，这次提交是否已记录不确定；摘要和证据都还在，恢复后原样重试即可（同一个命令键不会记两条）。",
      kind: "offline",
      reloadRequired: true,
      retryable: true,
      evidenceIndex,
      refusal,
    };
  }
  if (error.code === "STALE_VERSION") {
    // The summary and the rows are deliberately untouched: losing a written-up
    // delivery to a race is the failure this screen exists to avoid.
    return {
      message: "工单在你打开之后被改过，这次提交没有写入；摘要和证据都还在，看过最新版本后再决定是否重提。",
      kind: "stale",
      reloadRequired: true,
      retryable: false,
      evidenceIndex,
      refusal,
    };
  }
  if (error.code === "CONFLICT") {
    return {
      message: `工单当前不接受提交：${error.message}`,
      kind: "conflict",
      reloadRequired: true,
      retryable: false,
      evidenceIndex,
      refusal,
    };
  }
  if (error.code === "FORBIDDEN" || error.kind === "forbidden") {
    return {
      message: error.message,
      kind: "forbidden",
      reloadRequired: false,
      retryable: false,
      evidenceIndex,
      refusal,
    };
  }
  if (error.code === "VALIDATION_FAILED") {
    return {
      message: error.message,
      kind: "invalid",
      reloadRequired: false,
      retryable: false,
      evidenceIndex,
      refusal,
    };
  }
  if (error.kind === "server" || error.status >= 500) {
    return {
      message: "服务暂时不可用，这次提交没有写入；摘要和证据都还在，稍后可以重试。",
      kind: "server",
      reloadRequired: false,
      retryable: true,
      evidenceIndex,
      refusal,
    };
  }
  return {
    message: toDisplayMessage(error),
    kind: "unknown",
    reloadRequired: false,
    retryable: false,
    evidenceIndex,
    refusal,
  };
}

/**
 * Say what a refusal code means, in the terms the person can act on.
 *
 * These come from `HUMAN_SUBMIT_REFUSALS`; an unknown code is passed through as
 * the server's own sentence rather than translated into something invented.
 */
export function refusalSentence(refusal: string | null): string | null {
  switch (refusal) {
    case "no-evidence":
      return "提交必须附带证据；先把文件传上来，或填写已有证据的编号。";
    case "unknown-evidence":
      return "这个证据编号查不到；确认它属于当前项目，并且已经上传完成。";
    case "cross-project-evidence":
      return "这件证据属于别的项目，不能引用到这张单上。";
    case "evidence-not-ready":
      return "这件证据还没落盘完成，等它变成 ready 再引用。";
    case "evidence-not-a-dependency":
      return "这件证据来自另一张工单，而这张单没有把它列为已完成的前置。";
    case "human-test-output":
      return "人上传的测试产物不能充当独立测试记录；独立验证由运行产生。";
    case "not-a-manual-order":
      return "这张单是自动执行的，交付由运行结单。";
    case "never-published":
      return "这张工单还没有发布，没有可以对照的批准文本。";
    case "order-not-running":
      return "工单当前不处于运行中，只有运行中的人工工单可以提交。";
    case "not-a-human":
      return "人工提交只能由本人发起，服务身份不能代签。";
    default:
      return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readRefusal(details: unknown): string | null {
  const record = asRecord(details);
  const value = record.refusal;
  return typeof value === "string" && value !== "" ? value : null;
}

function readEvidenceIndex(details: unknown): number | null {
  const record = asRecord(details);
  const value = record.index;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/* ------------------------------------------------------------------ */
/* Transports                                                          */
/* ------------------------------------------------------------------ */

function assertProjectId(projectId: string): string {
  const trimmed = projectId.trim();
  if (!UUID_PATTERN.test(trimmed)) {
    throw new TypeError("human-submit transport needs a project uuid");
  }
  return trimmed;
}

function assertWorkOrderId(workOrderId: string): string {
  const trimmed = workOrderId.trim();
  if (trimmed === "") throw new TypeError("human-submit transport needs a work order id");
  return trimmed;
}

function authHeaders(token: string | null | undefined, json: boolean): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (json) headers["content-type"] = "application/json";
  if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;
  return headers;
}

function statusKind(status: number): "unauthenticated" | "forbidden" | "conflict" | "invalid" | "server" | "unknown" {
  if (status === 401) return "unauthenticated";
  if (status === 403 || status === 404) return "forbidden";
  if (status === 409) return "conflict";
  if (status === 422) return "invalid";
  if (status >= 500) return "server";
  return "unknown";
}

async function parseBody(response: Response): Promise<{ record: Record<string, unknown>; text: string }> {
  const text = await response.text();
  let body: unknown;
  try {
    body = text.trim() === "" ? undefined : JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { record: asRecord(body), text };
}

function failureOf(
  response: Response,
  record: Record<string, unknown>,
  headerRequestId: string | null,
): ApiRequestError {
  const kind = statusKind(response.status);
  return new ApiRequestError({
    code: typeof record.code === "string" ? (record.code as never) : "INTERNAL",
    status: response.status,
    kind,
    message:
      typeof record.message === "string" && record.message !== ""
        ? record.message
        : toStaticMessage(kind),
    requestId: typeof record.requestId === "string" ? record.requestId : headerRequestId,
    details: record.details,
    retryable: response.status >= 500,
  });
}

function basePrefixOf(raw: string | undefined): string {
  return (raw ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
}

/**
 * POST /projects/{projectId}/work-orders/{workOrderId}/artifacts
 *
 * One file per call. The server verifies the digest and length it is given, so
 * both are sent and neither is trusted — a mismatch is the server's sentence to
 * write, not ours to paper over.
 */
export function createHumanArtifactUploader(options: {
  projectId: string;
  workOrderId: string;
  basePrefix?: string;
  fetch?: typeof globalThis.fetch;
  getAccessToken?: () => string | null | undefined;
}): HumanArtifactUploader {
  const projectId = assertProjectId(options.projectId);
  const workOrderId = assertWorkOrderId(options.workOrderId);
  const basePrefix = basePrefixOf(options.basePrefix);
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const url =
    `${basePrefix}/projects/${encodeURIComponent(projectId)}` +
    `/work-orders/${encodeURIComponent(workOrderId)}/artifacts`;

  return async function upload(request) {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: authHeaders(options.getAccessToken?.(), true),
      credentials: "same-origin",
      body: JSON.stringify({
        kind: request.kind,
        filename: request.filename,
        byteSize: request.bytes.byteLength,
        sha256: request.sha256,
        // Base64 because this transport speaks JSON; the server decodes and
        // re-hashes, so a wrong encoding shows up as a digest mismatch rather
        // than as a silently different file.
        contentBase64: toBase64(request.bytes),
        commandKey: request.commandKey,
      }),
    });
    const headerRequestId = response.headers.get("x-request-id");
    const { record } = await parseBody(response);
    if (!response.ok) throw failureOf(response, record, headerRequestId);
    const result = record.result === undefined ? record : asRecord(record.result);
    const artifact = asRecord(result.artifact);
    const artifactId = asString(artifact.id);
    if (artifactId === "") {
      throw new ApiRequestError({
        code: "INTERNAL",
        status: 500,
        kind: "server",
        message: "服务端没有返回可用的证据编号；这次上传的结果不确定，请刷新后再看。",
        requestId: headerRequestId,
        retryable: false,
      });
    }
    return {
      artifactId,
      sha256: asString(artifact.sha256, request.sha256),
      state: asString(artifact.state, "ready"),
      duplicate: result.duplicate === true,
    };
  };
}

/**
 * POST /projects/{projectId}/work-orders/{workOrderId}/human-submit
 */
export function createHumanSubmitTransport(options: {
  projectId: string;
  workOrderId: string;
  basePrefix?: string;
  fetch?: typeof globalThis.fetch;
  getAccessToken?: () => string | null | undefined;
}): HumanSubmitTransport {
  const projectId = assertProjectId(options.projectId);
  const workOrderId = assertWorkOrderId(options.workOrderId);
  const basePrefix = basePrefixOf(options.basePrefix);
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const url =
    `${basePrefix}/projects/${encodeURIComponent(projectId)}` +
    `/work-orders/${encodeURIComponent(workOrderId)}/human-submit`;

  return async function submit(request) {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: authHeaders(options.getAccessToken?.(), true),
      credentials: "same-origin",
      body: JSON.stringify({
        summary: request.summary.trim(),
        evidenceRefs: [...request.evidenceRefs],
        expectedVersion: request.expectedVersion,
        commandKey: request.commandKey,
      }),
    });
    const headerRequestId = response.headers.get("x-request-id");
    const { record } = await parseBody(response);
    if (!response.ok) throw failureOf(response, record, headerRequestId);
    const result = record.result === undefined ? record : asRecord(record.result);
    const submission = asRecord(result.submission);
    if (asString(submission.submissionId) === "") {
      throw new ApiRequestError({
        code: "INTERNAL",
        status: 500,
        kind: "server",
        message: "服务端没有返回可用的提交记录；这次提交的结果不确定，请刷新后再看。",
        requestId: headerRequestId,
        retryable: false,
      });
    }
    return {
      submission: {
        submissionId: asString(submission.submissionId),
        workOrderId: asString(submission.workOrderId, workOrderId),
        summary: asString(submission.summary),
        evidenceRefs: Array.isArray(submission.evidenceRefs)
          ? submission.evidenceRefs.filter((item): item is string => typeof item === "string")
          : [],
        evidenceHash: asString(submission.evidenceHash),
        submittedBy: asString(submission.submittedBy),
        submittedAt: asString(submission.submittedAt),
        fromState: asString(submission.fromState),
        toState: asString(submission.toState),
      },
      duplicate: result.duplicate === true,
      replayed: result.replayed === true,
    };
  };
}

/**
 * SHA-256 of the bytes, hex.
 *
 * Uses WebCrypto when the page has it and the synchronous fallback otherwise;
 * a page without WebCrypto must still be able to upload, and sending a digest we
 * did not compute would just move the mismatch to the server.
 */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto?.subtle;
  if (subtle !== undefined) {
    const digest = await subtle.digest("SHA-256", toArrayBuffer(bytes));
    return toHex(new Uint8Array(digest));
  }
  return toHex(sha256Fallback(bytes));
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

/** Small, dependency-free SHA-256 for environments without WebCrypto. */
function sha256Fallback(input: Uint8Array): Uint8Array {
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const bitLength = input.length * 8;
  const padded = new Uint8Array(((input.length + 9 + 63) >> 6) << 6);
  padded.set(input);
  padded[input.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(padded.length - 4, bitLength >>> 0, false);

  const w = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let index = 0; index < 16; index += 1) w[index] = view.getUint32(offset + index * 4, false);
    for (let index = 16; index < 64; index += 1) {
      const s0 = rotr(w[index - 15]!, 7) ^ rotr(w[index - 15]!, 18) ^ (w[index - 15]! >>> 3);
      const s1 = rotr(w[index - 2]!, 17) ^ rotr(w[index - 2]!, 19) ^ (w[index - 2]! >>> 10);
      w[index] = (w[index - 16]! + s0 + w[index - 7]! + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let index = 0; index < 64; index += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[index]! + w[index]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

function rotr(value: number, bits: number): number {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function toBase64(bytes: Uint8Array): string {
  let out = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index]!;
    const second = index + 1 < bytes.length ? bytes[index + 1]! : 0;
    const third = index + 2 < bytes.length ? bytes[index + 2]! : 0;
    out += BASE64_ALPHABET[first >> 2];
    out += BASE64_ALPHABET[((first & 0x03) << 4) | (second >> 4)];
    out += index + 1 < bytes.length ? BASE64_ALPHABET[((second & 0x0f) << 2) | (third >> 6)] : "=";
    out += index + 2 < bytes.length ? BASE64_ALPHABET[third & 0x3f] : "=";
  }
  return out;
}

export function mintCommandKey(prefix = "submit"): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID();
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/* ------------------------------------------------------------------ */
/* The form                                                            */
/* ------------------------------------------------------------------ */

export interface HumanSubmitFormProps {
  /** The order as the detail page sees it. */
  readonly workOrder: SubmittableOrder;
  /** Server-derived: the caller holds `workOrder.human`. */
  readonly canSubmit: boolean;
  /** Already-submitted record, when the page has one. */
  readonly submission?: HumanSubmitResponse | null;
  /** Optional transports; the `create*` factories when omitted and a projectId is given. */
  readonly upload?: HumanArtifactUploader;
  readonly submit?: HumanSubmitTransport;
  readonly projectId?: string;
  readonly basePrefix?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly getAccessToken?: () => string | null | undefined;
  /** Called with the accepted response so the page can refetch the order. */
  readonly onChanged?: (response: HumanSubmitResponse) => void;
  /** Called when the page must re-read the order (stale, conflict, ambiguity). */
  readonly onReload?: () => void;
}

let rowCounter = 0;
function nextRowId(): string {
  rowCounter += 1;
  return `row-${String(rowCounter)}`;
}

export function HumanSubmitForm(props: HumanSubmitFormProps): ReactElement {
  const { workOrder, canSubmit } = props;
  const [draft, setDraft] = useState<SubmissionDraft>(EMPTY_SUBMISSION);
  const [rows, setRows] = useState<readonly UploadRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<SubmitFailure | null>(null);
  const [accepted, setAccepted] = useState<HumanSubmitResponse | null>(props.submission ?? null);
  // A ref, not state: two clicks in one tick both see `busy === false` when the
  // guard is a state flag, and a double submit is exactly what this screen prevents.
  const inFlight = useRef(false);
  // Minted once per submission and kept across failures so an offline retry
  // replays the recorded submission instead of filing a second one.
  const commandKey = useRef<string | null>(null);

  const availability = submitAvailability(workOrder, canSubmit);
  const manualIds = parseEvidenceIds(draft.manualRefs);
  const evidence = collectEvidence(rows, manualIds);
  const check = readyToSubmit(rows, draft);
  const idProblems = validateEvidenceIds(manualIds);

  const uploader =
    props.upload ??
    (props.projectId === undefined
      ? null
      : createHumanArtifactUploader({
          projectId: props.projectId,
          workOrderId: workOrder.id,
          ...(props.basePrefix === undefined ? {} : { basePrefix: props.basePrefix }),
          ...(props.fetch === undefined ? {} : { fetch: props.fetch }),
          ...(props.getAccessToken === undefined ? {} : { getAccessToken: props.getAccessToken }),
        }));
  const transport =
    props.submit ??
    (props.projectId === undefined
      ? null
      : createHumanSubmitTransport({
          projectId: props.projectId,
          workOrderId: workOrder.id,
          ...(props.basePrefix === undefined ? {} : { basePrefix: props.basePrefix }),
          ...(props.fetch === undefined ? {} : { fetch: props.fetch }),
          ...(props.getAccessToken === undefined ? {} : { getAccessToken: props.getAccessToken }),
        }));

  const enabled =
    availability.submittable &&
    !busy &&
    check.ok &&
    idProblems.length === 0 &&
    transport !== null;

  // A different claim gets a different key. Editing after a failure and
  // resubmitting is a new submission, not a replay of the old one.
  const draftFingerprint = JSON.stringify([draft.summary.trim(), evidence]);
  const lastFingerprint = useRef<string | null>(null);
  useEffect(() => {
    if (lastFingerprint.current !== draftFingerprint) {
      lastFingerprint.current = draftFingerprint;
      // Editing invalidates the *pending* key but never an accepted submission:
      // one that already landed must not be resent under a fresh key.
      if (accepted === null) commandKey.current = null;
    }
  }, [draftFingerprint, accepted]);

  const setSummary = (value: string) => setDraft((current) => ({ ...current, summary: value }));
  const setManualRefs = (value: string) => setDraft((current) => ({ ...current, manualRefs: value }));

  /**
   * Files picked but not yet on the server, keyed by row.
   *
   * The bytes live here rather than in component state: a `Uint8Array` in React
   * state would be copied into every render's closure, and all this map needs to
   * survive is a failed upload so its retry button has something to send.
   */
  const pendingFiles = useRef(new Map<string, PickedFile>());

  const addFiles = (files: readonly PickedFile[]) => {
    if (files.length === 0) return;
    const added: UploadRow[] = files.map((file) => ({
      rowId: nextRowId(),
      filename: file.filename,
      kind: normaliseKind(file.kind),
      bytes: file.bytes.byteLength,
      status: "pending" as const,
      artifactId: null,
      sha256: null,
      error: null,
      retryable: false,
    }));
    for (const [index, row] of added.entries()) {
      const file = files[index];
      if (file !== undefined) pendingFiles.current.set(row.rowId, file);
    }
    setRows((current) => [...current, ...added]);
    // Kick the uploads off without waiting for a re-render: the row is already
    // in state, and uploading is per-row so one failure cannot poison the rest.
    for (const row of added) {
      void runUpload(row.rowId);
    }
  };

  const runUpload = async (rowId: string) => {
    const file = pendingFiles.current.get(rowId);
    if (uploader === null || file === undefined) return;
    setRows((current) =>
      current.map((row) => (row.rowId === rowId ? { ...row, status: "uploading", error: null } : row)),
    );
    try {
      const sha256 = await sha256Hex(file.bytes);
      const response = await uploader({
        workOrderId: workOrder.id,
        kind: normaliseKind(file.kind),
        filename: file.filename,
        bytes: file.bytes,
        sha256,
        commandKey: mintCommandKey("upload"),
      });
      setRows((current) =>
        current.map((row) =>
          row.rowId === rowId
            ? { ...row, status: "ready", artifactId: response.artifactId, sha256: response.sha256, error: null }
            : row,
        ),
      );
      // The bytes are no longer needed once the server has them.
      pendingFiles.current.delete(rowId);
    } catch (error) {
      const classified = classifyUploadFailure(error);
      // The file stays in the map: this is what makes "单独重试该文件" possible
      // without asking the person to find it in their file manager again.
      setRows((current) =>
        current.map((row) =>
          row.rowId === rowId
            ? { ...row, status: "failed", error: classified.message, retryable: classified.retryable }
            : row,
        ),
      );
    }
  };

  const retryRow = (rowId: string) => {
    if (!pendingFiles.current.has(rowId)) return;
    void runUpload(rowId);
  };

  const removeRow = (rowId: string) => {
    pendingFiles.current.delete(rowId);
    setRows((current) => current.filter((row) => row.rowId !== rowId));
  };

  const doSubmit = async () => {
    if (!enabled || transport === null) return;
    if (inFlight.current) return;
    inFlight.current = true;
    commandKey.current ??= mintCommandKey();
    setBusy(true);
    setFailure(null);
    try {
      const response = await transport({
        summary: draft.summary.trim(),
        evidenceRefs: evidence,
        expectedVersion: workOrder.version,
        commandKey: commandKey.current,
      });
      setAccepted(response);
      setDraft(EMPTY_SUBMISSION);
      pendingFiles.current.clear();
      setRows([]);
      commandKey.current = null;
      props.onChanged?.(response);
    } catch (error) {
      const classified = classifySubmitFailure(error);
      setFailure(classified);
      if (classified.reloadRequired) props.onReload?.();
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const summaryLength = draft.summary.trim().length;

  return (
    <section className="human-submit" aria-labelledby="human-submit-heading" data-testid="human-submit">
      <header className="human-submit-header">
        <h3 id="human-submit-heading">提交审核</h3>
        <p className="human-submit-mode" data-testid="human-submit-mode">
          {MODE_LABELS[workOrder.mode] ?? workOrder.mode} · 版本 {workOrder.version}
        </p>
      </header>

      {accepted === null ? null : (
        <p className="human-submit-accepted" data-testid="human-submit-accepted">
          {submittedNotice(accepted, "你")}
        </p>
      )}

      {availability.submittable ? (
        <div className="human-submit-form" data-testid="human-submit-form">
          <label className="human-submit-field">
            <span>交付说明</span>
            <textarea
              data-testid="human-submit-summary"
              value={draft.summary}
              rows={4}
              maxLength={MAX_SUBMIT_SUMMARY_LENGTH + 200}
              onChange={(event) => setSummary(event.target.value)}
              placeholder="说清楚交付了什么、在哪里能核对；不要写成状态标签。"
            />
          </label>
          <p className="human-submit-count" data-testid="human-submit-count">
            {summaryLength} / {MAX_SUBMIT_SUMMARY_LENGTH} 字
          </p>

          <div className="human-submit-uploads" data-testid="human-submit-uploads">
            <h4>证据文件</h4>
            <p className="human-submit-hint">
              每个文件单独上传，失败的那个可以单独重试，其余不受影响。人上传的文件只是佐证：它不是独立测试记录，也不是签署。
            </p>
            <input
              type="file"
              multiple
              data-testid="human-submit-file"
              onChange={(event) => {
                const list = event.target.files;
                const picked: File[] = [];
                for (let index = 0; index < (list?.length ?? 0); index += 1) {
                  const file = list?.[index];
                  if (file !== undefined) picked.push(file);
                }
                // Clear the input so picking the same file again still fires
                // `onChange` — otherwise a retry by re-selecting is silently a
                // no-op and the row can never be fixed.
                event.target.value = "";
                void pickFiles(picked).then(addFiles);
              }}
            />
            {rows.length === 0 ? (
              <p data-testid="human-submit-no-files">还没有文件。至少附一件证据才能提交。</p>
            ) : (
              <ul className="human-submit-rows">
                {rows.map((row) => (
                  <li
                    key={row.rowId}
                    data-testid="human-submit-row"
                    data-status={row.status}
                    data-artifact={row.artifactId ?? ""}
                  >
                    <span className="human-submit-row-name">{row.filename}</span>
                    <span className="human-submit-row-kind">{KIND_LABELS[row.kind] ?? row.kind}</span>
                    <span className="human-submit-row-status">{ROW_STATUS_LABELS[row.status]}</span>
                    {row.error === null ? null : (
                      <span className="human-submit-row-error" data-testid="human-submit-row-error">
                        {row.error}
                      </span>
                    )}
                    {row.status === "failed" ? (
                      <button
                        type="button"
                        data-testid="human-submit-row-retry"
                        data-row={row.rowId}
                        onClick={() => retryRow(row.rowId)}
                      >
                        重试这个文件
                      </button>
                    ) : null}
                    <button
                      type="button"
                      data-testid="human-submit-row-remove"
                      data-row={row.rowId}
                      onClick={() => removeRow(row.rowId)}
                    >
                      移除
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <label className="human-submit-field">
            <span>已有证据编号（可留空，用空格或逗号分隔）</span>
            <textarea
              data-testid="human-submit-manual-refs"
              value={draft.manualRefs}
              rows={2}
              onChange={(event) => setManualRefs(event.target.value)}
              placeholder="例如：已经上传过的截图或前置工单的交付物"
            />
          </label>

          <p className="human-submit-evidence" data-testid="human-submit-evidence-count">
            将提交 {evidence.length} 件证据
            {evidence.length > MAX_EVIDENCE_REFS ? `（超过上限 ${MAX_EVIDENCE_REFS}）` : ""}
          </p>

          <div className="human-submit-actions">
            <button
              type="button"
              data-testid="human-submit-button"
              disabled={!enabled}
              onClick={() => {
                void doSubmit();
              }}
            >
              {busy ? "提交中…" : "提交审核"}
            </button>
          </div>

          {check.problems.length === 0 && idProblems.length === 0 ? null : (
            <ul className="human-submit-refusal" data-testid="human-submit-problems">
              {idProblems.map((problem) => (
                <li key={problem}>{problem}</li>
              ))}
              {check.problems.map((problem) => (
                <li key={problem}>{problem}</li>
              ))}
            </ul>
          )}

          {uploader === null || transport === null ? (
            <p className="human-submit-refusal" data-testid="human-submit-no-transport">
              没有可用的提交通道：请从工单详情页进入，或传入 upload 与 submit。
            </p>
          ) : null}
        </div>
      ) : (
        <p className="human-submit-refusal" data-testid="human-submit-refusal">
          {availability.reason}
        </p>
      )}

      {failure === null ? null : (
        <div className="human-submit-failure" data-testid="human-submit-failure" role="alert">
          <p data-testid="human-submit-failure-message">{failure.message}</p>
          {refusalSentence(failure.refusal) === null ? null : (
            <p data-testid="human-submit-failure-refusal">{refusalSentence(failure.refusal)}</p>
          )}
          {failure.evidenceIndex === null ? null : (
            <p data-testid="human-submit-failure-index">
              问题出在第 {failure.evidenceIndex + 1} 条证据上。
            </p>
          )}
          {failure.reloadRequired ? (
            <button type="button" data-testid="human-submit-reload" onClick={() => props.onReload?.()}>
              重新读取工单
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}

export const ROW_STATUS_LABELS: Readonly<Record<UploadRow["status"], string>> = {
  pending: "待上传",
  uploading: "上传中",
  ready: "已就绪",
  failed: "上传失败",
};

export interface UploadFailure {
  readonly message: string;
  readonly retryable: boolean;
}

/**
 * Describe a failed upload without touching the rest of the form.
 *
 * The message says whether the file can be retried, because those need
 * different actions: a timeout gets "再按一次", a 403 gets "找管理员".
 */
export function classifyUploadFailure(error: unknown): UploadFailure {
  if (!(error instanceof ApiRequestError)) {
    return { message: "上传失败，请稍后重试。", retryable: true };
  }
  if (error.kind === "network" || error.kind === "timeout" || error.kind === "unavailable") {
    return {
      message: "上传时网络中断；文件没有落盘，可以直接重试这个文件。",
      retryable: true,
    };
  }
  if (error.code === "FORBIDDEN" || error.kind === "forbidden") {
    return { message: error.message, retryable: false };
  }
  if (error.kind === "server" || error.status >= 500) {
    return { message: "服务暂时不可用；文件没有落盘，稍后可以重试。", retryable: true };
  }
  if (error.code === "CONFLICT") {
    return { message: error.message, retryable: false };
  }
  return { message: toDisplayMessage(error), retryable: false };
}

/**
 * Read the picked files into memory.
 *
 * Exported so a test can feed bytes without a real `File`, and so the browser
 * path has one place that touches `File.arrayBuffer` — the only API that yields
 * the exact bytes we then hash and upload.
 */
export async function pickFiles(files: readonly File[]): Promise<PickedFile[]> {
  const out: PickedFile[] = [];
  for (const file of files) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    out.push({ filename: file.name, kind: "attachment", bytes });
  }
  return out;
}
