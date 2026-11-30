/**
 * Documents and their revision history.
 *
 * A document is the stable identity (`documentId`); a revision is the content.
 * Work orders, acceptance criteria and tickets quote the triple
 * `{documentId, revisionNo, sha256}`, so every one of those three has to still
 * resolve to the same bytes years later. That single requirement drives the
 * whole module:
 *
 * 1. **Appending, never editing.** Saving a new revision inserts a row and moves
 *    `documents.current_rev`. Nothing ever updates a revision row — the migration
 *    enforces that with a trigger, so even a hand-written `UPDATE` fails instead
 *    of quietly rewriting what a signed reference points at.
 *
 * 2. **The hash is derived, never trusted.** `sha256` is recomputed from the
 *    canonical form of `(body, structured)` on every read and compared with the
 *    stored value. A caller that hands us a hash is ignored; a row that was
 *    altered outside the API fails loudly instead of returning the wrong bytes
 *    under a hash someone signed.
 *
 * 3. **Concurrent edits collide visibly.** `expectedVersion` is the revision the
 *    caller read. A second writer holding a stale revision gets 409 with the
 *    current revision in `details`, which is what "show the difference for the
 *    author to resolve" needs.
 *
 * 4. **Drafts are for writers.** A reader (`document.read` without
 *    `document.write`) sees only revisions that were approved. Otherwise a
 *    half-finished requirement section would be indistinguishable from the one
 *    the project actually agreed to.
 *
 * Two smaller rules have their own comment below: one logical document per
 * `(project, scope, kind, feature)`, and the byte/depth ceilings on Markdown.
 */

import { createHash, randomUUID } from "node:crypto";
import type { PoolClient, QueryResult } from "pg";

import { ApiError, apiError } from "../http/errors.ts";
import { requireProjectRole, type ProjectGuardDeps, type ProjectPermission } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { canonicalJson, withReceipt } from "../db/command-receipt.ts";

/** Reading documents is reading the plan. */
export const DOCUMENT_READ_PERMISSION: ProjectPermission = "document.read";
/** Writing drafts is authoring the plan. */
export const DOCUMENT_WRITE_PERMISSION: ProjectPermission = "document.write";

export const DOCUMENT_SCOPES = ["feature", "project"] as const;
export type DocumentScope = (typeof DOCUMENT_SCOPES)[number];

export const DOCUMENT_KINDS = ["requirement", "plan", "acceptance_report", "overview"] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

export const REVIEW_STATUSES = ["draft", "in_review", "approved", "rejected"] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

/** 256 KiB. A document past this is two documents. */
export const MAX_BODY_BYTES = 256 * 1024;
/** Deepest ATX heading accepted. Deeper nesting is a table of contents, not a section. */
export const MAX_HEADING_DEPTH = 4;
/** Deepest nesting accepted inside `structured`. */
export const MAX_STRUCTURED_DEPTH = 6;
/** Most keys accepted across the whole `structured` tree. */
export const MAX_STRUCTURED_KEYS = 200;
/** Longest single string value accepted inside `structured`. */
export const MAX_STRUCTURED_STRING = 4000;

export const DEFAULT_REVISION_PAGE_SIZE = 20;
export const MAX_REVISION_PAGE_SIZE = 100;

