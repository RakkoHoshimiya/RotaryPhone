/**
 * The implementation card as it lives inside a document revision.
 *
 * `packages/contracts` owns the *shape* (pure validation, no database); this
 * module owns the *placement*: reading the card out of a revision's structured
 * payload and writing a new revision whose structured payload carries it.
 *
 * The card is not given its own table. It could have been — `implementation_cards`
 * with a `(document_id, rev)` key — but then two things would have to be kept in
 * step: the revision's `sha256` (which covers body + structured) and a card row
 * that could disagree with it. Keeping the card inside `structured` means the
 * hash a reviewer signs is the hash of the card that reviewer read.
 */

import { ApiError, apiError } from "../http/errors.ts";
import { ImplementationCardError, validateImplementationCard, type ImplementationCard, type ImplementationCardErrors } from "@rotaryphone/contracts/documents/implementation-card";
import {
  DOCUMENT_WRITE_PERMISSION,
  assertStructured,
  getRevision,
  saveRevision,
  type DocumentDeps,
  type RevisionDetail,
} from "./revision.ts";
import { requireProjectRole } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";

/** The key the card occupies inside `structured`. */
export const IMPLEMENTATION_CARD_KEY = "implementationCard";

/** The document kinds that may carry a card. A requirement does not plan code. */
export const CARD_KINDS = ["plan"] as const;

export interface ImplementationCardView {
  documentId: string;
  rev: number;
  sha256: string;
  card: ImplementationCard;
}

/**
 * Turn validator errors into the 422 shape the rest of the API uses.
 *
 * `details.field` carries the *first* problem so a form can focus it, and
 * `details.errors` carries all of them so it can mark every one. Reporting only
 * the first makes authors fix a card one round-trip at a time.
 */
function toValidationError(errors: ImplementationCardErrors): ApiError {
  const paths = Object.keys(errors);
  const first = paths[0] ?? "_";
  return new ApiError(
    "VALIDATION_FAILED",
    `实现卡不合法：${first} — ${errors[first] ?? "字段无效"}`,
    { field: `structured.${IMPLEMENTATION_CARD_KEY}.${first}`, errors, fields: paths },
  );
}

/** Validate a card payload without touching the database. */
export function validateCardForStorage(input: unknown): ImplementationCard {
  const { card, errors } = validateImplementationCard(input);
  if (card === null) throw toValidationError(errors);
  return card;
}

/**
 * Read the card out of one revision.
 *
 * Returns `null` when the revision carries no card at all (a requirement, or a
 * plan written before the card was agreed). A revision that *does* carry one but
 * whose payload no longer validates is not `null`: that is a stored card the
 * current rules reject, and saying "no card" would hide it.
 */
export async function readImplementationCard(
  deps: DocumentDeps,
  principal: Principal,
  projectId: string,
  documentId: string,
  rev: number,
): Promise<ImplementationCardView | null> {
  const revision = await getRevision(deps, principal, projectId, documentId, rev);
  return cardFromRevision(revision);
}

/** Same, for the revision a reader may currently cite. */
export async function readCurrentImplementationCard(
  deps: DocumentDeps,
  principal: Principal,
  projectId: string,
  documentId: string,
): Promise<ImplementationCardView | null> {
  const access = await requireProjectRole(deps, principal, projectId, "document.read");
  const canWrite = access.permissions.includes(DOCUMENT_WRITE_PERMISSION);
  const row = await deps.pool.query<{ current_rev: number; approved_rev: number | null }>(
    `SELECT current_rev, approved_rev FROM documents WHERE project_id = $1 AND id = $2::uuid`,
    [projectId, documentId],
  );
  const head = row.rows[0];
  if (!head) throw apiError.notFound("文档不存在或无权访问");
  const rev = canWrite ? head.current_rev : head.approved_rev;
  if (rev === null) throw apiError.notFound("文档尚未获批，没有可引用的实现卡");
  return readImplementationCard(deps, principal, projectId, documentId, rev);
}

