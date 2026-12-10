/**
 * Attaching evidence to work a person is doing by hand.
 *
 * A manual order has no runner, so nothing arrives from the machine side: no
 * patch, no log, no test output. Whatever supports the claim "this is done"
 * has to be handed in by the person doing it — a screenshot of the accepted
 * screen, a log pasted out of a terminal, a note written down. RP-W10 opened
 * the order (`ready → running`), RP-W11 records progress, RP-W12 submits for
 * review; this module is where the bytes come from.
 *
 * Six rules shape it.
 *
 * 1. **The order must be a manual one, and it must be running.** The storage
 *    layer (RP-G09) accepts a human upload as long as the uploader is the
 *    person who pressed start — it has no opinion about the order. That is the
 *    right shape for a generic artifact service but the wrong shape for
 *    evidence: attaching a screenshot to a `ready` order describes work that
 *    has not begun, and attaching one to a `review` order is an attempt to
 *    change the submission after the fact. Both are 409, with the state, so the
 *    screen can say which wrong moment it is.
 *
 * 2. **Only the person on the order may attach.** The owner is read from the
 *    timeline, not from a column: `work_orders` deliberately has no assignee
 *    (RP-W02), and the only record of who picked the work up is the
 *    `human_started` event. Handing that id to the guard means
 *    `artifact.uploadHuman` actually refuses other people instead of comparing
 *    the principal against itself.
 *
 * 3. **The checks run twice: before the bytes and after them.** A 200 MB upload
 *    takes minutes. Somebody can revoke the person's membership, cancel the
 *    order, or reassign it while the stream is still arriving. Re-checking only
 *    at the start publishes evidence for a state that no longer exists;
 *    re-checking only at the end means having buffered a file we were never
 *    going to keep. So the door is checked before staging *and* inside the
 *    publishing transaction, and the staging file is discarded if the second
 *    check fails.
 *
 * 4. **Quotas are refused before the bytes land.** A project-wide and a
 *    per-order byte budget, both checked before `stage()`: refusing after
 *    receiving 200 MB costs the disk and tells the person nothing new. The
 *    remaining budget is what gets passed down as the streaming limit, so an
 *    oversized upload stops early instead of filling the volume.
 *
 * 5. **The same bytes twice are one artifact.** `(work_order_id, sha256, kind)`
 *    already has a partial unique index from RP-G09 for the human side. A
 *    double click, a retried request, or a person re-uploading after a refresh
 *    all resolve to the record that exists, and the fresh copy is discarded —
 *    the report must not grow a duplicate row for every impatient second.
 *
 * 6. **An attachment is supporting evidence, not a verdict.** This module never
 *    moves the order, never marks anything verified and never touches the
 *    acceptance record. Independent testing and final sign-off are RP-V04 and
 *    RP-V07; a person who uploads a screenshot has added a document, not a
 *    conclusion.
 *
 * What this module does not do:
 *
 * - It does not compute or store a second hash. RP-G09 already returns the
 *   digest of the bytes it actually received, and that value is what gets
 *   recorded — the client's declaration is verified against it, never trusted
 *   over it.
 * - It does not delete anything. Artifacts are evidence; withdrawing one is a
 *   retention decision (RP-O0x), not an edit.
 * - It does not accept run products. Those come through `ingestRunArtifact`
 *   with a lease; a person holding the browser cannot mint a run artifact.
 */

import { randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";

import type { WorkOrderState } from "@rotaryphone/domain";

import {
  ARTIFACT_HUMAN_PERMISSION,
  MAX_ARTIFACT_BYTES,
  artifactStorageKey,
  type ArtifactKind,
  type ArtifactRecord,
  type ArtifactStore,
  type StagedBytes,
} from "../artifacts/ingest.ts";
import { requireProjectRole } from "../auth/project-guard.ts";
import type { ProjectGuardDeps } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { canonicalJson, hashRequest, withReceipt } from "../db/command-receipt.ts";
import { withTransaction } from "../db/pool.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { ApiError, apiError } from "../http/errors.ts";
import { HUMAN_START_EVENT } from "./human-start.ts";

/**
 * Uploading evidence for your own manual order.
 *
 * `artifact.uploadHuman` and not `workOrder.write`: attaching a file is not
 * editing the order. It is also human-only at the guard level, so a coordinator
 * service granted every dispatch permission still cannot fabricate a person's
 * evidence.
 */
export const HUMAN_ARTIFACT_PERMISSION = ARTIFACT_HUMAN_PERMISSION;

/** Only manual orders have a person's evidence to attach. */
export const HUMAN_ARTIFACT_MODE = "manual" as const;

/** Evidence describes work in flight; nothing else is a moment for it. */
export const HUMAN_ARTIFACT_STATES: readonly WorkOrderState[] = ["running"];

/**
 * Kinds a person may attach.
 *
 * `patch` and `bundle` are machine products — a human-supplied patch would be
 * indistinguishable from a runner's in every downstream query, and the delivery
 * review treats the two differently. `attachment` is the general case (a zip, a
 * PDF, a spreadsheet); `screenshot`, `log` and `report` exist because the
 * review screen groups them separately.
 */
export const HUMAN_ARTIFACT_KINDS: readonly ArtifactKind[] = [
  "attachment",
  "screenshot",
  "log",
  "report",
];

/** Per-project budget for human evidence. */
export const PROJECT_ARTIFACT_BYTE_QUOTA = 2 * 1024 * 1024 * 1024;

/** Per-order budget. An order that needs more than this is really a deliverable. */
export const ORDER_ARTIFACT_BYTE_QUOTA = 512 * 1024 * 1024;

/** Count caps, so a script cannot fill the quota with a million empty-ish files. */
export const MAX_HUMAN_ARTIFACTS_PER_ORDER = 100;
export const MAX_HUMAN_ARTIFACTS_PER_PROJECT = 2000;

export const HUMAN_ARTIFACT_EVENT = "work_order.human_artifact" as const;

export const MAX_ARTIFACT_FILENAME_LENGTH = 255;
export const MAX_ARTIFACT_NOTE_LENGTH = 500;

/** Every way this command can say no, spelled out so callers can branch. */
export const HUMAN_ARTIFACT_REFUSALS = [
  "not-a-human",
  "not-a-manual-order",
  "order-not-running",
  "never-started",
  "not-the-owner",
  "kind-not-allowed",
  "quota-exceeded",
  "empty-stream",
  "declaration-mismatch",
  "withdrawn-during-upload",
] as const;
export type HumanArtifactRefusal = (typeof HUMAN_ARTIFACT_REFUSALS)[number];

export interface HumanArtifactInput {
  workOrderId: string;
  /** Digest the client believes it is sending. Verified, never trusted. */
  sha256: string;
  /** Length the client believes it is sending. Verified, never trusted. */
  byteSize: number;
  kind: ArtifactKind;
  filename: string;
  contentType?: string;
  /** Optional free-text note kept in the timeline event, not on the artifact. */
  note?: string;
  /**
   * Idempotency key. Optional: the same bytes for the same order are already
   * deduplicated by the partial unique index, so a missing key costs a
   * discarded staging file, not a duplicate row.
   */
  commandKey?: string;
}

export interface HumanArtifactResult {
  artifact: ArtifactRecord;
  /** True when identical bytes were already attached; the new copy was discarded. */
  reused: boolean;
  /** True when the whole command was a receipt replay. */
  replayed: boolean;
  /** Bytes thrown away because the copy was a duplicate. */
  discardedBytes: number;
  /** Remaining project budget after this upload, for the upload screen. */
  projectBytesRemaining: number;
  /** Remaining order budget after this upload. */
  orderBytesRemaining: number;
}

export interface HumanArtifactDeps extends ProjectGuardDeps {
  store: ArtifactStore;
  newId?: () => string;
  now?: () => Date;
  /** Overridable so tests can prove the refusal without writing 2 GB. */
  projectByteQuota?: number;
  orderByteQuota?: number;
}

/** What a review screen needs to show about one order's human evidence. */
export interface HumanArtifactListing {
  workOrderId: string;
  artifacts: readonly ArtifactRecord[];
  /** Total bytes of ready human artifacts on this order. */
  usedBytes: number;
  quotaBytes: number;
}

interface OrderRow {
  id: string;
  state: string;
  mode: string;
  version: number;
}

type Reader = Pick<Pool, "query"> | Pick<PoolClient, "query">;

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* ================================================================== */
/* 校验                                                                */
/* ================================================================== */

function assertUuid(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !UUID_PATTERN.test(raw)) {
    throw apiError.validation(`${field} 必须是 UUID`, { field });
  }
  return raw;
}

