import { randomUUID } from "node:crypto";
import type { PoolClient, QueryResult } from "pg";

import { withReceipt, canonicalJson, hashRequest } from "../db/command-receipt.ts";
import { withTransaction } from "../db/pool.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { ApiError, apiError } from "../http/errors.ts";
import { requireProjectRole } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import {
  DOCUMENT_READ_PERMISSION,
  DOCUMENT_WRITE_PERMISSION,
  hashDocument,
  type DocumentDeps,
  type DocumentKind,
  type RevisionDetail,
} from "./revision.ts";

/**
 * Submitting, approving and rejecting document revisions.
 *
 * The shape of the decision is forced by one fact: `document_revisions` is
 * append-only, so `review_status` on a revision row cannot be the answer — it
 * was written before anybody read the text. Decisions therefore land in
 * `document_reviews` (also append-only), and `documents.status` /
 * `documents.approved_rev` are pointers to the latest one.
 *
 * Three consequences worth stating up front:
 *
 * * **Approval pins bytes.** `(rev, sha256)` is recorded at decision time, and
 *   the reader side (`requireApprovedRevision`) recomputes the hash before
 *   handing the text out. A document edited after approval does not inherit it.
 * * **Approval is not editing.** A new revision on an approved document drops
 *   `status` back to `draft` but leaves `approved_rev` alone, so readers keep
 *   seeing what was actually agreed until a reviewer signs the candidate.
 * * **Only reviewers approve.** `document.review` is a distinct permission:
 *   an author may write the text and even submit it, but signing is somebody
 *   else's authority, and the viewer role holds neither.
 */

export const DOCUMENT_REVIEW_PERMISSION = "document.review" as const;

export const REVIEW_ACTIONS = ["submit", "approve", "reject"] as const;
export type ReviewAction = (typeof REVIEW_ACTIONS)[number];

export const MAX_REASON_LENGTH = 2000;

export interface ReviewInput {
  action: ReviewAction;
  /** Required for `reject`; optional for `submit` and `approve`. */
  reason?: string;
  /** The revision the reviewer read. Refused when the document moved on. */
  expectedVersion: number;
  /** For `submit`/`approve`: the exact hash the caller reviewed. */
  expectedSha?: string;
  commandKey: string;
}

export interface ReviewDecision {
  id: string;
  documentId: string;
  rev: number;
  sha256: string;
  decision: ReviewAction;
  reason: string | null;
  reviewer: string;
  decidedAt: string;
}

export interface ReviewHistoryEntry extends ReviewDecision {
  /** True when this decision is the one `documents.approved_rev` points at. */
  current: boolean;
}

export interface DocumentReviewState {
  documentId: string;
  status: "draft" | "in_review" | "approved";
  currentRev: number;
  approvedRev: number | null;
  /** The hash recorded with the approval of `approvedRev`, if any. */
  approvedSha: string | null;
  decisions: readonly ReviewHistoryEntry[];
}

export interface ReviewDeps extends DocumentDeps {
  newId?: () => string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA_PATTERN = /^[0-9a-f]{64}$/;

interface DocumentRow {
  id: string;
  kind: DocumentKind;
  status: "draft" | "in_review" | "approved";
  current_rev: number;
  approved_rev: number | null;
}

interface ReviewRow {
  id: string;
  project_id: string;
  document_id: string;
  rev: number;
  sha256: string;
  decision: ReviewAction;
  reason: string | null;
  reviewer: string;
  decided_at: Date;
}

const REVIEW_COLUMNS = `id, project_id, document_id, rev, sha256, decision, reason, reviewer, decided_at`;

export function isReviewAction(value: unknown): value is ReviewAction {
  return typeof value === "string" && (REVIEW_ACTIONS as readonly string[]).includes(value);
}

/**
 * Rejection needs a reason; nothing else does.
 *
 * The asymmetry is deliberate: "approved" is self-explaining and a mandatory
 * comment there just produces "ok"; "rejected" without a reason makes the
 * author guess, and guessing is where rework comes from.
 */
export function assertReason(action: ReviewAction, raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") {
    if (action === "reject") {
      throw apiError.validation("退回必须说明理由，否则作者无从修改", { field: "reason" });
    }
    return null;
  }
  if (typeof raw !== "string") throw apiError.validation("reason 必须是字符串", { field: "reason" });
  const reason = raw.trim();
  if (reason === "") {
    if (action === "reject") {
      throw apiError.validation("退回必须说明理由，否则作者无从修改", { field: "reason" });
    }
    return null;
  }
  if (reason.length > MAX_REASON_LENGTH) {
    throw apiError.validation(`理由不能超过 ${MAX_REASON_LENGTH} 个字符`, { field: "reason" });
  }
  return reason;
}