export interface Document {
  id: string;
  projectId: string;
  scope: DocumentScope;
  featureId: string | null;
  kind: DocumentKind;
  title: string;
  status: ReviewStatus;
  currentRev: number;
  approvedRev: number | null;
  /** What this caller is allowed to see: `currentRev` for writers, `approvedRev` otherwise. */
  visibleRev: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface RevisionSummary {
  documentId: string;
  rev: number;
  sha256: string;
  byteSize: number;
  reviewStatus: ReviewStatus;
  author: string;
  createdAt: string;
}

export interface RevisionDetail extends RevisionSummary {
  body: string;
  structured: Record<string, unknown>;
}

export interface CreateDocumentInput {
  scope: DocumentScope;
  kind: DocumentKind;
  featureId?: string | null;
  title?: string;
  body: string;
  structured?: Record<string, unknown>;
  /** Required: creating a document must be safe to retry after a dropped response. */
  commandKey: string;
}

export interface SaveRevisionInput {
  /** The revision the caller read. Compare-and-set token. */
  expectedVersion: number;
  body: string;
  structured?: Record<string, unknown>;
  commandKey: string;
}

export interface ListDocumentsQuery {
  featureId?: string | null;
  scope?: DocumentScope;
}

export interface RevisionPage {
  revisions: RevisionSummary[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface DocumentDeps extends ProjectGuardDeps {
  newId?: () => string;
  now?: () => Date;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA_PATTERN = /^[0-9a-f]{64}$/;
const ATX_HEADING = /^(#{1,6})\s+\S/;
const MAX_TITLE_LENGTH = 200;

/* ------------------------------------------------------------------ */
/* canonical form and hashing                                          */
/* ------------------------------------------------------------------ */

/**
 * The bytes a `sha256` promises.
 *
 * Body and structured fields are hashed together because they are one document:
 * a structured field edited without its prose is still a different document, and
 * splitting them would let a reference verify half its payload. `canonicalJson`
 * sorts keys, so a client that serializes its body differently on retry still
 * produces the same hash.
 */
export function canonicalDocument(body: string, structured: Record<string, unknown> = {}): string {
  return canonicalJson({ body, structured });
}

export function hashDocument(body: string, structured: Record<string, unknown> = {}): string {
  return createHash("sha256").update(canonicalDocument(body, structured), "utf8").digest("hex");
}

/* ------------------------------------------------------------------ */
/* validation                                                          */
/* ------------------------------------------------------------------ */

export function isDocumentScope(value: unknown): value is DocumentScope {
  return typeof value === "string" && (DOCUMENT_SCOPES as readonly string[]).includes(value);
}

export function isDocumentKind(value: unknown): value is DocumentKind {
  return typeof value === "string" && (DOCUMENT_KINDS as readonly string[]).includes(value);
}

export function isReviewStatus(value: unknown): value is ReviewStatus {
  return typeof value === "string" && (REVIEW_STATUSES as readonly string[]).includes(value);
}

/**
 * `overview` is the only project-scoped kind; everything else hangs off a
 * feature. The migration enforces the same rule, so an impossible pair cannot be
 * written even by hand.
 */
export function assertScopeKind(scope: unknown, kind: unknown, featureId: unknown): {
  scope: DocumentScope;
  kind: DocumentKind;
  featureId: string | null;
} {
  if (!isDocumentScope(scope)) {
    throw apiError.validation(`文档范围只能是 ${DOCUMENT_SCOPES.join(" / ")}`, { field: "scope" });
  }
  if (!isDocumentKind(kind)) {
    throw apiError.validation(`文档类型只能是 ${DOCUMENT_KINDS.join(" / ")}`, { field: "kind" });
  }
  if ((scope === "project") !== (kind === "overview")) {
    throw apiError.validation("项目级文档只能是总览，其余文档必须挂在功能下", { field: "kind" });
  }
  if (scope === "feature") {
    if (typeof featureId !== "string" || !UUID_PATTERN.test(featureId.trim())) {
      throw apiError.validation("功能级文档必须给出所属功能的 UUID", { field: "featureId" });
    }
    return { scope, kind, featureId: featureId.trim().toLowerCase() };
  }
  if (featureId !== undefined && featureId !== null) {
    throw apiError.validation("项目级文档不能指定功能", { field: "featureId" });
  }
  return { scope, kind, featureId: null };
}

export function assertDocumentTitle(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") {
    throw apiError.validation("文档标题必须是字符串", { field: "title" });
  }
  const title = raw.trim();
  if (title.length > MAX_TITLE_LENGTH) {
    throw apiError.validation(`文档标题不能超过 ${MAX_TITLE_LENGTH} 个字符`, { field: "title" });
  }
  return title;
}

/**
 * Markdown body checks: bytes and heading depth.
 *
 * Byte count, not character count, because the stored column and the hash are
 * both about bytes: a 300 KiB comment made of CJK characters is a few hundred
 * thousand characters and would pass a naive `length` check.
 *
 * Heading depth is capped because the document types have a fixed outline
 * (background, scope, criteria, constraints). A level-6 heading means the author
 * is encoding a data structure into prose, and the structured fields exist for
 * that.
 */
export function assertBody(raw: unknown): string {
  if (typeof raw !== "string") {
    throw apiError.validation("文档正文必须是字符串", { field: "body" });
  }
  const bytes = Buffer.byteLength(raw, "utf8");
  if (bytes > MAX_BODY_BYTES) {
    throw apiError.validation(`文档正文不能超过 ${MAX_BODY_BYTES} 字节（当前 ${bytes} 字节）`, {
      field: "body",
      maxBytes: MAX_BODY_BYTES,
    });
  }
  if (raw.includes("\u0000")) {
    throw apiError.validation("文档正文不能包含空字符", { field: "body" });
  }

  let fence: string | null = null;
  for (const line of raw.split("\n")) {
    const trimmed = line.trimStart();
    // Inside a fenced block a `### inside a code sample` is content, not structure.
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "";
      if (fence === null) fence = marker[0] ?? "`";
      else if (marker[0] === fence) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const heading = ATX_HEADING.exec(line);
    if (heading) {
      const depth = (heading[1] ?? "").length;
      if (depth > MAX_HEADING_DEPTH) {
        throw apiError.validation(
          `文档标题层级不能超过 ${MAX_HEADING_DEPTH} 级（发现 ${depth} 级）；更细的层级请使用结构化字段`,
          { field: "body", maxHeadingDepth: MAX_HEADING_DEPTH },
        );
      }
    }
  }
  return raw;
}

/**
 * Validate the structured side.
 *
 * Structured fields are JSON Schema-validated in RP-D04; this module only
 * enforces the shape limits that keep a row storable and a diff readable.
 * Arrays and objects are walked so the key budget covers the whole tree, not
 * just the top level.
 */
export function assertStructured(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw apiError.validation("结构化字段必须是 JSON 对象", { field: "structured" });
  }

  let keys = 0;
  const walk = (value: unknown, depth: number, path: string): void => {
    if (depth > MAX_STRUCTURED_DEPTH) {
      throw apiError.validation(`结构化字段最多嵌套 ${MAX_STRUCTURED_DEPTH} 层`, {
        field: "structured",
        path,
      });
    }
    if (value === null) return;
    if (typeof value === "string") {
      if (value.length > MAX_STRUCTURED_STRING) {
        throw apiError.validation(`结构化字段的字符串不能超过 ${MAX_STRUCTURED_STRING} 个字符`, {
          field: "structured",
          path,
        });
      }
      return;
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw apiError.validation("结构化字段不能包含 NaN 或 Infinity", { field: "structured", path });
      }
      return;
    }
    if (typeof value === "boolean") return;
    if (Array.isArray(value)) {
      if (value.length > 500) {
        throw apiError.validation("结构化字段的数组最多 500 项", { field: "structured", path });
      }
      value.forEach((item, index) => walk(item, depth + 1, `${path}[${index}]`));
      return;
    }
    if (typeof value === "object") {
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        if (key === "") {
          throw apiError.validation("结构化字段不能有空键", { field: "structured", path });
        }
        if (++keys > MAX_STRUCTURED_KEYS) {
          throw apiError.validation(`结构化字段最多 ${MAX_STRUCTURED_KEYS} 个键`, { field: "structured" });
        }
        walk(item, depth + 1, `${path}.${key}`);
      }
      return;
    }
    throw apiError.validation("结构化字段只能包含 JSON 标量、数组和对象", { field: "structured", path });
  };