function assertSha256(raw: unknown): string {
  if (typeof raw !== "string" || !SHA256_PATTERN.test(raw)) {
    throw apiError.validation("sha256 必须是 64 位小写十六进制", { field: "sha256" });
  }
  return raw;
}

function assertByteSize(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) {
    throw apiError.validation("byteSize 必须是正整数字节数", { field: "byteSize" });
  }
  if (raw > MAX_ARTIFACT_BYTES) {
    throw apiError.validation(`单个制品不能超过 ${MAX_ARTIFACT_BYTES} 字节`, {
      field: "byteSize",
      maxBytes: MAX_ARTIFACT_BYTES,
    });
  }
  return raw;
}

function assertKind(raw: unknown): ArtifactKind {
  if (
    typeof raw !== "string" ||
    !(HUMAN_ARTIFACT_KINDS as readonly string[]).includes(raw)
  ) {
    throw apiError.validation(`kind 必须是 ${HUMAN_ARTIFACT_KINDS.join(" / ")} 之一`, {
      field: "kind",
      allowed: [...HUMAN_ARTIFACT_KINDS],
      reason: "kind-not-allowed" satisfies HumanArtifactRefusal,
    });
  }
  return raw as ArtifactKind;
}

function assertFilename(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation("filename 不能为空", { field: "filename" });
  }
  const name = raw.trim();
  if (name.length > MAX_ARTIFACT_FILENAME_LENGTH) {
    throw apiError.validation(`filename 不能超过 ${MAX_ARTIFACT_FILENAME_LENGTH} 个字符`, {
      field: "filename",
    });
  }
  // A filename is a label, not a path. Anything with a separator in it is
  // either a mistake or an attempt to steer the storage key.
  if (name.includes("/") || name.includes("\\") || name === "." || name === "..") {
    throw apiError.validation("filename 只能是文件名，不能包含路径分隔符", {
      field: "filename",
    });
  }
  // `ingest.ts` already refused control characters here; this copy did not, and
  // the name ends up in a `Content-Disposition` header on download.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw apiError.validation("filename 不能包含控制字符", { field: "filename" });
  }
  return name;
}

/** A media type, matching `ingest.ts` — this used to accept anything at all. */
const MIME_TYPE_PATTERN =
  /^[\w.+-]+\/[\w.+-]+(;[ \t]*[\w.+-]+=(\"[^\"\r\n\u0000-\u001f\u2028\u2029]*\"|[\w.+-]+))*[ \t]*$/;

function assertContentType(raw: unknown): string {
  if (raw === undefined || raw === null) return "application/octet-stream";
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation("contentType 必须是非空字符串", { field: "contentType" });
  }
  const trimmed = raw.trim();
  if (trimmed.length > 200) {
    throw apiError.validation("contentType 不能超过 200 个字符", { field: "contentType" });
  }
  // 这个值会原样写进下载响应头。含回车换行的值会让 node 抛
  // `ERR_INVALID_CHAR`，把每一次下载都变成 500，严格说还可能注入响应头。
  if (!MIME_TYPE_PATTERN.test(trimmed)) {
    throw apiError.validation("contentType 不是合法的 MIME 类型", { field: "contentType" });
  }
  return trimmed;
}

function assertNote(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw apiError.validation("note 必须是字符串", { field: "note" });
  }
  const text = raw.trim();
  if (text.length > MAX_ARTIFACT_NOTE_LENGTH) {
    throw apiError.validation(`note 不能超过 ${MAX_ARTIFACT_NOTE_LENGTH} 个字符`, {
      field: "note",
    });
  }
  return text === "" ? null : text;
}

function assertCommandKey(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation("commandKey 必须是非空字符串", { field: "commandKey" });
  }
  return raw;
}