export function assertExpectedSha(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string" || !SHA_PATTERN.test(raw)) {
    throw apiError.validation("expectedSha 必须是 64 位小写十六进制哈希", { field: "expectedSha" });
  }
  return raw;
}

/**
 * The state a document may be reviewed from.
 *
 * `submit` moves a draft or a returned document into review; `approve` and
 * `reject` only make sense while something is in review — approving an
 * unreviewed draft would skip the step the whole flow exists to force.
 */
function assertDecisionAllowed(
  action: ReviewAction,
  row: DocumentRow,
  rev: number,
): void {
  const isCurrent = rev === row.current_rev;
  if (action === "submit") {
    if (!isCurrent) {
      throw new ApiError("CONFLICT", "只能提交当前修订进入评审", {
        documentId: row.id,
        rev,
        currentRev: row.current_rev,
      });
    }
    if (row.status === "in_review") {
      throw apiError.conflict("该修订已在评审中");
    }
    if (row.status === "approved" && row.approved_rev === rev) {
      throw apiError.conflict("该修订已批准；新的候选修订请用 saveRevision 另建");
    }
    return;
  }

  if (row.status !== "in_review") {
    throw new ApiError("CONFLICT", `文档当前状态是 ${row.status}，没有可决定的评审`, {
      documentId: row.id,
      status: row.status,
    });
  }
  if (!isCurrent) {
    throw new ApiError("CONFLICT", "评审中的修订已被更新的修订取代", {
      documentId: row.id,
      rev,
      currentRev: row.current_rev,
    });
  }
}

function toDecision(row: ReviewRow): ReviewDecision {
  return {
    id: row.id,
    documentId: row.document_id,
    rev: row.rev,
    sha256: row.sha256,
    decision: row.decision,
    reason: row.reason,
    reviewer: row.reviewer,
    decidedAt: row.decided_at.toISOString(),
  };
}

/**
 * Records one review decision.
 *
 * Lock order is the same as the rest of the document module (project row, then
 * document row): a review and an edit racing on the same document must
 * serialise, and they must do it in the same direction or they deadlock.
 */
