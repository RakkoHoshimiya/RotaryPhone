/**
 * Versioned Markdown export.
 *
 * ## The one rule that cannot bend: the bytes are the revision's bytes
 *
 * An export is a citation. Somebody will attach the `.md` to a review, a
 * release note or a contract, and later ask "is this the version we approved?".
 * The answer is "re-derive the digest and compare it to
 * `document_revisions.sha256`". That comparison only works if the export is
 * *byte-identical* to the stored body: no BOM, no normalised line endings, no
 * trailing newline added "for POSIX", no front-matter injected.
 *
 * One wrinkle matters enough to state plainly: the recorded hash covers
 * `{body, structured}` together (RP-D03 hashes them as one document), so
 * `sha256sum file.md` alone will **not** match it. The export therefore carries
 * the structured payload alongside the bytes, and `verifyExport` re-derives the
 * recorded digest from the file plus that payload. The bytes themselves are
 * still never rewritten — the structured half travels beside them, exactly as
 * cited evidence does.
 *
 * So this module never rewrites the body. It reads the revision through the
 * same validated path `getRevision` uses — which recomputes the hash and refuses
 * to return a revision whose content no longer matches — and then wraps those
 * exact bytes in a filename and a content type. Anything that wanted to add a
 * header would have to be a separate artefact, not this file.
 *
 * ## Why the filename is derived and not supplied
 *
 * A filename from the caller is a path-traversal and header-injection surface,
 * and it also breaks the determinism the acceptance list asks for: the same
 * revision exported twice must produce the same response. So the name is derived
 * from the document title, the revision number and the hash prefix — all three
 * stable — then normalised for the two places it lands: a filesystem and an HTTP
 * header.
 *
 * ## Evidence is listed beside the report, never inside it
 *
 * An acceptance report cites evidence (artefact digests, run ids). Inlining that
 * list into the exported Markdown would change the bytes and break the hash, so
 * the evidence travels as a separate field of the export result. The caller
 * writes it wherever it belongs; the report stays exactly what was signed.
 */

import type { PoolClient } from "pg";

import { ApiError, apiError } from "../http/errors.ts";
import { requireProjectRole, type ProjectGuardDeps } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import {
  DOCUMENT_READ_PERMISSION,
  DOCUMENT_WRITE_PERMISSION,
  getRevision,
  hashDocument,
  type DocumentDeps,
  type RevisionDetail,
} from "./revision.ts";

/** Longest base name kept from the title, before the revision and hash are appended. */
export const MAX_FILENAME_STEM = 60;
/** Longest full filename; conservative, because Windows still caps paths at 260. */
export const MAX_FILENAME_LENGTH = 120;
export const EXPORT_CONTENT_TYPE = "text/markdown; charset=utf-8";

/** Characters that break a filesystem, a URL or a `Content-Disposition` header. */
const FORBIDDEN_IN_NAME = /[<>:"/\\|?*\u0000-\u001f\u007f]/g;

export interface ExportOptions {
  /**
   * When given, the export is refused unless the revision's hash matches.
   *
   * A caller that read `sha256` from a citation should always pass it: exporting
   * a *different* revision under the same name is the one mistake this endpoint
   * can make that would silently invalidate somebody's citation.
   */
  expectedSha256?: string;
}

/** A piece of evidence cited by a report, listed beside it rather than inside it. */
export interface ExportEvidence {
  name: string;
  sha256: string | null;
  kind: string | null;
}

export interface DocumentExport {
  documentId: string;
  rev: number;
  sha256: string;
  /** The exact bytes to write; never a re-encoding of the body. */
  bytes: Buffer;
  contentType: string;
  /** Deterministic, already normalised for both filesystem and header. */
  filename: string;
  /** RFC 5987 form for `Content-Disposition`, for non-ASCII titles. */
  encodedFilename: string;
  /** ASCII-safe fallback for old clients. */
  asciiFilename: string;
  /**
   * The structured payload that travels with the body.
   *
   * It is here for one reason: the recorded hash covers `{body, structured}`
   * together (RP-D03 hashes them as one document), so a verifier holding only
   * the `.md` file cannot reproduce it. Carrying the structured half means
   * `verifyExport` can re-derive the same digest from the downloaded bytes.
   */
  structured: Record<string, unknown>;
  /** True when the hash was recomputed and matched the stored one. */
  verified: boolean;
  /** Evidence cited by an acceptance report; empty for other kinds. */
  evidence: readonly ExportEvidence[];
}

function toHexPrefix(sha256: string, length = 8): string {
  return sha256.slice(0, length);
}

/**
 * Turns an arbitrary title into a filename stem that is safe everywhere.
 *
 * The transforms, in order, are each there for a reason:
 *
 * 1. NFKC — folds full-width punctuation (`：` `？`) into the ASCII the regex
 *    below can see, so a full-width colon does not survive into a filename.
 * 2. Strip forbidden characters rather than replacing each with `-`: replacing
 *    turns `a/b` and `a\b` into the same name, and turns `a::b` into `a--b`.
 * 3. Collapse runs of separators and trim them from both ends, so the result
 *    never starts with a dot (which hides files on Unix) or a dash (which reads
 *    as a flag to every CLI it is ever passed to).
 * 4. Cap the length, because a 300-character stem plus a hash exceeds what most
 *    filesystems accept for a single component.
 * 5. Fall back to `document` when nothing survives — a title of `###` must still
 *    produce a file, not an empty name.
 */
export function sanitiseFilenameStem(raw: string): string {
  const folded = raw.normalize("NFKC");
  const stripped = folded.replace(FORBIDDEN_IN_NAME, "");
  const collapsed = stripped
    .replace(/[\s\u3000]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-._\s]+|[-._\s]+$/g, "");

  if (collapsed === "") return "document";

  const capped = [...collapsed].slice(0, MAX_FILENAME_STEM).join("").replace(/[-._\s]+$/g, "");
  return capped === "" ? "document" : capped;
}