  walk(raw, 1, "$");
  // Round-tripping normalises undefined away and proves the value is serialisable.
  const encoded = JSON.stringify(raw);
  if (encoded === undefined) {
    throw apiError.validation("结构化字段无法序列化为 JSON", { field: "structured" });
  }
  return JSON.parse(encoded) as Record<string, unknown>;
}

/* ------------------------------------------------------------------ */
/* acceptance criteria                                                 */
/* ------------------------------------------------------------------ */

/** `AC-042-01`: the prefix is what makes an id recognisable out of context. */
export const CRITERION_ID_PATTERN = /^AC-[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
export const MAX_CRITERIA = 50;
export const MAX_CRITERION_DESCRIPTION = 500;

/**
 * One acceptance criterion as it is stored inside `structured.criteria`.
 *
 * The stable id is supplied by the author and never derived from position: a
 * criterion that gets inserted above another must not renumber it, because
 * evidence already points at `AC-042-01`. That is the whole reason the id is a
 * field and not an index.
 */
export interface AcceptanceCriterion {
  stableId: string;
  description: string;
  required: boolean;
}

/**
 * Normalise and validate `structured.criteria`.
 *
 * Returns `undefined` when the document carries no criteria at all, so a plan
 * (which has none) is not forced to declare an empty list. When the key *is*
 * present, a malformed entry is a 422 at write time rather than a surprise at
 * read time — an acceptance criterion that cannot be quoted is not usable.
 */
export function assertCriteria(raw: unknown): AcceptanceCriterion[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw apiError.validation("验收标准必须是数组", { field: "structured.criteria" });
  }
  if (raw.length > MAX_CRITERIA) {
    throw apiError.validation(`验收标准最多 ${MAX_CRITERIA} 条`, { field: "structured.criteria" });
  }

  const seen = new Set<string>();
  const normalised: AcceptanceCriterion[] = [];
  raw.forEach((entry, index) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw apiError.validation(
        `第 ${index + 1} 条验收标准必须是对象，包含 stableId、description、required；裸字符串在修订之间无法保持身份`,
        { field: `structured.criteria[${index}]` },
      );
    }
    const record = entry as Record<string, unknown>;
    const stableId = typeof record.stableId === "string" ? record.stableId.trim() : "";
    const description = typeof record.description === "string" ? record.description.trim() : "";
    const required = record.required === undefined ? true : record.required;

    if (stableId === "") {
      throw apiError.validation(`第 ${index + 1} 条验收标准缺少 stableId`, {
        field: `structured.criteria[${index}].stableId`,
      });
    }
    if (!CRITERION_ID_PATTERN.test(stableId)) {
      throw apiError.validation(
        `验收标准标识必须形如 AC-042-01（字母数字、点、下划线、冒号、连字符，不超过 64 个字符）：${stableId}`,
        { field: `structured.criteria[${index}].stableId` },
      );
    }
    if (seen.has(stableId)) {
      // Duplicate ids inside one revision make "AC-042-01 passed" ambiguous, and
      // the primary key would reject the insert anyway — but with a message that
      // names a constraint instead of the duplicate.
      throw apiError.validation(`同一版本内验收标准标识重复：${stableId}`, {
        field: `structured.criteria[${index}].stableId`,
      });
    }
    if (description === "") {
      throw apiError.validation(`验收标准 ${stableId} 的描述不能为空`, {
        field: `structured.criteria[${index}].description`,
      });
    }
    if (description.length > MAX_CRITERION_DESCRIPTION) {
      throw apiError.validation(
        `验收标准 ${stableId} 的描述不能超过 ${MAX_CRITERION_DESCRIPTION} 个字符`,
        { field: `structured.criteria[${index}].description` },
      );
    }
    if (typeof required !== "boolean") {
      throw apiError.validation(`验收标准 ${stableId} 的 required 必须是布尔值`, {
        field: `structured.criteria[${index}].required`,
      });
    }

    seen.add(stableId);
    normalised.push({ stableId, description, required });
  });

  return normalised;
}

