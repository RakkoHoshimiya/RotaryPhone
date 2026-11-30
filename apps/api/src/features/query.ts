/**
 * The feature read side: the list the plan page renders, and the detail a
 * feature page opens.
 *
 * ## Why the detail returns *approved* documents and not "the current draft"
 *
 * A feature page has to answer "what did we agree to build?". The draft is not
 * that answer — it is what someone is in the middle of typing. So the detail
 * carries the approved revision of each document kind, pinned by `(rev,
 * sha256)`, and reports `null` where nothing has been approved yet. A caller
 * that renders `plan: null` as "no plan yet" is telling the truth; a caller
 * that rendered `current_rev` would be showing unreviewed text as if it were
 * agreed.
 *
 * The hash travels with the revision because the citation has to survive: RP-D05
 * lets an acceptance criterion cite a revision, and the citation is only
 * meaningful if it names the exact bytes somebody signed.
 *
 * ## Why one snapshot
 *
 * The feature row, its approved documents and the event watermark are read in a
 * single `REPEATABLE READ` transaction. Assembled from three reads, a page can
 * show a feature whose approved plan is the one it had a moment ago while the
 * watermark says otherwise, and a client resuming events from that watermark
 * would silently skip the approval it is displaying.
 *
 * ## Keyset, not offset
 *
 * Ordering is `number ASC` — the number RP-D02 allocates under the project row
 * lock, never reused. A page asks for `number > cursor`, so an insert between
 * two pages cannot shift rows across the boundary. Offset paging would repeat or
 * drop one row per insert, and the bug shows up only as "a feature vanished".
 */

import type { Pool, PoolClient } from "pg";

import { apiError } from "../http/errors.ts";
import { requireProjectRole, type ProjectGuardDeps, type ProjectPermission } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { readEventWatermark } from "../events/project-log.ts";
import { assertUuid } from "./mutations.ts";

/** Reading features is reading the plan. */
export const FEATURE_LIST_PERMISSION: ProjectPermission = "feature.read";

export const DEFAULT_FEATURE_PAGE_SIZE = 20;
export const MAX_FEATURE_PAGE_SIZE = 100;
/** Longest search string accepted; a longer one is a paste, not a filter. */
export const MAX_SEARCH_LENGTH = 200;

const FEATURE_COLUMNS = `id, project_id, number, feature_key, title, summary,
       milestone_id, owner_id, parent_id, version, created_at, updated_at`;