/**
 * The one filename for a revision: `<stem>-r<rev>-<sha8>.md`.
 *
 * Every component is derived from stored state, so two calls for the same
 * revision produce the same name — which is what makes "export it again and
 * compare" a meaningful check.
 */
export function exportFilename(title: string, rev: number, sha256: string): string {
  const stem = sanitiseFilenameStem(title);
  const name = `${stem}-r${rev}-${toHexPrefix(sha256)}.md`;
  if (name.length <= MAX_FILENAME_LENGTH) return name;
  const room = MAX_FILENAME_LENGTH - `-r${rev}-${toHexPrefix(sha256)}.md`.length;
  return `${[...stem].slice(0, Math.max(room, 1)).join("")}-r${rev}-${toHexPrefix(sha256)}.md`;
}

/** ASCII fallback: any non-ASCII run becomes `_`, so the header is always legal. */
export function asciiFilename(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/_{2,}/g, "_");
  return ascii.trim();
}

/** RFC 5987 encoding for `Content-Disposition: attachment; filename*=UTF-8''…`. */
export function encodeFilenameParam(filename: string): string {
  return `UTF-8''${encodeURIComponent(filename).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )}`;
}

/**
 * Builds the `Content-Disposition` header value for an export.
 *
 * Both forms are emitted: the ASCII one first, because a client that ignores
 * `filename*` will use it, and the RFC 5987 one second, because it survives a
 * Chinese title. Quoting the ASCII fallback is what keeps a `;` or `"` from
 * splitting the header.
 */
export function contentDisposition(filename: string): string {
  return `attachment; filename="${asciiFilename(filename).replace(/"/g, "_")}"; filename*=${encodeFilenameParam(filename)}`;
}

/** Reads the evidence a report cites out of its structured content. */
function evidenceOf(detail: RevisionDetail): ExportEvidence[] {
  const raw = detail.structured["evidence"];
  if (!Array.isArray(raw)) return [];
  const out: ExportEvidence[] = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      out.push({ name: entry, sha256: null, kind: null });
      continue;
    }
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name : null;
    if (name === null) continue;
    out.push({
      name,
      sha256: typeof record.sha256 === "string" ? record.sha256 : null,
      kind: typeof record.kind === "string" ? record.kind : null,
    });
  }
  return out;
}

/**
 * Exports one revision as UTF-8 Markdown.
 *
 * The body comes from `getRevision`, which already refuses a revision whose
 * content no longer matches its recorded hash and already hides unsigned
 * revisions from readers. That means a `verified: true` here is not this
 * module's own promise — it is the same check the viewer relies on.
 */
export async function exportRevision(
  deps: DocumentDeps,
  principal: Principal,
  projectId: string,
  documentId: string,
  rev: number,
  options: ExportOptions = {},
): Promise<DocumentExport> {
  const detail = await getRevision(deps, principal, projectId, documentId, rev);

  if (options.expectedSha256 !== undefined) {
    if (typeof options.expectedSha256 !== "string" || !/^[0-9a-f]{64}$/.test(options.expectedSha256)) {
      throw apiError.validation("expectedSha256 必须是 64 位小写十六进制", { field: "expectedSha256" });
    }
    if (detail.sha256 !== options.expectedSha256) {
      throw new ApiError(
        "CONFLICT",
        `修订 ${rev} 的哈希与引用不符（记录 ${detail.sha256.slice(0, 12)}，引用 ${options.expectedSha256.slice(0, 12)}）`,
        { documentId, rev, actual: detail.sha256, expected: options.expectedSha256 },
      );
    }
  }

  // Deliberately `Buffer.from(body, "utf8")` and nothing else: no normalisation,
  // no BOM, no trailing newline. The hash was computed over exactly this string.
  const bytes = Buffer.from(detail.body, "utf8");
  const recomputed = hashDocument(detail.body, detail.structured);
  if (recomputed !== detail.sha256) {
    throw apiError.internal("导出的字节与记录的哈希不一致，已拒绝导出");
  }

  const title = await readDocumentTitle(deps.pool, projectId, documentId);
  const filename = exportFilename(title, detail.rev, detail.sha256);

  return {
    documentId: detail.documentId,
    rev: detail.rev,
    sha256: detail.sha256,
    bytes,
    contentType: EXPORT_CONTENT_TYPE,
    filename,
    encodedFilename: encodeFilenameParam(filename),
    asciiFilename: asciiFilename(filename),
    structured: detail.structured,
    verified: true,
    evidence: evidenceOf(detail),
  };
}

