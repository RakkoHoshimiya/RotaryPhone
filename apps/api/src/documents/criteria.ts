/**
 * Acceptance criteria, addressed by the revision that stated them.
 *
 * A criterion has two lives. Inside a document it is prose that a review can
 * rewrite. Outside it is a name — `AC-042-01` — that a test report, a work order
 * and an acceptance signature all point at. Those two lives meet here.
 *
 * Three rules shape everything below:
 *
 * 1. **A lookup is always `(projectId, documentId, revision)`.** "The current
 *    criteria" is not a thing anyone can sign: between the moment evidence was
 *    collected and the moment it is judged, the requirement may have moved.
 *    Callers that want the latest must ask for the latest revision explicitly
 *    (`currentCriteria`), which makes the choice visible in the call site.
 *
 * 2. **The same stable id may describe different things in different
 *    revisions.** Editing wording keeps the id; that is the point. So a diff is
 *    expressed as "same id, changed description" and never as "row deleted,
 *    row inserted" — that difference is exactly what D04 reviews before
 *    approval.
 *
 * 3. **A reader sees only what was signed.** Draft criteria are visible to
 *    writers only, matching RP-D03's visibility rule; a reader asking for an
 *    unsigned revision gets the same 404 as one asking for a revision that does
 *    not exist.
 */

import type { QueryResult } from "pg";

import { ApiError, apiError } from "../http/errors.ts";
import { requireProjectRole } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import {
  CRITERION_ID_PATTERN,
  DOCUMENT_READ_PERMISSION,
  DOCUMENT_WRITE_PERMISSION,
  type AcceptanceCriterion,
  type DocumentDeps,
  type DocumentKind,
  type DocumentScope,
} from "./revision.ts";

/** One stored criterion, with the revision it belongs to. */
export interface RevisionCriterion extends AcceptanceCriterion {
  projectId: string;
  documentId: string;
  rev: number;
  ordinal: number;
}

/** Every criterion of one revision, in authoring order. */
export interface RevisionCriteria {
  projectId: string;
  documentId: string;
  rev: number;
  criteria: RevisionCriterion[];
}