export interface FeatureSummary {
  id: string;
  projectId: string;
  number: number;
  /** `FEAT-042`. Immutable. */
  key: string;
  title: string;
  summary: string;
  milestoneId: string | null;
  ownerId: string;
  parentId: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface FeaturePage {
  features: readonly FeatureSummary[];
  nextCursor: string | null;
  hasMore: boolean;
  /** Highest event seq at the moment the page was read. */
  eventWatermark: string;
}

export interface FeatureListQuery {
  /** Matches the title or the key, case-insensitively. */
  q?: string;
  ownerId?: string;
  milestoneId?: string;
  /** `none` lists only features with no milestone. */
  parentId?: string;
  limit?: unknown;
  cursor?: string;
}

/** Where an accepted piece of text lives, pinned to the bytes that were signed. */
export interface ApprovedDocumentRef {
  documentId: string;
  kind: string;
  title: string;
  /** The revision number that carries the approval. */
  revision: number;
  /** sha256 of that revision's canonical content. */
  sha256: string;
  /** Status of the document now — can already be `draft` again after a newer edit. */
  status: string;
}

export interface FeatureDetail {
  feature: FeatureSummary;
  /** `null` when nothing of that kind has been approved yet. */
  requirement: ApprovedDocumentRef | null;
  /** `null` is the answer the plan asks for explicitly: no approved plan yet. */
  plan: ApprovedDocumentRef | null;
  acceptanceReport: ApprovedDocumentRef | null;
  /** Every approved document of the feature, whatever its kind. */
  approvedDocuments: readonly ApprovedDocumentRef[];
  parent: { id: string; key: string; title: string } | null;
  children: readonly { id: string; key: string; title: string }[];
  eventWatermark: string;
}

export interface FeatureQueryDeps extends ProjectGuardDeps {
  newId?: () => string;
}

interface FeatureRow {
  id: string;
  project_id: string;
  number: number;
  feature_key: string;
  title: string;
  summary: string;
  milestone_id: string | null;
  owner_id: string;
  parent_id: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

function toSummary(row: FeatureRow): FeatureSummary {
  return {
    id: row.id,
    projectId: row.project_id,
    number: row.number,
    key: row.feature_key,
    title: row.title,
    summary: row.summary,
    milestoneId: row.milestone_id,
    ownerId: row.owner_id,
    parentId: row.parent_id,
    version: row.version,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function normaliseLimit(raw: unknown): number {
  if (raw === undefined) return DEFAULT_FEATURE_PAGE_SIZE;
  const limit = typeof raw === "string" ? Number(raw) : raw;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) {
    throw apiError.validation("limit 必须是正整数", { field: "limit" });
  }
  if (limit > MAX_FEATURE_PAGE_SIZE) {
    throw apiError.validation(`limit 不得超过 ${MAX_FEATURE_PAGE_SIZE}`, { field: "limit" });
  }
  return limit;
}

export function encodeFeatureCursor(number: number): string {
  return Buffer.from(`feat:${number}`, "utf8").toString("base64url");
}

export function decodeFeatureCursor(raw: string): number {
  if (typeof raw !== "string" || raw === "") {
    throw apiError.validation("游标不能为空", { field: "cursor" });
  }
  const decoded = Buffer.from(raw, "base64url").toString("utf8");
  const match = /^feat:(\d+)$/.exec(decoded);
  if (match === null) {
    throw apiError.validation("游标格式不正确", { field: "cursor" });
  }
  const number = Number(match[1]);
  if (!Number.isInteger(number) || number < 1) {
    throw apiError.validation("游标格式不正确", { field: "cursor" });
  }
  return number;
}

/**
 * Escapes a user search string for `ILIKE`.
 *
 * Without this, a search for `50%` matches everything and a search for `a_b`
 * matches `aXb`; both look like "search is broken" to the person typing.
 */
export function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function normaliseSearch(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw apiError.validation("q 必须是字符串", { field: "q" });
  }
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (trimmed.length > MAX_SEARCH_LENGTH) {
    throw apiError.validation(`搜索词不得超过 ${MAX_SEARCH_LENGTH} 个字符`, { field: "q" });
  }
  return trimmed;
}

interface BuiltQuery {
  sql: string;
  params: unknown[];
}

function buildListQuery(
  projectId: string,
  query: FeatureListQuery,
  limit: number,
  cursor: number | null,
): BuiltQuery {
  const params: unknown[] = [projectId];
  const clauses = ["project_id = $1"];

  const search = normaliseSearch(query.q);
  if (search !== null) {
    params.push(`%${escapeLike(search)}%`);
    // Title *or* key: people quote `FEAT-042` and type "排程" in the same box.
    clauses.push(`(title ILIKE $${params.length} OR feature_key ILIKE $${params.length})`);
  }

  if (query.ownerId !== undefined && query.ownerId !== "") {
    params.push(query.ownerId.trim());
    clauses.push(`owner_id = $${params.length}`);
  }

  if (query.milestoneId !== undefined && query.milestoneId !== "") {
    if (query.milestoneId === "none") {
      clauses.push("milestone_id IS NULL");
    } else {
      params.push(assertUuid(query.milestoneId, "milestoneId"));
      clauses.push(`milestone_id = $${params.length}::uuid`);
    }
  }

  if (query.parentId !== undefined && query.parentId !== "") {
    if (query.parentId === "none") {
      clauses.push("parent_id IS NULL");
    } else {
      params.push(assertUuid(query.parentId, "parentId"));
      clauses.push(`parent_id = $${params.length}::uuid`);
    }
  }

  if (cursor !== null) {
    params.push(cursor);
    clauses.push(`number > $${params.length}::int`);
  }

  params.push(limit + 1);

  return {
    sql: `SELECT ${FEATURE_COLUMNS}
            FROM features
           WHERE ${clauses.join(" AND ")}
           ORDER BY number ASC
           LIMIT $${params.length}`,
    params,
  };
}

async function withSnapshot<T>(pool: Pick<Pool, "connect">, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * One page of features with the watermark it was read at.
 *
 * `hasMore` comes from the extra row, so a full last page does not hand out a
 * cursor that leads to an empty page.
 */
export async function listFeatures(
  deps: FeatureQueryDeps,
  principal: Principal,
  projectId: string,
  query: FeatureListQuery = {},
): Promise<FeaturePage> {
  await requireProjectRole(deps, principal, projectId, FEATURE_LIST_PERMISSION);
  const limit = normaliseLimit(query.limit);
  const cursor = query.cursor === undefined ? null : decodeFeatureCursor(query.cursor);
  const built = buildListQuery(projectId, query, limit, cursor);

  return withSnapshot(deps.pool, async (client) => {
    const { rows } = await client.query<FeatureRow>(built.sql, built.params);
    const watermark = await readEventWatermark(client, projectId);

    const page = rows.slice(0, limit);
    const hasMore = rows.length > limit;
    const last = page.at(-1);

    return {
      features: page.map(toSummary),
      nextCursor: hasMore && last !== undefined ? encodeFeatureCursor(last.number) : null,
      hasMore,
      eventWatermark: watermark,
    };
  });
}

interface ApprovedRow {
  id: string;
  kind: string;
  title: string;
  status: string;
  approved_rev: number | null;
  sha256: string | null;
}

function toRef(row: ApprovedRow): ApprovedDocumentRef | null {
  if (row.approved_rev === null || row.sha256 === null) return null;
  return {
    documentId: row.id,
    kind: row.kind,
    title: row.title,
    revision: row.approved_rev,
    sha256: row.sha256,
    status: row.status,
  };
}

/**
 * One feature with its approved documents, parent, children and watermark, all
 * from a single snapshot.
 *
 * The approved revision is joined on `(document_id, approved_rev)` rather than
 * read from `review_status` on the revision: approvals are decisions recorded
 * beside an append-only revision log (RP-D04), and the document's `approved_rev`
 * pointer is the only place that says which revision is currently signed.
 */
export async function getFeatureDetail(
  deps: FeatureQueryDeps,
  principal: Principal,
  projectId: string,
  featureId: string,
): Promise<FeatureDetail> {
  await requireProjectRole(deps, principal, projectId, FEATURE_LIST_PERMISSION);
  const id = assertUuid(featureId, "featureId");

  return withSnapshot(deps.pool, async (client) => {
    const anchor = await client.query<FeatureRow>(
      `SELECT ${FEATURE_COLUMNS} FROM features WHERE project_id = $1 AND id = $2::uuid`,
      [projectId, id],
    );
    const row = anchor.rows[0];
    if (row === undefined) {
      throw apiError.notFound("功能不存在或无权访问");
    }

    const documents = await client.query<ApprovedRow>(
      `SELECT d.id, d.kind, d.title, d.status, d.approved_rev, r.sha256
         FROM documents d
         LEFT JOIN document_revisions r
                ON r.document_id = d.id AND r.rev = d.approved_rev
        WHERE d.project_id = $1 AND d.feature_id = $2::uuid
        ORDER BY d.kind`,
      [projectId, id],
    );

    const approved: ApprovedDocumentRef[] = [];
    for (const document of documents.rows) {
      const ref = toRef(document);
      if (ref !== null) approved.push(ref);
    }
    const ofKind = (kind: string): ApprovedDocumentRef | null =>
      approved.find((ref) => ref.kind === kind) ?? null;

    const parent =
      row.parent_id === null
        ? { rows: [] as { id: string; feature_key: string; title: string }[] }
        : await client.query<{ id: string; feature_key: string; title: string }>(
            `SELECT id, feature_key, title FROM features WHERE project_id = $1 AND id = $2::uuid`,
            [projectId, row.parent_id],
          );

    const children = await client.query<{ id: string; feature_key: string; title: string }>(
      `SELECT id, feature_key, title FROM features
        WHERE project_id = $1 AND parent_id = $2::uuid
        ORDER BY number`,
      [projectId, id],
    );

    const watermark = await readEventWatermark(client, projectId);
    const parentRow = parent.rows[0];

    return {
      feature: toSummary(row),
      requirement: ofKind("requirement"),
      plan: ofKind("plan"),
      acceptanceReport: ofKind("acceptance_report"),
      approvedDocuments: approved,
      parent: parentRow === undefined ? null : { id: parentRow.id, key: parentRow.feature_key, title: parentRow.title },
      children: children.rows.map((child) => ({ id: child.id, key: child.feature_key, title: child.title })),
      eventWatermark: watermark,
    };
  });
}

/** Counts features per owner, for the plan page's "who owns what" strip. */
export async function countFeaturesByOwner(
  deps: FeatureQueryDeps,
  principal: Principal,
  projectId: string,
): Promise<readonly { ownerId: string; total: number }[]> {
  await requireProjectRole(deps, principal, projectId, FEATURE_LIST_PERMISSION);
  const { rows } = await deps.pool.query<{ owner_id: string; total: string }>(
    `SELECT owner_id, count(*)::text AS total FROM features WHERE project_id = $1 GROUP BY owner_id ORDER BY owner_id`,
    [projectId],
  );
  return rows.map((row) => ({ ownerId: row.owner_id, total: Number(row.total) }));
}

/** Total features in the project, for the empty-state decision on the plan page. */
export async function countFeatures(
  deps: FeatureQueryDeps,
  principal: Principal,
  projectId: string,
): Promise<number> {
  await requireProjectRole(deps, principal, projectId, FEATURE_LIST_PERMISSION);
  const { rows } = await deps.pool.query<{ total: string }>(
    "SELECT count(*)::text AS total FROM features WHERE project_id = $1",
    [projectId],
  );
  return Number(rows[0]?.total ?? "0");
}