/* ================================================================== */
/* 读                                                                  */
/* ================================================================== */

async function readOrder(
  reader: Reader,
  projectId: string,
  workOrderId: string,
): Promise<OrderRow | null> {
  const { rows } = await reader.query<OrderRow>(
    `SELECT id, state, mode, version
       FROM work_orders
      WHERE project_id = $1 AND id = $2`,
    [projectId, workOrderId],
  );
  return rows[0] ?? null;
}

/**
 * Who pressed start on this manual order.
 *
 * `null` means nobody did — the order is `ready` (or was moved by hand) and
 * there is no person whose evidence it would be. That is a different answer
 * from "somebody else did", which the guard turns into a 403.
 */
async function readStartedBy(
  reader: Reader,
  projectId: string,
  workOrderId: string,
): Promise<string | null> {
  const { rows } = await reader.query<{ summary: Record<string, unknown> }>(
    `SELECT summary
       FROM project_events
      WHERE project_id = $1 AND resource_id = $2 AND type = $3
      ORDER BY seq DESC
      LIMIT 1`,
    [projectId, workOrderId, HUMAN_START_EVENT],
  );
  const startedBy = rows[0]?.summary["startedBy"];
  return typeof startedBy === "string" && startedBy !== "" ? startedBy : null;
}

async function readUsage(
  reader: Reader,
  projectId: string,
  workOrderId: string,
): Promise<{ projectBytes: number; projectCount: number; orderBytes: number; orderCount: number }> {
  const { rows } = await reader.query<{
    project_bytes: string;
    project_count: string;
    order_bytes: string;
    order_count: string;
  }>(
    `SELECT
       COALESCE(SUM(byte_size), 0)::text AS project_bytes,
       COUNT(*)::text                     AS project_count,
       COALESCE(SUM(byte_size) FILTER (WHERE work_order_id = $2), 0)::text AS order_bytes,
       COUNT(*) FILTER (WHERE work_order_id = $2)::text                    AS order_count
     FROM artifacts
    WHERE project_id = $1 AND run_id IS NULL AND state <> 'failed'`,
    [projectId, workOrderId],
  );
  const row = rows[0];
  return {
    projectBytes: Number(row?.project_bytes ?? 0),
    projectCount: Number(row?.project_count ?? 0),
    orderBytes: Number(row?.order_bytes ?? 0),
    orderCount: Number(row?.order_count ?? 0),
  };
}

const ARTIFACT_COLUMNS = `id, project_id, run_id, work_order_id, actor_id, uploaded_by,
       source, kind, filename, byte_size::text AS byte_size, sha256, content_type,
       storage_key, state, failure_reason, failure_detail, created_at, ready_at`;

interface ArtifactRow {
  id: string;
  project_id: string;
  run_id: string | null;
  work_order_id: string;
  actor_id: string | null;
  uploaded_by: string;
  source: string;
  kind: string;
  filename: string;
  byte_size: string;
  sha256: string;
  content_type: string;
  storage_key: string;
  state: string;
  failure_reason: string | null;
  failure_detail: string | null;
  created_at: Date;
  ready_at: Date | null;
}

function toRecord(row: ArtifactRow): ArtifactRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    runId: row.run_id,
    workOrderId: row.work_order_id,
    actorId: row.actor_id,
    uploadedBy: row.uploaded_by,
    source: row.source as ArtifactRecord["source"],
    kind: row.kind as ArtifactKind,
    filename: row.filename,
    byteSize: Number(row.byte_size),
    sha256: row.sha256,
    contentType: row.content_type,
    storageKey: row.storage_key,
    state: row.state as ArtifactRecord["state"],
    failureReason: row.failure_reason,
    failureDetail: row.failure_detail,
    createdAt: row.created_at.toISOString(),
    readyAt: row.ready_at === null ? null : row.ready_at.toISOString(),
  };
}

/* ================================================================== */
/* 准入                                                                */
/* ================================================================== */

/**
 * The pre-flight door.
 *
 * Split out because it runs twice — once before staging and once inside the
 * publishing transaction — and the two calls must ask exactly the same
 * questions. Anything that drifts between them is a hole where a revoked
 * membership still publishes.
 */