export async function reviewRevision(
  deps: ReviewDeps,
  principal: Principal,
  projectId: string,
  documentId: string,
  rev: number,
  input: ReviewInput,
): Promise<DocumentReviewState> {
  if (!isReviewAction(input.action)) {
    throw apiError.validation(`action 必须是 ${REVIEW_ACTIONS.join(" / ")} 之一`, {
      field: "action",
      allowed: REVIEW_ACTIONS,
    });
  }
  if (!UUID_PATTERN.test(documentId)) {
    throw apiError.notFound("文档不存在或无权访问");
  }
  if (!Number.isInteger(rev) || rev < 1) {
    throw apiError.validation("修订号必须是正整数", { field: "rev" });
  }
  if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 1) {
    throw apiError.validation("expectedVersion 必须是正整数", { field: "expectedVersion" });
  }

  // Submitting is an author's action; deciding is a reviewer's. One permission
  // for both would let an author approve their own text.
  const permission = input.action === "submit" ? DOCUMENT_WRITE_PERMISSION : DOCUMENT_REVIEW_PERMISSION;
  await requireProjectRole(deps, principal, projectId, permission);

  const reason = assertReason(input.action, input.reason);
  const expectedSha = assertExpectedSha(input.expectedSha);

  const requestHash = hashRequest(
    canonicalJson({
      projectId,
      documentId,
      rev,
      action: input.action,
      reason,
      expectedVersion: input.expectedVersion,
      expectedSha,
    }),
  );

  return withTransaction(deps.pool, async (client) => {
    const locked = await client.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [projectId]);
    if (locked.rowCount === 0) throw apiError.notFound("项目不存在或无权访问");

    const outcome = await withReceipt(
      client,
      {
        projectId,
        principalId: principal.id,
        operation: "document.review",
        resourceId: `${documentId}:${rev}`,
      },
      input.commandKey,
      requestHash,
      async () => {
        const current: QueryResult<DocumentRow> = await client.query<DocumentRow>(
          `SELECT id, kind, status, current_rev, approved_rev
             FROM documents
            WHERE project_id = $1 AND id = $2::uuid
            FOR UPDATE`,
          [projectId, documentId],
        );
        const row = current.rows[0];
        if (row === undefined) throw apiError.notFound("文档不存在或无权访问");

        if (row.current_rev !== input.expectedVersion) {
          throw new ApiError(
            "STALE_VERSION",
            `文档已被修改（当前修订 ${row.current_rev}），请刷新后重新评审`,
            { currentVersion: row.current_rev, currentRev: row.current_rev, documentId },
          );
        }

        const revision = await client.query<{ sha256: string; byte_size: number }>(
          `SELECT sha256, byte_size FROM document_revisions
            WHERE document_id = $1::uuid AND rev = $2`,
          [documentId, rev],
        );
        const target = revision.rows[0];
        if (target === undefined) throw apiError.notFound(`文档不存在该修订：${rev}`);

        assertDecisionAllowed(input.action, row, rev);

        // The reviewer names the bytes they read; if those bytes are not the
        // ones on file, the decision is about something that no longer exists.
        if (expectedSha !== null && expectedSha !== target.sha256) {
          throw new ApiError(
            "STALE_VERSION",
            "该修订的正文与评审时的哈希不一致，请重新阅读后再决定",
            { field: "expectedSha", expectedSha, actualSha: target.sha256, rev },
          );
        }

        const now = (deps.now ?? (() => new Date()))();
        await client.query(
          `INSERT INTO document_reviews
                  (id, project_id, document_id, rev, sha256, decision, reason, reviewer, decided_at)
           VALUES ($1::uuid, $2, $3::uuid, $4, $5, $6, $7, $8, $9)`,
          [
            (deps.newId ?? (() => randomUUID()))(),
            projectId,
            documentId,
            rev,
            target.sha256,
            input.action,
            reason,
            principal.id,
            now,
          ],
        );

        const nextStatus =
          input.action === "submit" ? "in_review" : input.action === "approve" ? "approved" : "draft";
        // `approved_rev` only ever moves to a revision that was actually signed,
        // and never moves away from one: a rejection leaves the previous
        // approval intact so readers keep the text that was agreed.
        const nextApprovedRev = input.action === "approve" ? rev : row.approved_rev;

        await client.query(
          `UPDATE documents
              SET status = $3,
                  approved_rev = $4,
                  updated_at = $5
            WHERE project_id = $1 AND id = $2::uuid`,
          [projectId, documentId, nextStatus, nextApprovedRev, now],
        );

        await client.query("UPDATE projects SET version = version + 1 WHERE id = $1", [projectId]);
        await appendProjectEvent(client, {
          projectId,
          type: `document.${input.action}`,
          resourceId: documentId,
          version: rev,
          // Scalars only: the decision itself is read back from its own table.
          summary: {
            documentId,
            rev,
            sha256: target.sha256,
            decision: input.action,
            reviewer: principal.id,
            hasReason: reason === null ? "no" : "yes",
            status: nextStatus,
          },
        });

        return readReviewState(client, projectId, documentId);
      },
    );

    return outcome.value;
  });
}

/** Reads the current review state, including the decision history. */
export async function readReviewState(
  client: PoolClient,
  projectId: string,
  documentId: string,
): Promise<DocumentReviewState> {
  const document = await client.query<DocumentRow>(
    `SELECT id, kind, status, current_rev, approved_rev
       FROM documents WHERE project_id = $1 AND id = $2::uuid`,
    [projectId, documentId],
  );
  const row = document.rows[0];
  if (row === undefined) throw apiError.notFound("文档不存在或无权访问");

  const reviews = await client.query<ReviewRow>(
    `SELECT ${REVIEW_COLUMNS} FROM document_reviews
      WHERE project_id = $1 AND document_id = $2::uuid
      ORDER BY decided_at ASC, id ASC`,
    [projectId, documentId],
  );

  const decisions: ReviewHistoryEntry[] = reviews.rows.map((entry) => ({
    ...toDecision(entry),
    current: entry.decision === "approve" && entry.rev === row.approved_rev,
  }));
  const approval = reviews.rows.find(
    (entry) => entry.decision === "approve" && entry.rev === row.approved_rev,
  );

  return {
    documentId,
    status: row.status,
    currentRev: row.current_rev,
    approvedRev: row.approved_rev,
    approvedSha: approval?.sha256 ?? null,
    decisions,
  };
}