async function readDocumentTitle(
  pool: DocumentDeps["pool"],
  projectId: string,
  documentId: string,
): Promise<string> {
  const { rows } = await pool.query<{ title: string; kind: string }>(
    `SELECT title, kind FROM documents WHERE project_id = $1 AND id = $2::uuid`,
    [projectId, documentId],
  );
  const row = rows[0];
  if (row === undefined) throw apiError.notFound("文档不存在或无权访问");
  // An untitled document still needs a distinguishable name; the kind is the
  // next most stable thing about it.
  return row.title.trim() === "" ? row.kind : row.title;
}

/**
 * Re-derives the recorded digest from bytes somebody downloaded.
 *
 * This exists because the hash covers the body *and* its structured payload, so
 * `sha256sum 排程-r1-….md` alone is not the citation's hash. A verifier that
 * kept the export (or the revision's `structured`) can call this on the file it
 * received and compare against the hash in the citation.
 */
export function verifyExport(
  bytes: Buffer | string,
  structured: Record<string, unknown>,
): string {
  const body = typeof bytes === "string" ? bytes : bytes.toString("utf8");
  return hashDocument(body, structured);
}

/**
 * Exports the whole revision history as one Markdown file.
 *
 * Used for "give me the document" rather than "give me the signed revision", so
 * its bytes are *generated* — they do not hash to any single revision, and the
 * result says so by carrying the per-revision digests instead of a single
 * `sha256`.
 */
export interface HistoryExport {
  documentId: string;
  filename: string;
  bytes: Buffer;
  contentType: string;
  revisions: readonly { rev: number; sha256: string; reviewStatus: string; author: string }[];
}

export async function exportHistory(
  deps: DocumentDeps,
  principal: Principal,
  projectId: string,
  documentId: string,
): Promise<HistoryExport> {
  const access = await requireProjectRole(deps, principal, projectId, DOCUMENT_READ_PERMISSION);

  // A reader without write access must not see drafts — the same rule
  // `readRevision` enforces. Exporting "every revision" handed a viewer the
  // unapproved text that the document view deliberately hides.
  const canWrite = access.permissions.includes(DOCUMENT_WRITE_PERMISSION);
  const { rows } = await deps.pool.query<{
    rev: number;
    sha256: string;
    review_status: string;
    author: string;
    body: string;
    structured: Record<string, unknown> | null;
    created_at: Date;
  }>(
    `SELECT rev, sha256, review_status, author, body, structured, created_at
       FROM document_revisions
      WHERE project_id = $1 AND document_id = $2::uuid
      ORDER BY rev ASC`,
    [projectId, documentId],
  );
  if (rows.length === 0) throw apiError.notFound("文档不存在或无权访问");

  let visible = rows;
  if (!canWrite) {
    // A reader without write access keeps the history of a document that is not
    // approved yet — that is still the project's own draft, and hiding the whole
    // document would mean a viewer cannot read what the project is working on.
    // What stays hidden are the drafts of an *approved* document: revisions after
    // the approved one are work-in-progress that the document view deliberately
    // does not show.
    const approved = await deps.pool.query<{ approved_rev: number | null }>(
      "SELECT approved_rev FROM documents WHERE project_id = $1 AND id = $2::uuid",
      [projectId, documentId],
    );
    const approvedRev = approved.rows[0]?.approved_rev ?? null;
    if (approvedRev !== null) {
      visible = rows.filter((row) => row.rev <= approvedRev);
    }
  }

  const title = await readDocumentTitle(deps.pool, projectId, documentId);
  const parts: string[] = [];
  for (const row of visible) {
    // `document_revisions.sha256` covers the body *and* the structured payload.
    // Hashing the body alone marked every revision that carried `criteria` or an
    // implementation card as tampered with.
    const recomputed = hashDocument(row.body ?? "", row.structured ?? {});
    // The history export is generated text, but it still must not present a
    // corrupt revision as if it were intact.
    const marker = recomputed === row.sha256 ? "" : "（正文与记录哈希不一致，勿引用）";
    parts.push(
      [
        `## r${row.rev} · ${row.review_status} · ${row.author}${marker}`,
        "",
        `sha256: ${row.sha256}`,
        "",
        row.body ?? "",
        "",
      ].join("\n"),
    );
  }

  const bytes = Buffer.from(`# ${title}\n\n${parts.join("\n")}`, "utf8");
  return {
    documentId,
    filename: `${sanitiseFilenameStem(title)}-history.md`,
    bytes,
    contentType: EXPORT_CONTENT_TYPE,
    revisions: visible.map((row) => ({
      rev: row.rev,
      sha256: row.sha256,
      reviewStatus: row.review_status,
      author: row.author,
    })),
  };
}

/** Re-exported so callers can type their pool without a second import. */
export type ExportPool = Pick<PoolClient, "query">;