/** Validates criteria whenever they appear inside a structured payload. */
function assertStructuredWithCriteria(raw: unknown): Record<string, unknown> {
  const structured = assertStructured(raw);
  if (Object.hasOwn(structured, "criteria")) {
    assertCriteria(structured.criteria);
  }
  return structured;
}

export function assertExpectedVersion(raw: unknown): number {
  if (!Number.isInteger(raw) || (raw as number) < 1) {
    throw apiError.validation("expectedVersion 必须是正整数", { field: "expectedVersion" });
  }
  return raw as number;
}

function assertCommandKey(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation("commandKey 不能为空", { field: "commandKey" });
  }
  const key = raw.trim();
  if (key.length > 200) {
    throw apiError.validation("commandKey 最长为 200 个字符", { field: "commandKey" });
  }
  return key;
}

function assertReviewStatus(raw: unknown): ReviewStatus | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isReviewStatus(raw)) {
    throw apiError.validation(`评审状态只能是 ${REVIEW_STATUSES.join(" / ")}`, { field: "reviewStatus" });
  }
  return raw;
}

/* ------------------------------------------------------------------ */
/* row mapping                                                         */
/* ------------------------------------------------------------------ */

interface DocumentRow {
  id: string;
  project_id: string;
  scope: DocumentScope;
  feature_id: string | null;
  kind: DocumentKind;
  title: string;
  status: ReviewStatus;
  current_rev: number;
  approved_rev: number | null;
  created_at: Date;
  updated_at: Date;
}

interface RevisionRow {
  document_id: string;
  rev: number;
  sha256: string;
  byte_size: number;
  review_status: ReviewStatus;
  author: string;
  created_at: Date;
  body?: string;
  structured?: Record<string, unknown>;
}

const DOCUMENT_COLUMNS = `
  id, project_id, scope, feature_id, kind, title, status,
  current_rev, approved_rev, created_at, updated_at
`;

const REVISION_SUMMARY_COLUMNS = `
  document_id, rev, sha256, byte_size, review_status, author, created_at
`;