async function admit(
  deps: HumanArtifactDeps,
  principal: Principal,
  projectId: string,
  order: OrderRow,
  reader: Reader,
): Promise<void> {
  if (order.mode !== HUMAN_ARTIFACT_MODE) {
    throw apiError.validation("自动执行的工单没有人工证据，请走运行产物上传", {
      field: "mode",
      mode: order.mode,
      reason: "not-a-manual-order" satisfies HumanArtifactRefusal,
    });
  }

  const startedBy = await readStartedBy(reader, projectId, order.id);
  if (startedBy === null) {
    throw new ApiError(
      "DEPENDENCY_NOT_READY",
      "这张人工工单还没有被任何人开工，先开工再附证据",
      { workOrderId: order.id, reason: "never-started" satisfies HumanArtifactRefusal },
    );
  }

  await requireProjectRole(deps, principal, projectId, HUMAN_ARTIFACT_PERMISSION, {
    humanAssignee: startedBy,
  });

  if (!HUMAN_ARTIFACT_STATES.includes(order.state as WorkOrderState)) {
    throw new ApiError(
      "CONFLICT",
      `工单当前处于 ${order.state}，只有进行中的人工作业才能附证据`,
      {
        workOrderId: order.id,
        state: order.state,
        allowed: [...HUMAN_ARTIFACT_STATES],
        reason: "order-not-running" satisfies HumanArtifactRefusal,
      },
    );
  }
}

/**
 * Byte and count budgets, both scopes.
 *
 * Deliberately counted from `state <> 'failed'`: a failed row records a
 * rejected attempt, and counting it would let a person exhaust their budget by
 * uploading the wrong file repeatedly.
 */
function assertWithinQuota(
  deps: HumanArtifactDeps,
  order: OrderRow,
  usage: {
    projectBytes: number;
    projectCount: number;
    orderBytes: number;
    orderCount: number;
  },
): void {
  const projectQuota = deps.projectByteQuota ?? PROJECT_ARTIFACT_BYTE_QUOTA;
  const orderQuota = deps.orderByteQuota ?? ORDER_ARTIFACT_BYTE_QUOTA;

  if (usage.projectCount >= MAX_HUMAN_ARTIFACTS_PER_PROJECT) {
    throw quotaError("项目人工制品数量已达上限", {
      scope: "project",
      count: usage.projectCount,
      limit: MAX_HUMAN_ARTIFACTS_PER_PROJECT,
    });
  }
  if (usage.orderCount >= MAX_HUMAN_ARTIFACTS_PER_ORDER) {
    throw quotaError("这张工单的制品数量已达上限", {
      scope: "order",
      count: usage.orderCount,
      limit: MAX_HUMAN_ARTIFACTS_PER_ORDER,
      workOrderId: order.id,
    });
  }
  if (usage.projectBytes >= projectQuota) {
    throw quotaError("项目的人工证据配额已用完", {
      scope: "project",
      usedBytes: usage.projectBytes,
      quotaBytes: projectQuota,
    });
  }
  if (usage.orderBytes >= orderQuota) {
    throw quotaError("这张工单的人工证据配额已用完", {
      scope: "order",
      usedBytes: usage.orderBytes,
      quotaBytes: orderQuota,
      workOrderId: order.id,
    });
  }
}

function quotaError(message: string, details: Record<string, unknown>): ApiError {
  return new ApiError("VALIDATION_FAILED", message, {
    ...details,
    reason: "quota-exceeded" satisfies HumanArtifactRefusal,
  });
}

/** How many more bytes this upload may take before it hits either budget. */
function remainingBudget(
  deps: HumanArtifactDeps,
  usage: { projectBytes: number; orderBytes: number },
): number {
  const projectQuota = deps.projectByteQuota ?? PROJECT_ARTIFACT_BYTE_QUOTA;
  const orderQuota = deps.orderByteQuota ?? ORDER_ARTIFACT_BYTE_QUOTA;
  return Math.max(0, Math.min(projectQuota - usage.projectBytes, orderQuota - usage.orderBytes));
}