/** The same state for callers that hold a pool rather than a transaction. */
export async function getReviewState(
  deps: ReviewDeps,
  principal: Principal,
  projectId: string,
  documentId: string,
): Promise<DocumentReviewState> {
  await requireProjectRole(deps, principal, projectId, DOCUMENT_READ_PERMISSION);
  if (!UUID_PATTERN.test(documentId)) throw apiError.notFound("文档不存在或无权访问");
  const client = await deps.pool.connect();
  try {
    return await readReviewState(client, projectId, documentId);
  } finally {
    client.release();
  }
}

/**
 * Hands out an approved revision, or refuses.
 *
 * This is the seam every downstream consumer uses (dispatch input, export,
 * acceptance evidence): it re-hashes the stored body instead of trusting the
 * recorded hash, because the point of pinning a hash is to catch the case where
 * the two disagree.
 */
export async function requireApprovedRevision(
  client: PoolClient,
  projectId: string,
  documentId: string,
  options: { rev?: number; kind?: DocumentKind } = {},
): Promise<RevisionDetail> {
  const document = await client.query<DocumentRow>(
    `SELECT id, kind, status, current_rev, approved_rev
       FROM documents WHERE project_id = $1 AND id = $2::uuid`,
    [projectId, documentId],
  );
  const row = document.rows[0];
  if (row === undefined) throw apiError.notFound("文档不存在或无权访问");

  if (options.kind !== undefined && row.kind !== options.kind) {
    throw apiError.validation(`文档类型是 ${row.kind}，不是 ${options.kind}`, { field: "kind" });
  }

  const rev = options.rev ?? row.approved_rev;
  if (rev === null) {
    throw apiError.dependencyNotReady("文档尚未批准，不能作为已批准输入");
  }

  const review = await client.query<{ sha256: string }>(
    `SELECT sha256 FROM document_reviews
      WHERE project_id = $1 AND document_id = $2::uuid AND rev = $3 AND decision = 'approve'`,
    [projectId, documentId, rev],
  );
  const approval = review.rows[0];
  if (approval === undefined) {
    throw apiError.dependencyNotReady(`修订 ${rev} 没有批准记录`);
  }

  const revision = await client.query<{
    sha256: string;
    byte_size: number;
    review_status: string;
    author: string;
    created_at: Date;
    body: string;
    structured: Record<string, unknown>;
  }>(
    `SELECT sha256, byte_size, review_status, author, created_at, body, structured
       FROM document_revisions WHERE document_id = $1::uuid AND rev = $2`,
    [documentId, rev],
  );
  const stored = revision.rows[0];
  if (stored === undefined) throw apiError.notFound(`文档不存在该修订：${rev}`);

  const recomputed = hashDocument(stored.body, stored.structured ?? {});
  if (recomputed !== approval.sha256 || recomputed !== stored.sha256) {
    throw apiError.internal("已批准修订的正文与批准时的哈希不一致，已拒绝返回");
  }

  return {
    documentId,
    rev,
    sha256: recomputed,
    byteSize: stored.byte_size,
    reviewStatus: stored.review_status as RevisionDetail["reviewStatus"],
    author: stored.author,
    createdAt: stored.created_at.toISOString(),
    body: stored.body,
    structured: stored.structured ?? {},
  };
}

/**
 * Lists every approved revision of a document, newest first.
 *
 * Kept because "old approvals stay readable" is an acceptance point: an
 * approval that is superseded is still the text somebody signed.
 */
export async function listApprovedRevisions(
  deps: ReviewDeps,
  principal: Principal,
  projectId: string,
  documentId: string,
): Promise<readonly { rev: number; sha256: string; reviewer: string; decidedAt: string }[]> {
  await requireProjectRole(deps, principal, projectId, DOCUMENT_READ_PERMISSION);
  const { rows } = await deps.pool.query<{
    rev: number;
    sha256: string;
    reviewer: string;
    decided_at: Date;
  }>(
    `SELECT rev, sha256, reviewer, decided_at FROM document_reviews
      WHERE project_id = $1 AND document_id = $2::uuid AND decision = 'approve'
      ORDER BY rev DESC`,
    [projectId, documentId],
  );
  return rows.map((row) => ({
    rev: row.rev,
    sha256: row.sha256,
    reviewer: row.reviewer,
    decidedAt: row.decided_at.toISOString(),
  }));
}