function cardFromRevision(revision: RevisionDetail): ImplementationCardView | null {
  const structured = revision.structured ?? {};
  if (!Object.hasOwn(structured, IMPLEMENTATION_CARD_KEY)) return null;
  const { card, errors } = validateImplementationCard(structured[IMPLEMENTATION_CARD_KEY]);
  if (card === null) {
    throw new ApiError(
      "INTERNAL",
      "存储的实现卡不再满足当前校验规则，已拒绝返回",
      { field: `structured.${IMPLEMENTATION_CARD_KEY}`, errors },
    );
  }
  return { documentId: revision.documentId, rev: revision.rev, sha256: revision.sha256, card };
}

export interface SaveImplementationCardInput {
  expectedVersion: number;
  /** The card to store in the new revision. */
  card: unknown;
  /** The prose that goes with it; carried forward from the revision being replaced when omitted. */
  body?: string;
  commandKey: string;
}

/**
 * Write a card by appending a revision that carries it.
 *
 * "Saving the card" is not a separate operation with its own version counter —
 * it is a document revision, because the card and the prose it belongs to are
 * read together and must not be able to disagree. When the caller omits `body`,
 * the previous revision's body is carried forward so that editing only the card
 * does not silently blank the plan text.
 */
export async function saveImplementationCard(
  deps: DocumentDeps,
  principal: Principal,
  projectId: string,
  documentId: string,
  input: SaveImplementationCardInput,
): Promise<ImplementationCardView> {
  await requireProjectRole(deps, principal, projectId, DOCUMENT_WRITE_PERMISSION);

  const card = validateCardForStorage(input.card);

  const kindRow = await deps.pool.query<{ kind: string }>(
    `SELECT kind FROM documents WHERE project_id = $1 AND id = $2::uuid`,
    [projectId, documentId],
  );
  const kind = kindRow.rows[0]?.kind;
  if (kind === undefined) throw apiError.notFound("文档不存在或无权访问");
  if (!(CARD_KINDS as readonly string[]).includes(kind)) {
    // Only a plan carries a card: a requirement holds criteria, an acceptance
    // report holds results. Letting any document carry one would produce a
    // second, competing place to look for "how this will be built".
    throw apiError.validation(
      `只有实施方案文档（kind=plan）可以携带实现卡，当前文档是 ${kind}`,
      { field: "kind", expected: CARD_KINDS, actual: kind },
    );
  }

  const previous = await getRevision(deps, principal, projectId, documentId, input.expectedVersion);
  const body = input.body === undefined ? previous.body : input.body;
  const structured: Record<string, unknown> = {
    ...(previous.structured ?? {}),
    [IMPLEMENTATION_CARD_KEY]: card,
  };
  // Re-validate the merged object: the previous revision's other structured keys
  // are unknown to this module, and storing something the read path will reject
  // would turn a successful write into a broken document.
  assertStructured(structured);

  const saved = await saveRevision(deps, principal, projectId, documentId, {
    expectedVersion: input.expectedVersion,
    body,
    structured,
    commandKey: input.commandKey,
  });

  return { documentId: saved.documentId, rev: saved.rev, sha256: saved.sha256, card };
}

/**
 * Paths the plan promised, checked against what the candidate actually touched.
 *
 * This is the read side of the promise: `plannedPaths` says where code should
 * live, a candidate commit says where it does. Returning both the exact matches
 * and the deviations lets RP-V01 decide whether a deviation is an implementation
 * note or a change of scope — that decision is a human one, so this function
 * refuses to make it.
 */
export function comparePlannedPaths(
  planned: readonly string[],
  actual: readonly string[],
): { matched: string[]; missing: string[]; unplanned: string[] } {
  const plannedSet = new Set(planned);
  const actualSet = new Set(actual);
  const matched = planned.filter((path) => actualSet.has(path));
  const missing = planned.filter((path) => !actualSet.has(path));
  const unplanned = actual.filter((path) => !plannedSet.has(path));
  return { matched, missing, unplanned };
}

/** Re-exported so callers do not need two imports to report card problems. */
export { ImplementationCardError };