/* ================================================================== */
/* 上传                                                                */
/* ================================================================== */

/**
 * Attach one piece of evidence to a running manual order.
 *
 * Order of operations, and why:
 *
 *  1. identity — a service principal is refused before anything is read, so a
 *     misconfigured grant produces 403 and not a half-done upload;
 *  2. the order — 404 if it is not this project's, because "exists but not
 *     yours" is information we do not give out;
 *  3. the door (`admit`) — mode, owner, state, all three before the bytes;
 *  4. quota — before staging, so an oversized upload costs nothing;
 *  5. stage — bounded by the smaller of the single-file limit and the
 *     remaining budget;
 *  6. the declaration — the digest of what arrived must match what was
 *     promised, otherwise nothing is published;
 *  7. publish — inside one transaction, re-running `admit` and the quota
 *     check, then insert, move the file, mark ready, write the event.
 */
export async function attachHumanArtifact(
  deps: HumanArtifactDeps,
  principal: Principal,
  projectId: string,
  stream: AsyncIterable<Uint8Array>,
  input: HumanArtifactInput,
): Promise<HumanArtifactResult> {
  if (principal.kind !== "human") {
    throw apiError.forbidden("人工证据只能由本人上传，受托服务不能代传");
  }
  const project = assertUuid(projectId, "projectId");
  const workOrderId = assertUuid(input.workOrderId, "workOrderId");
  const sha256 = assertSha256(input.sha256);
  const byteSize = assertByteSize(input.byteSize);
  const kind = assertKind(input.kind);
  const filename = assertFilename(input.filename);
  const contentType = assertContentType(input.contentType);
  const note = assertNote(input.note);
  const commandKey = assertCommandKey(input.commandKey);
  const newId = deps.newId ?? (() => randomUUID());

  const order = await readOrder(deps.pool, project, workOrderId);
  if (order === null) throw apiError.notFound("工单不存在或无权访问");

  await admit(deps, principal, project, order, deps.pool);

  const before = await readUsage(deps.pool, project, workOrderId);
  assertWithinQuota(deps, order, before);

  const limit = Math.min(MAX_ARTIFACT_BYTES, remainingBudget(deps, before));
  if (byteSize > limit) {
    throw quotaError(`剩余配额不够：本次声明 ${byteSize} 字节，可用 ${limit} 字节`, {
      scope: "upload",
      declaredBytes: byteSize,
      availableBytes: limit,
      workOrderId,
    });
  }

  // The stream is cut at whichever is smaller: the single-file ceiling or what
  // is left of the budget. Passing the declared size down would let a client
  // that lied about it write past both.
  const staged = await deps.store.stage(stream, limit);

  if (staged.byteSize === 0) {
    await deps.store.discard(staged.stagingKey);
    throw new ApiError("VALIDATION_FAILED", "附件内容为空", {
      reason: "empty-stream" satisfies HumanArtifactRefusal,
      workOrderId,
    });
  }

  if (staged.sha256 !== sha256 || staged.byteSize !== byteSize) {
    await deps.store.discard(staged.stagingKey);
    const reason = staged.sha256 !== sha256 ? "sha256" : "byteSize";
    throw new ApiError("VALIDATION_FAILED", "附件与声明不一致，已拒收", {
      reason: "declaration-mismatch" satisfies HumanArtifactRefusal,
      field: reason,
      declaredSha256: sha256,
      actualSha256: staged.sha256,
      declaredByteSize: byteSize,
      actualByteSize: staged.byteSize,
      workOrderId,
    });
  }

  const storageKey = artifactStorageKey({ projectId: project, runId: null, workOrderId, sha256 });

  try {
    const outcome = await withTransaction(deps.pool, async (client) => {
      const write = async (): Promise<{
        artifact: ArtifactRecord;
        reused: boolean;
        discardedBytes: number;
        projectBytes: number;
        orderBytes: number;
      }> => {
        // The door again, now that the bytes are in. A membership revoked, an
        // order canceled or a different person assigned while the stream was
        // arriving all have to stop the publish here.
        const fresh = await readOrder(client, project, workOrderId);
        if (fresh === null) {
          throw new ApiError(
            "CONFLICT",
            "上传期间工单已不存在，本次上传不再发布",
            { workOrderId, reason: "withdrawn-during-upload" satisfies HumanArtifactRefusal },
          );
        }
        try {
          await admit(deps, principal, project, fresh, client);
        } catch (error) {
          if (error instanceof ApiError) {
            throw new ApiError(
              "CONFLICT",
              `上传期间工单状态变化（${error.message}），本次上传不再发布`,
              {
                workOrderId,
                reason: "withdrawn-during-upload" satisfies HumanArtifactRefusal,
                originalCode: error.code,
              },
            );
          }
          throw error;
        }

        const usage = await readUsage(client, project, workOrderId);
        assertWithinQuota(deps, fresh, usage);

        const existing = await client.query<ArtifactRow>(
          `SELECT ${ARTIFACT_COLUMNS}
             FROM artifacts
            WHERE work_order_id = $1 AND run_id IS NULL
              AND sha256 = $2 AND kind = $3 AND state <> 'failed'`,
          [workOrderId, sha256, kind],
        );
        const found = existing.rows[0];
        if (found !== undefined) {
          return {
            artifact: toRecord(found),
            reused: true,
            discardedBytes: staged.byteSize,
            projectBytes: usage.projectBytes,
            orderBytes: usage.orderBytes,
          };
        }

        const record = await publishInside(client, deps, {
          projectId: project,
          workOrderId,
          principalId: principal.id,
          declaration: { sha256, byteSize, kind, filename, contentType },
          staged,
          storageKey,
          newId: newId(),
        });

        // The timeline entry is written here rather than by the caller so that
        // the no-commandKey path gets it too: an upload without an idempotency
        // key is still an upload, and the order's timeline is where the next
        // reviewer looks.
        await appendProjectEvent(client, {
          projectId: project,
          type: HUMAN_ARTIFACT_EVENT,
          resourceId: workOrderId,
          version: fresh.version,
          summary: {
            workOrderId,
            artifactId: record.id,
            kind,
            sha256,
            byteSize: staged.byteSize,
            filename,
            uploadedBy: principal.id,
            note,
          },
        });

        return {
          artifact: record,
          reused: false,
          discardedBytes: 0,
          projectBytes: usage.projectBytes + staged.byteSize,
          orderBytes: usage.orderBytes + staged.byteSize,
        };
      };

      if (commandKey === undefined) {
        const written = await write();
        return { ...written, replayed: false };
      }

      const fingerprint = hashRequest(
        canonicalJson({
          projectId: project,
          workOrderId,
          sha256,
          byteSize,
          kind,
          filename,
          note,
        }),
      );
      const receipt = await withReceipt(
        client,
        {
          projectId: project,
          principalId: principal.id,
          operation: "workOrder.humanArtifact",
          resourceId: workOrderId,
        },
        commandKey,
        fingerprint,
        // `write` already wrote the timeline entry, so the receipted path and
        // the plain path record exactly the same thing — a replay returns the
        // stored receipt and writes nothing.
        write,
      );
      return { ...receipt.value, replayed: receipt.replayed };
    });

    // A staging file that still exists was never promoted: either the copy was
    // a duplicate or the whole command was a receipt replay. Either way it is
    // this request's bytes and nobody else will ever read them.
    if (await deps.store.exists(staged.stagingKey)) {
      await deps.store.discard(staged.stagingKey);
    }

    const projectQuota = deps.projectByteQuota ?? PROJECT_ARTIFACT_BYTE_QUOTA;
    const orderQuota = deps.orderByteQuota ?? ORDER_ARTIFACT_BYTE_QUOTA;
    return {
      artifact: outcome.artifact,
      reused: outcome.reused,
      replayed: outcome.replayed,
      discardedBytes: outcome.discardedBytes,
      projectBytesRemaining: Math.max(0, projectQuota - outcome.projectBytes),
      orderBytesRemaining: Math.max(0, orderQuota - outcome.orderBytes),
    };
  } catch (error) {
    if (await deps.store.exists(staged.stagingKey)) {
      await deps.store.discard(staged.stagingKey);
    }
    throw error;
  }
}