/** What changed between two revisions' criterion lists. */
export interface CriteriaDiff {
  documentId: string;
  fromRev: number;
  toRev: number;
  added: RevisionCriterion[];
  removed: RevisionCriterion[];
  changed: Array<{ stableId: string; before: RevisionCriterion; after: RevisionCriterion }>;
  unchanged: string[];
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface CriterionRow {
  project_id: string;
  document_id: string;
  rev: number;
  stable_id: string;
  ordinal: number;
  description: string;
  required: boolean;
}

interface DocumentHeadRow {
  current_rev: number;
  approved_rev: number | null;
  kind: DocumentKind;
  scope: DocumentScope;
}

const CRITERION_COLUMNS = `
  project_id, document_id, rev, stable_id, ordinal, description, required
`;

function toCriterion(row: CriterionRow): RevisionCriterion {
  return {
    projectId: row.project_id,
    documentId: row.document_id,
    rev: row.rev,
    ordinal: row.ordinal,
    stableId: row.stable_id,
    description: row.description,
    required: row.required,
  };
}

async function accessFor(
  deps: DocumentDeps,
  principal: Principal,
  projectId: string,
): Promise<{ canWrite: boolean }> {
  const access = await requireProjectRole(deps, principal, projectId, DOCUMENT_READ_PERMISSION);
  return { canWrite: access.permissions.includes(DOCUMENT_WRITE_PERMISSION) };
}

function assertRevisionNo(raw: unknown, field = "rev"): number {
  if (!Number.isInteger(raw) || (raw as number) < 1) {
    throw apiError.validation(`${field} 必须是正整数`, { field });
  }
  return raw as number;
}

function assertDocumentId(raw: unknown): string {
  if (typeof raw !== "string" || !UUID_PATTERN.test(raw)) {
    // A malformed id and an invisible document get the same answer: telling a
    // stranger that their id is merely *wrong* still confirms the endpoint.
    throw apiError.notFound("文档不存在或无权访问");
  }
  return raw.toLowerCase();
}

async function readHead(
  deps: DocumentDeps,
  projectId: string,
  documentId: string,
): Promise<DocumentHeadRow | null> {
  const result = await deps.pool.query<DocumentHeadRow>(
    `SELECT current_rev, approved_rev, kind, scope
       FROM documents
      WHERE project_id = $1 AND id = $2::uuid`,
    [projectId, documentId],
  );
  return result.rows[0] ?? null;
}

/**
 * `criteriaByRevision(projectId, documentId, revision)`.
 *
 * Returns an empty list rather than a 404 when the revision simply carries no
 * criteria: a document with none is a normal document (a plan, or a requirement
 * written before the criteria were agreed), and callers iterate over the result.
 */
export async function criteriaByRevision(
  deps: DocumentDeps,
  principal: Principal,
  projectId: string,
  documentId: string,
  revision: number,
): Promise<RevisionCriteria> {
  const { canWrite } = await accessFor(deps, principal, projectId);
  const id = assertDocumentId(documentId);
  const rev = assertRevisionNo(revision);

  const head = await readHead(deps, projectId, id);
  if (!head) throw apiError.notFound("文档不存在或无权访问");
  if (!canWrite && (head.approved_rev === null || rev > head.approved_rev)) {
    throw apiError.notFound("修订不存在");
  }

  const result: QueryResult<CriterionRow> = await deps.pool.query<CriterionRow>(
    `SELECT ${CRITERION_COLUMNS}
       FROM acceptance_criteria
      WHERE document_id = $1::uuid AND rev = $2
      ORDER BY ordinal ASC`,
    [id, rev],
  );

  return { projectId, documentId: id, rev, criteria: result.rows.map(toCriterion) };
}

/**
 * The criteria of the revision a reader may currently cite.
 *
 * Writers get `current_rev` (their own draft), readers get `approved_rev`. The
 * function name says "current", not "latest", because those are the same number
 * only for writers.
 */
export async function currentCriteria(
  deps: DocumentDeps,
  principal: Principal,
  projectId: string,
  documentId: string,
): Promise<RevisionCriteria> {
  const { canWrite } = await accessFor(deps, principal, projectId);
  const id = assertDocumentId(documentId);
  const head = await readHead(deps, projectId, id);
  if (!head) throw apiError.notFound("文档不存在或无权访问");

  const rev = canWrite ? head.current_rev : head.approved_rev;
  if (rev === null) throw apiError.notFound("文档尚未获批，没有可引用的验收标准");
  return criteriaByRevision(deps, principal, projectId, id, rev);
}

/**
 * Look a stable id up across every revision of one document.
 *
 * This is what makes "the criterion evolved" legible: the same `AC-042-01` may
 * appear in revisions 1, 4 and 7 with different wording, and a reviewer needs
 * to see all three side by side before approving revision 8.
 */
export async function criteriaHistory(
  deps: DocumentDeps,
  principal: Principal,
  projectId: string,
  documentId: string,
  stableId: string,
): Promise<RevisionCriterion[]> {
  const { canWrite } = await accessFor(deps, principal, projectId);
  const id = assertDocumentId(documentId);
  if (typeof stableId !== "string" || !CRITERION_ID_PATTERN.test(stableId.trim())) {
    throw apiError.validation(
      `验收标准标识必须形如 AC-042-01：${String(stableId)}`,
      { field: "stableId" },
    );
  }

  const head = await readHead(deps, projectId, id);
  if (!head) throw apiError.notFound("文档不存在或无权访问");

  const values: unknown[] = [id, stableId.trim()];
  let visibility = "";
  if (!canWrite) {
    if (head.approved_rev === null) return [];
    values.push(head.approved_rev);
    visibility = ` AND rev <= $${values.length}`;
  }

  const result: QueryResult<CriterionRow> = await deps.pool.query<CriterionRow>(
    `SELECT ${CRITERION_COLUMNS}
       FROM acceptance_criteria
      WHERE document_id = $1::uuid AND stable_id = $2${visibility}
      ORDER BY rev ASC`,
    values,
  );
  return result.rows.map(toCriterion);
}

/**
 * Diff two revisions' criteria.
 *
 * `changed` is reported separately from add/remove because an approval decision
 * treats them differently: rewording a criterion under the same id is a review
 * of the wording, while deleting one removes an obligation that evidence may
 * already have been collected against.
 */
export async function diffCriteria(
  deps: DocumentDeps,
  principal: Principal,
  projectId: string,
  documentId: string,
  fromRev: number,
  toRev: number,
): Promise<CriteriaDiff> {
  const from = await criteriaByRevision(deps, principal, projectId, documentId, fromRev);
  const to = await criteriaByRevision(deps, principal, projectId, documentId, toRev);

  const before = new Map(from.criteria.map((criterion) => [criterion.stableId, criterion]));
  const after = new Map(to.criteria.map((criterion) => [criterion.stableId, criterion]));

  const added: RevisionCriterion[] = [];
  const changed: CriteriaDiff["changed"] = [];
  const unchanged: string[] = [];
  for (const [stableId, criterion] of after) {
    const previous = before.get(stableId);
    if (previous === undefined) {
      added.push(criterion);
    } else if (
      previous.description !== criterion.description ||
      previous.required !== criterion.required
    ) {
      changed.push({ stableId, before: previous, after: criterion });
    } else {
      unchanged.push(stableId);
    }
  }
  const removed = from.criteria.filter((criterion) => !after.has(criterion.stableId));

  return { documentId: from.documentId, fromRev, toRev, added, removed, changed, unchanged };
}

/**
 * Resolve a cited criterion for evidence.
 *
 * Evidence carries the triple `{documentId, revisionNo, sha256}` (RP-D03), and a
 * criterion citation adds `stableId`. This resolves all four to the description
 * the signer actually saw; a mismatch between the stored revision hash and the
 * cited hash is a 409, because the two are not describing the same document.
 */
export async function resolveCitedCriterion(
  deps: DocumentDeps,
  principal: Principal,
  projectId: string,
  citation: { documentId: string; revisionNo: number; sha256?: string; stableId: string },
): Promise<{ criterion: RevisionCriterion; sha256: string }> {
  const { canWrite } = await accessFor(deps, principal, projectId);
  const id = assertDocumentId(citation.documentId);
  const rev = assertRevisionNo(citation.revisionNo, "revisionNo");

  const head = await readHead(deps, projectId, id);
  if (!head) throw apiError.notFound("文档不存在或无权访问");
  if (!canWrite && (head.approved_rev === null || rev > head.approved_rev)) {
    throw apiError.notFound("修订不存在");
  }

  const revision = await deps.pool.query<{ sha256: string }>(
    `SELECT sha256 FROM document_revisions WHERE document_id = $1::uuid AND rev = $2`,
    [id, rev],
  );
  const stored = revision.rows[0];
  if (!stored) throw apiError.notFound("修订不存在");

  if (citation.sha256 !== undefined && citation.sha256 !== stored.sha256) {
    throw new ApiError(
      "CONFLICT",
      "引用的修订哈希与库中不一致：该证据指向的内容已被替换或引用抄错",
      { documentId: id, revisionNo: rev, cited: citation.sha256, stored: stored.sha256 },
    );
  }

  const list = await criteriaByRevision(deps, principal, projectId, id, rev);
  const criterion = list.criteria.find((item) => item.stableId === citation.stableId);
  if (criterion === undefined) {
    throw apiError.notFound(`该修订没有验收标准 ${citation.stableId}`);
  }
  return { criterion, sha256: stored.sha256 };
}

/** All criteria of every given revision, one query, keyed by revision. */
export async function criteriaForRevisions(
  deps: DocumentDeps,
  principal: Principal,
  projectId: string,
  documentId: string,
  revisions: readonly number[],
): Promise<Map<number, RevisionCriterion[]>> {
  if (revisions.length === 0) return new Map();
  const { canWrite } = await accessFor(deps, principal, projectId);
  const id = assertDocumentId(documentId);
  for (const revision of revisions) assertRevisionNo(revision);

  const head = await readHead(deps, projectId, id);
  if (!head) throw apiError.notFound("文档不存在或无权访问");

  const visible = canWrite
    ? [...revisions]
    : revisions.filter((revision) => head.approved_rev !== null && revision <= head.approved_rev);
  if (visible.length === 0) return new Map();

  const result: QueryResult<CriterionRow> = await deps.pool.query<CriterionRow>(
    `SELECT ${CRITERION_COLUMNS}
       FROM acceptance_criteria
      WHERE document_id = $1::uuid AND rev = ANY($2::int[])
      ORDER BY rev ASC, ordinal ASC`,
    [id, visible],
  );

  const grouped = new Map<number, RevisionCriterion[]>();
  for (const row of result.rows) {
    const bucket = grouped.get(row.rev);
    if (bucket === undefined) grouped.set(row.rev, [toCriterion(row)]);
    else bucket.push(toCriterion(row));
  }
  return grouped;
}
