/**
 * Reviewing a document revision: submit it, approve it, or send it back.
 *
 * A review decision is the moment a document stops being a suggestion and starts
 * being something a runner may act on, so this form is built around four rules:
 *
 * 1. **The action list is the server's, not ours.** `allowedActions` arrives from
 *    the caller (derived from the role and the document state). We do not widen
 *    it locally, ever — a reader who renders an "批准" button is a bug that only
 *    shows up as a 403, and the person who clicked it thinks they approved.
 * 2. **A rejection needs a reason.** Approval is self-explaining; "looks fine"
 *    adds nothing. A rejection without one hands the author a diff and no idea
 *    what was wrong, which is where rework comes from. The form refuses to send
 *    one, and the server refuses it too.
 * 3. **Approval pins the exact bytes that were read.** When the caller knows the
 *    hash of the revision on screen we send it, so a body swapped between page
 *    load and click cannot be approved by accident.
 * 4. **A stale revision never silently re-reads.** If the document moved on, the
 *    revision the reviewer just read is not the revision under review any more.
 *    The form stops, names the revision the server has, and asks for a reload.
 */
import { useRef, useState, type ReactElement } from "react";
import type { QueryClient } from "@tanstack/react-query";

import { ApiRequestError, isApiRequestError, toDisplayMessage } from "../lib/http.ts";
import type { ShellRoute } from "../shell.tsx";

export const REVIEW_ACTIONS = ["submit", "approve", "reject"] as const;
export type ReviewAction = (typeof REVIEW_ACTIONS)[number];

export const ACTION_LABELS: Readonly<Record<ReviewAction, string>> = {
  submit: "送审",
  approve: "批准",
  reject: "退回",
};

export const ACTION_HINTS: Readonly<Record<ReviewAction, string>> = {
  submit: "标记这一版已可评审",
  approve: "这一版就是我们要的",
  reject: "说明哪里需要改",
};

/** Matches the server's limit; a longer reason is refused before it is sent. */
export const MAX_REASON_LENGTH = 2000;

/** Query keys a successful review invalidates. */
export const REVIEW_QUERY_KEYS: readonly (readonly unknown[])[] = [["documents"], ["features"]];

export const DOCUMENT_STATUSES = ["draft", "in_review", "approved"] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

export const STATUS_LABELS: Readonly<Record<DocumentStatus, string>> = {
  draft: "草稿",
  in_review: "评审中",
  approved: "已批准",
};

/** What is being reviewed, as the read view knows it. */
export interface ReviewTarget {
  readonly documentId: string;
  /** The revision on screen. Sent as `expectedVersion`. */
  readonly revision: number;
  /** The hash the read view loaded, when it has one. */
  readonly sha256?: string | null;
  readonly status?: DocumentStatus | null;
  /** Already-approved revision, so "批准" can be shown as done rather than repeated. */
  readonly approvedRev?: number | null;
}

export interface ReviewRequest {
  readonly documentId: string;
  readonly revision: number;
  readonly action: ReviewAction;
  readonly reason?: string;
  readonly expectedVersion: number;
  readonly expectedSha?: string;
  readonly commandKey: string;
}

export interface ReviewOutcome {
  readonly documentId: string;
  readonly revision: number;
  readonly status: DocumentStatus;
  readonly approvedRev: number | null;
}

export type ReviewRunner = (request: ReviewRequest) => Promise<ReviewOutcome>;

export interface ReviewFailure {
  readonly message: string;
  readonly stale: boolean;
  readonly remoteRev: number | null;
  readonly field: "reason" | "action" | null;
  readonly retryable: boolean;
}

export interface ReviewActionsProps {
  readonly target: ReviewTarget;
  /** Server-derived. Empty means this person may not review at all. */
  readonly allowedActions: readonly ReviewAction[];
  readonly review: ReviewRunner;
  /** False when the viewer is a reader; kept separate from `allowedActions` for clarity. */
  readonly canReview?: boolean;
  readonly onReviewed?: (outcome: ReviewOutcome) => void;
  /** Called when the reviewer asks to re-read after a stale rejection. */
  readonly onReload?: () => void;
  readonly queryClient?: QueryClient;
  readonly invalidateKeys?: readonly (readonly unknown[])[];
}