/**
 * The publishing half: insert pending, move the file, mark ready, write the
 * event.
 *
 * The move happens before COMMIT on purpose. If COMMIT fails we leave an
 * orphaned file the reaper can find; the other order would leave a `ready` row
 * pointing at bytes that do not exist, which is a 500 on download rather than a
 * cleanup task.
 */
async function publishInside(
  client: PoolClient,
  deps: HumanArtifactDeps,
  params: {
    projectId: string;
    workOrderId: string;
    principalId: string;
    declaration: {
      sha256: string;
      byteSize: number;
      kind: ArtifactKind;
      filename: string;
      contentType: string;
    };
    staged: StagedBytes;
    storageKey: string;
    newId: string;
  },
): Promise<ArtifactRecord> {
  const inserted = await client.query<ArtifactRow>(
    `INSERT INTO artifacts (
       id, project_id, run_id, work_order_id, actor_id, uploaded_by,
       source, kind, filename, byte_size, sha256, content_type,
       storage_key, state, created_at
     ) VALUES (
       $1, $2, NULL, $3, $4, $4,
       'human', $5, $6, $7, $8, $9,
       $10, 'pending', now()
     )
     RETURNING ${ARTIFACT_COLUMNS}`,
    [
      params.newId,
      params.projectId,
      params.workOrderId,
      params.principalId,
      params.declaration.kind,
      params.declaration.filename,
      params.staged.byteSize,
      params.staged.sha256,
      params.declaration.contentType,
      params.storageKey,
    ],
  );

  await deps.store.promote(params.staged.stagingKey, params.storageKey);

  const ready = await client.query<ArtifactRow>(
    `UPDATE artifacts
        SET state = 'ready', ready_at = now()
      WHERE project_id = $1 AND id = $2
      RETURNING ${ARTIFACT_COLUMNS}`,
    [params.projectId, params.newId],
  );

  const row = ready.rows[0] ?? inserted.rows[0];
  if (row === undefined) {
    throw apiError.internal("刚刚登记的制品无法读回");
  }
  return toRecord(row);
}