function toDocument(row: DocumentRow, canWrite: boolean): Document {
  const visibleRev = canWrite ? row.current_rev : row.approved_rev;
  return {
    id: row.id,
    projectId: row.project_id,
    scope: row.scope,
    featureId: row.feature_id,
    kind: row.kind,
    title: row.title,
    status: row.status,
    currentRev: row.current_rev,
    approvedRev: row.approved_rev,
    visibleRev,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function toRevisionSummary(row: RevisionRow): RevisionSummary {
  return {
    documentId: row.document_id,
    rev: row.rev,
    sha256: row.sha256,
    byteSize: row.byte_size,
    reviewStatus: row.review_status,
    author: row.author,
    createdAt: row.created_at.toISOString(),
  };
}

/* ------------------------------------------------------------------ */
/* authorisation                                                       */
/* ------------------------------------------------------------------ */

/**
 * Resolve the caller's access once and reuse it.
 *
 * `document.write` implies `document.read` in the role table, so a writer is
 * also a reader; asking the guard twice would double the query for no benefit.
 */
async function accessFor(
  deps: DocumentDeps,
  principal: Principal,
  projectId: string,
): Promise<{ canWrite: boolean }> {
  const access = await requireProjectRole(deps, principal, projectId, DOCUMENT_READ_PERMISSION);
  return { canWrite: access.permissions.includes(DOCUMENT_WRITE_PERMISSION) };
}

async function requireWriter(
  deps: DocumentDeps,
  principal: Principal,
  projectId: string,
): Promise<void> {
  await requireProjectRole(deps, principal, projectId, DOCUMENT_WRITE_PERMISSION);
}

/* ------------------------------------------------------------------ */
/* create                                                              */
/* ------------------------------------------------------------------ */

/**
 * Create a document and its first revision.
 *
 * The stable id is allocated inside the transaction and returned through the
 * idempotency receipt, so a retried create returns the *same* id. Without the
 * receipt a dropped response would leave the caller unable to tell whether its
 * document exists, and a naive retry would hit the logical-key conflict with no
 * way to find the id of the row that won.
 */
export async function createDocument(
  deps: DocumentDeps,
  principal: Principal,
  projectId: string,
  input: CreateDocumentInput,
): Promise<Document> {
  await requireWriter(deps, principal, projectId);

  const target = assertScopeKind(input.scope, input.kind, input.featureId);
  const title = assertDocumentTitle(input.title);
  const body = assertBody(input.body);
  const structured = assertStructuredWithCriteria(input.structured);
  const commandKey = assertCommandKey(input.commandKey);
  const sha256 = hashDocument(body, structured);
  const byteSize = Buffer.byteLength(body, "utf8");

  const id = (deps.newId ?? (() => randomUUID()))();
  const now = (deps.now ?? (() => new Date()))();

  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");
    // Project row first: `appendProjectEvent` takes the same lock, and taking it
    // earlier means every writer in this project queues in one order.
    const locked = await client.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [projectId]);
    if (locked.rowCount === 0) {
      throw apiError.notFound("项目不存在或无权访问");
    }
    if (target.featureId !== null) {
      const feature = await client.query("SELECT 1 FROM features WHERE project_id = $1 AND id = $2::uuid", [
        projectId,
        target.featureId,
      ]);
      if (feature.rowCount === 0) {
        throw apiError.validation("文档必须挂在当前项目的功能下", { field: "featureId" });
      }
    }

    const outcome = await withReceipt(
      client,
      {
        projectId,
        principalId: principal.id,
        operation: "document.create",
        // Empty: this command creates a resource, so the key alone identifies it.
      },
      commandKey,
      // The request hash covers everything that distinguishes one create from
      // another, not just the body: two creates with the same text but a
      // different scope are different commands, and reusing the key for them
      // must be an IDEMPOTENCY_MISMATCH rather than a silent replay.
      hashDocument(
        canonicalJson({
          body,
          structured,
          scope: target.scope,
          kind: target.kind,
          featureId: target.featureId,
          title,
        }),
      ),
      async () => {
        const inserted = await client.query<DocumentRow>(
          `INSERT INTO documents
             (id, project_id, scope, feature_id, kind, title, status, current_rev,
              approved_rev, created_by, created_at, updated_at)
           VALUES ($1, $2, $3, $4::uuid, $5, $6, 'draft', 1, NULL, $7, $8, $8)
           RETURNING ${DOCUMENT_COLUMNS}`,
          [id, projectId, target.scope, target.featureId, target.kind, title, principal.id, now],
        ).catch((error: unknown) => {
          if (isUniqueViolation(error, "documents_logical_key")) {
            // The unique index is the source of truth for "one document per
            // (scope, kind, feature)"; the API turns it into a conflict that
            // names the existing shape, because the useful next action is to
            // open that document, not to retry.
            throw new ApiError(
              "CONFLICT",
              "该项目下此归属与类型已存在文档，请直接追加修订",
              { scope: target.scope, kind: target.kind, featureId: target.featureId },
            );
          }
          throw error;
        });
        const row = inserted.rows[0];
        if (!row) throw apiError.internal("文档创建后未能读回");

        await client.query(
          `INSERT INTO document_revisions
             (document_id, project_id, rev, sha256, body, structured, byte_size, review_status, author, created_at)
           VALUES ($1, $2, 1, $3, $4, $5::jsonb, $6, 'draft', $7, $8)`,
          [row.id, projectId, sha256, body, JSON.stringify(structured), byteSize, principal.id, now],
        );

        await appendProjectEvent(client, {
          projectId,
          type: "document.created",
          resourceId: row.id,
          version: 1,
          summary: {
            documentId: row.id,
            scope: row.scope,
            kind: row.kind,
            featureId: row.feature_id,
            rev: 1,
            sha256,
          },
        });

        return toDocument(row, true);
      },
    );

    await client.query("COMMIT");
    return outcome.value;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/* ------------------------------------------------------------------ */
/* append a revision                                                   */
/* ------------------------------------------------------------------ */

/**
 * Append revision `currentRev + 1`, provided the caller read `expectedVersion`.
 *
 * Two writers that both read revision 3 must not both produce revision 4: the
 * second would silently overwrite the first author's paragraph under the same
 * revision number, and any reference issued against "revision 4" would be
 * ambiguous. The loser gets 409 with the current revision, and the UI shows the
 * difference.
 */
export async function saveRevision(
  deps: DocumentDeps,
  principal: Principal,
  projectId: string,
  documentId: string,
  input: SaveRevisionInput,
): Promise<RevisionDetail> {
  await requireWriter(deps, principal, projectId);

  if (!UUID_PATTERN.test(documentId)) {
    throw apiError.notFound("文档不存在或无权访问");
  }
  const expectedVersion = assertExpectedVersion(input.expectedVersion);
  const body = assertBody(input.body);
  const structured =
    input.structured === undefined ? undefined : assertStructuredWithCriteria(input.structured);
  const commandKey = assertCommandKey(input.commandKey);
  const sha256 = hashDocument(body, structured ?? {});
  const byteSize = Buffer.byteLength(body, "utf8");
  const now = (deps.now ?? (() => new Date()))();

  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");
    const locked = await client.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [projectId]);
    if (locked.rowCount === 0) {
      throw apiError.notFound("项目不存在或无权访问");
    }

    const outcome = await withReceipt(
      client,
      { projectId, principalId: principal.id, operation: "document.revision", resourceId: documentId },
      commandKey,
      sha256,
      async () => {
        const current = await client.query<DocumentRow>(
          `SELECT ${DOCUMENT_COLUMNS} FROM documents WHERE project_id = $1 AND id = $2::uuid FOR UPDATE`,
          [projectId, documentId],
        );
        const row = current.rows[0];
        if (!row) throw apiError.notFound("文档不存在或无权访问");
        if (row.current_rev !== expectedVersion) {
          throw new ApiError(
            "STALE_VERSION",
            `文档已被修改（当前修订 ${row.current_rev}），请刷新后重新编辑`,
            { currentVersion: row.current_rev, currentRev: row.current_rev, documentId },
          );
        }

        const rev = row.current_rev + 1;
        // A revision that does not say what it changed its structured fields from
        // cannot be diffed; carry the previous object forward when the caller
        // omits it.
        const nextStructured =
          structured ??
          (await readStructured(client, documentId, row.current_rev));
        const nextSha = hashDocument(body, nextStructured);

        await client.query(
          `INSERT INTO document_revisions
             (document_id, project_id, rev, sha256, body, structured, byte_size, review_status, author, created_at)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, 'draft', $8, $9)`,
          [documentId, projectId, rev, nextSha, body, JSON.stringify(nextStructured), byteSize, principal.id, now],
        );

        const updated = await client.query<DocumentRow>(
          `UPDATE documents
              SET current_rev = $3,
                  -- A new draft on top of an approved document is a candidate, not
                  -- the approved text: the status drops back to a draft while
                  -- the approved_rev column keeps pointing at the signed revision, so readers
                  -- keep seeing what was agreed until RP-D04 signs the candidate.
                  status = CASE WHEN status = 'approved' THEN 'draft' ELSE status END,
                  updated_at = $4
            WHERE project_id = $1 AND id = $2::uuid
            RETURNING ${DOCUMENT_COLUMNS}`,
          [projectId, documentId, rev, now],
        );
        const fresh = updated.rows[0];
        if (!fresh) throw apiError.internal("文档修订后未能读回");

        await appendProjectEvent(client, {
          projectId,
          type: "document.revision",
          resourceId: documentId,
          version: rev,
          summary: {
            documentId,
            rev,
            sha256: nextSha,
            byteSize,
            kind: fresh.kind,
            scope: fresh.scope,
          },
        });

        return {
          ...toRevisionSummary({
            document_id: documentId,
            rev,
            sha256: nextSha,
            byte_size: byteSize,
            review_status: "draft",
            author: principal.id,
            created_at: now,
          }),
          body,
          structured: nextStructured,
        } satisfies RevisionDetail;
      },
    );

    await client.query("COMMIT");
    return outcome.value;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function readStructured(
  client: PoolClient,
  documentId: string,
  rev: number,
): Promise<Record<string, unknown>> {
  const previous = await client.query<{ structured: Record<string, unknown> }>(
    "SELECT structured FROM document_revisions WHERE document_id = $1::uuid AND rev = $2",
    [documentId, rev],
  );
  return previous.rows[0]?.structured ?? {};
}

/* ------------------------------------------------------------------ */
/* reads                                                               */
/* ------------------------------------------------------------------ */

export async function listDocuments(
  deps: DocumentDeps,
  principal: Principal,
  projectId: string,
  query: ListDocumentsQuery = {},
): Promise<Document[]> {
  const { canWrite } = await accessFor(deps, principal, projectId);

  const clauses = ["project_id = $1"];
  const values: unknown[] = [projectId];
  if (query.featureId !== undefined && query.featureId !== null) {
    if (typeof query.featureId !== "string" || !UUID_PATTERN.test(query.featureId)) {
      throw apiError.validation("featureId 必须是 UUID", { field: "featureId" });
    }
    values.push(query.featureId.toLowerCase());
    clauses.push(`feature_id = $${values.length}::uuid`);
  }
  if (query.scope !== undefined) {
    if (!isDocumentScope(query.scope)) {
      throw apiError.validation(`文档范围只能是 ${DOCUMENT_SCOPES.join(" / ")}`, { field: "scope" });
    }
    values.push(query.scope);
    clauses.push(`scope = $${values.length}`);
  }
  // A reader with no approved revision has nothing to read; hiding the row is
  // honest, listing it with an empty history is not.
  if (!canWrite) clauses.push("approved_rev IS NOT NULL");

  const result = await deps.pool.query<DocumentRow>(
    `SELECT ${DOCUMENT_COLUMNS} FROM documents
      WHERE ${clauses.join(" AND ")}
      ORDER BY kind ASC, created_at ASC, id ASC`,
    values,
  );
  return result.rows.map((row) => toDocument(row, canWrite));
}

export async function getDocument(
  deps: DocumentDeps,
  principal: Principal,
  projectId: string,
  documentId: string,
): Promise<Document> {
  const { canWrite } = await accessFor(deps, principal, projectId);
  const document = await readDocument(deps.pool, projectId, documentId);
  if (!document || (!canWrite && document.approved_rev === null)) {
    throw apiError.notFound("文档不存在或无权访问");
  }
  return toDocument(document, canWrite);
}

async function readDocument(
  reader: Pick<PoolClient, "query"> | DocumentDeps["pool"],
  projectId: string,
  documentId: string,
): Promise<DocumentRow | null> {
  if (!UUID_PATTERN.test(documentId)) return null;
  const result = await reader.query<DocumentRow>(
    `SELECT ${DOCUMENT_COLUMNS} FROM documents WHERE project_id = $1 AND id = $2::uuid`,
    [projectId, documentId],
  );
  return result.rows[0] ?? null;
}

/**
 * Revision history, newest first, with a cursor.
 *
 * Cursor is the last `rev` returned rather than an offset: offsets shift when a
 * new revision lands mid-scroll, which would duplicate or skip a row exactly
 * when someone is reading a document another person is editing.
 */
export async function listRevisions(
  deps: DocumentDeps,
  principal: Principal,
  projectId: string,
  documentId: string,
  options: { cursor?: string | null; limit?: number } = {},
): Promise<RevisionPage> {
  const { canWrite } = await accessFor(deps, principal, projectId);
  const document = await readDocument(deps.pool, projectId, documentId);
  if (!document || (!canWrite && document.approved_rev === null)) {
    throw apiError.notFound("文档不存在或无权访问");
  }

  const limit = normalizeLimit(options.limit);
  const before = parseCursor(options.cursor);

  const values: unknown[] = [documentId];
  const clauses = ["document_id = $1::uuid"];
  if (before !== null) {
    values.push(before);
    clauses.push(`rev < $${values.length}`);
  }
  // A reader sees the history up to the signed revision, and nothing past it.
  // Visibility is derived from `documents.approved_rev` rather than from
  // `review_status` on the row because revisions are append-only: an approval
  // must not have to rewrite a stored row, so the pointer lives on the document.
  if (!canWrite) {
    values.push(document.approved_rev);
    clauses.push(`rev <= $${values.length}`);
  }

  values.push(limit + 1);
  const result = await deps.pool.query<RevisionRow>(
    `SELECT ${REVISION_SUMMARY_COLUMNS} FROM document_revisions
      WHERE ${clauses.join(" AND ")}
      ORDER BY rev DESC
      LIMIT $${values.length}`,
    values,
  );

  const rows = result.rows.slice(0, limit);
  const last = rows[rows.length - 1];
  return {
    revisions: rows.map(toRevisionSummary),
    nextCursor: result.rows.length > limit && last ? String(last.rev) : null,
    hasMore: result.rows.length > limit,
  };
}

/**
 * Read one revision's body, verifying its hash.
 *
 * The stored `sha256` is compared against the value recomputed from the bytes we
 * are about to return. If they differ, the row was modified outside this module
 * (the trigger makes that hard, not impossible — a superuser can disable it), and
 * returning the body under a hash someone signed would be worse than failing.
 */
export async function getRevision(
  deps: DocumentDeps,
  principal: Principal,
  projectId: string,
  documentId: string,
  rev: number,
): Promise<RevisionDetail> {
  const { canWrite } = await accessFor(deps, principal, projectId);
  if (!Number.isInteger(rev) || rev < 1) {
    throw apiError.validation("rev 必须是正整数", { field: "rev" });
  }
  const document = await readDocument(deps.pool, projectId, documentId);
  if (!document) throw apiError.notFound("文档不存在或无权访问");

  const result = await deps.pool.query<RevisionRow>(
    `SELECT ${REVISION_SUMMARY_COLUMNS}, body, structured
       FROM document_revisions
      WHERE document_id = $1::uuid AND rev = $2`,
    [documentId, rev],
  );
  const row = result.rows[0];
  if (!row) throw apiError.notFound("修订不存在");

  const approvedRev = document.approved_rev;
  if (!canWrite && (approvedRev === null || rev > approvedRev)) {
    // Same 404 as "no such revision": a reader must not be able to probe which
    // revision numbers exist as unsigned drafts.
    throw apiError.notFound("修订不存在");
  }

  const body = row.body ?? "";
  const structured = row.structured ?? {};
  const recomputed = hashDocument(body, structured);
  if (!SHA_PATTERN.test(row.sha256) || recomputed !== row.sha256) {
    throw apiError.internal("修订内容与记录的哈希不一致，已拒绝返回");
  }

  return { ...toRevisionSummary(row), body, structured };
}

function normalizeLimit(raw: unknown): number {
  if (raw === undefined || raw === null) return DEFAULT_REVISION_PAGE_SIZE;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw apiError.validation("limit 必须是正整数", { field: "limit" });
  }
  return Math.min(raw, MAX_REVISION_PAGE_SIZE);
}

function parseCursor(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
    throw apiError.validation("cursor 必须是修订号", { field: "cursor" });
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw apiError.validation("cursor 必须是修订号", { field: "cursor" });
  }
  return value;
}

function isUniqueViolation(error: unknown, constraint: string): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { code?: unknown; constraint?: unknown };
  return candidate.code === "23505" && candidate.constraint === constraint;
}

/** Exposed for callers that build a reference: `{documentId, rev, sha256}`. */
export function documentReference(detail: RevisionDetail): {
  documentId: string;
  revisionNo: number;
  sha256: string;
} {
  return { documentId: detail.documentId, revisionNo: detail.rev, sha256: detail.sha256 };
}

/** Re-exported so the API layer can type its responses without importing twice. */
export type { PoolClient, QueryResult };