/**
 * Which actions a state and a role allow.
 *
 * Exported because the read view and the tests must agree on it; the component
 * itself still trusts the caller's `allowedActions`.
 */
export function actionsFor(
  status: DocumentStatus | null | undefined,
  canReview: boolean,
): ReviewAction[] {
  if (!canReview) return [];
  if (status === "approved") return [];
  if (status === "in_review") return ["approve", "reject"];
  // A draft may be submitted; a missing status is treated the same way, because
  // "we do not know what state this is" must not become "you may approve it".
  return ["submit"];
}

/** A rejection needs a reason; nothing else does. Mirrors the server's asymmetry. */
export function validateReviewReason(action: ReviewAction, reason: string): string | null {
  const trimmed = reason.trim();
  if (trimmed.length > MAX_REASON_LENGTH) {
    return `理由最多 ${MAX_REASON_LENGTH} 个字符。`;
  }
  if (action === "reject" && trimmed === "") {
    return "退回必须写明理由，否则作者只能靠猜。";
  }
  return null;
}

export function classifyReviewFailure(error: unknown): ReviewFailure {
  if (!isApiRequestError(error)) {
    return { message: toDisplayMessage(error), stale: false, remoteRev: null, field: null, retryable: false };
  }

  if (error.code === "STALE_VERSION") {
    const details = error.details as { currentRev?: unknown; currentVersion?: unknown } | null;
    const reported = details?.currentRev ?? details?.currentVersion;
    const remoteRev = typeof reported === "number" ? reported : null;
    return {
      message:
        remoteRev === null
          ? "这份文档在你评审期间已被修改。你看到的已经不是最新版本，请重新载入后再决定。"
          : `这份文档在你评审期间已更新到第 ${remoteRev} 版。你评审的是旧版本，请重新载入后再决定。`,
      stale: true,
      remoteRev,
      field: null,
      retryable: false,
    };
  }

  if (error.code === "VALIDATION_FAILED") {
    const details = error.details as { field?: unknown } | null;
    const field = details?.field === "reason" ? "reason" : details?.field === "action" ? "action" : null;
    return { message: toDisplayMessage(error), stale: false, remoteRev: null, field, retryable: false };
  }

  if (error.code === "FORBIDDEN") {
    return {
      message: "你的项目角色不能做这个评审动作。",
      stale: false,
      remoteRev: null,
      field: null,
      retryable: false,
    };
  }

  if (error.code === "DEPENDENCY_NOT_READY") {
    return {
      message: "这份文档还没有可批准的修订，先保存一版再送审。",
      stale: false,
      remoteRev: null,
      field: null,
      retryable: false,
    };
  }

  return {
    message: toDisplayMessage(error),
    stale: false,
    remoteRev: null,
    field: null,
    retryable: error.retryable,
  };
}