/* ================================================================== */
/* 读                                                                  */
/* ================================================================== */

/**
 * The human evidence on one order.
 *
 * Refused for a person who is not on the order is not needed here: reading is
 * `workOrder.read`, and every member of the project holds that. What this adds
 * over the generic `listArtifacts` is the quota arithmetic — a review screen
 * wants "38 of 100 files, 12 MB of 512 MB" in the same breath as the list.
 */
export async function listHumanArtifacts(
  deps: HumanArtifactDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
): Promise<HumanArtifactListing> {
  const project = assertUuid(projectId, "projectId");
  const orderId = assertUuid(workOrderId, "workOrderId");

  const order = await readOrder(deps.pool, project, orderId);
  if (order === null) throw apiError.notFound("工单不存在或无权访问");

  await requireProjectRole(deps, principal, project, "workOrder.read");

  const { rows } = await deps.pool.query<ArtifactRow>(
    `SELECT ${ARTIFACT_COLUMNS}
       FROM artifacts
      WHERE project_id = $1 AND work_order_id = $2 AND run_id IS NULL
      ORDER BY created_at DESC, id DESC`,
    [project, orderId],
  );
  const artifacts = rows.map(toRecord);
  const usedBytes = artifacts
    .filter((artifact) => artifact.state === "ready")
    .reduce((total, artifact) => total + artifact.byteSize, 0);

  return {
    workOrderId: orderId,
    artifacts,
    usedBytes,
    quotaBytes: deps.orderByteQuota ?? ORDER_ARTIFACT_BYTE_QUOTA,
  };
}

/**
 * "Does this order have evidence?" — the question RP-W12 asks before letting a
 * person submit for review.
 *
 * Only `ready` counts: a pending row means a stream is still arriving, and a
 * failed row means nothing was kept.
 */
export async function hasHumanEvidence(reader: Reader, workOrderId: string): Promise<boolean> {
  const { rows } = await reader.query<{ present: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM artifacts
        WHERE work_order_id = $1 AND run_id IS NULL AND state = 'ready'
     ) AS present`,
    [workOrderId],
  );
  return rows[0]?.present === true;
}