export function newCommandKey(): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID();
  return `review-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * The review panel.
 *
 * Renders nothing actionable for a reader: not a disabled button, not a hinted
 * one. A greyed-out "批准" still tells people the app thinks they might.
 */
export function ReviewActions({
  target,
  allowedActions,
  review,
  canReview = true,
  onReviewed,
  onReload,
  queryClient,
  invalidateKeys = REVIEW_QUERY_KEYS,
}: ReviewActionsProps): ReactElement {
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [failure, setFailure] = useState<ReviewFailure | null>(null);
  const [busy, setBusy] = useState<ReviewAction | null>(null);

  // Kept across a failed attempt so a retry replays instead of recording a
  // second decision on the same revision.
  const commandKey = useRef(newCommandKey());

  const actions = canReview ? allowedActions : [];
  const stale = failure?.stale === true;
  const approvedHere = target.approvedRev !== null && target.approvedRev !== undefined && target.approvedRev === target.revision;

  const run = async (action: ReviewAction) => {
    const invalid = validateReviewReason(action, reason);
    setReasonError(invalid);
    if (invalid !== null) return;
    if (busy !== null || stale) return;

    setBusy(action);
    setFailure(null);
    try {
      const trimmed = reason.trim();
      const outcome = await review({
        documentId: target.documentId,
        revision: target.revision,
        action,
        // Sent only when there is one: an empty string would read as "no reason".
        ...(trimmed === "" ? {} : { reason: trimmed }),
        expectedVersion: target.revision,
        // Pin the bytes that were actually read, when the read view knows them.
        ...(target.sha256 ? { expectedSha: target.sha256 } : {}),
        commandKey: commandKey.current,
      });
      commandKey.current = newCommandKey();
      setReason("");
      setReasonError(null);
      for (const key of invalidateKeys) {
        void queryClient?.invalidateQueries({ queryKey: key as unknown[] });
      }
      onReviewed?.(outcome);
    } catch (error) {
      setFailure(classifyReviewFailure(error));
    } finally {
      setBusy(null);
    }
  };

  if (actions.length === 0) {
    return (
      <section className="review-actions" aria-labelledby="review-actions-heading" data-testid="review-actions">
        <h3 id="review-actions-heading">评审</h3>
        <p className="review-meta" data-testid="review-meta">
          第 {target.revision} 版
          {target.status ? ` · ${STATUS_LABELS[target.status]}` : ""}
        </p>
        <p className="review-note" data-testid="review-readonly">
          {approvedHere
            ? "这一版已经批准，没有待处理的评审动作。"
            : "你的项目角色不能评审这份文档，只能阅读。"}
        </p>
      </section>
    );
  }

  return (
    <section className="review-actions" aria-labelledby="review-actions-heading" data-testid="review-actions">
      <h3 id="review-actions-heading">评审</h3>
      <p className="review-meta" data-testid="review-meta">
        第 {target.revision} 版
        {target.status ? ` · ${STATUS_LABELS[target.status]}` : ""}
        {approvedHere ? " · 已批准" : ""}
      </p>

      <div className="review-actions-row">
        {actions.map((action) => (
          <button
            key={action}
            type="button"
            className={`review-action review-action-${action}`}
            data-testid={`review-action-${action}`}
            title={ACTION_HINTS[action]}
            disabled={busy !== null || stale}
            onClick={() => {
              void run(action);
            }}
          >
            {busy === action ? `${ACTION_LABELS[action]}…` : ACTION_LABELS[action]}
          </button>
        ))}
      </div>

      <label className="review-reason-label" htmlFor="review-reason">
        理由
      </label>
      <textarea
        id="review-reason"
        className="review-reason"
        rows={3}
        maxLength={MAX_REASON_LENGTH}
        value={reason}
        aria-invalid={reasonError !== null}
        aria-describedby={reasonError === null ? "review-reason-hint" : "review-reason-error"}
        onChange={(event) => {
          setReason(event.target.value);
          setReasonError(null);
        }}
      />
      <p className="review-hint" id="review-reason-hint">
        退回必填，批准与送审可选。
      </p>
      {reasonError === null ? null : (
        <p className="review-error" id="review-reason-error" role="alert" data-testid="review-reason-error">
          {reasonError}
        </p>
      )}

      {failure === null ? null : (
        <div className="review-failure" role="alert" data-testid="review-failure">
          <p>{failure.message}</p>
          {failure.stale ? (
            <button
              type="button"
              className="review-reload"
              data-testid="review-reload"
              onClick={() => {
                setFailure(null);
                onReload?.();
              }}
            >
              载入最新版本
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}

export function createReviewActionsRoute(deps: {
  path?: string;
  target: ReviewTarget;
  allowedActions: readonly ReviewAction[];
  review: ReviewRunner;
  canReview?: boolean;
  onReviewed?: (outcome: ReviewOutcome) => void;
  onReload?: () => void;
}): ShellRoute {
  const { path = "/documents/:documentId/review", ...rest } = deps;
  return {
    path,
    label: "评审",
    order: 6,
    element: <ReviewActions {...rest} />,
  };
}

export { ApiRequestError };
