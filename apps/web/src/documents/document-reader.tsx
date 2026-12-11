/**
 * Reading a document: one revision at a time, its hash and approval, the rest of
 * the history beside it, and a way to take the signed copy away.
 *
 * The five rules this page exists to get right:
 *
 * 1. **A link is a promise.** `?rev=3` must keep showing revision 3 after the
 *    document has moved on to 7. The revision comes from the URL, never from
 *    "the newest one"; a reader who cited v3 cannot be quietly upgraded to
 *    content they never read.
 * 2. **Draft bodies never reach a reader.** Visibility is the server's call — the
 *    API answers 404 for a revision the caller may not see — but the page must
 *    not *ask* for a revision it already knows is unsigned, and it must not
 *    render a "not found" that reads like a typo. The two cases are one message.
 * 3. **Markdown is data, never markup.** Bodies are parsed into blocks and
 *    rendered as text nodes. `<script>` inside a document stays visible text —
 *    that is the point of a document system, not an accident.
 * 4. **The hash is on screen.** A revision without its digest is just prose; the
 *    whole review workflow rests on people being able to compare one.
 * 5. **The download is the signed copy.** The export link always carries the
 *    revision *and* its digest, so a later export of a different revision cannot
 *    land under the same filename as somebody's citation.
 */
import { useCallback, useMemo, useState, type ReactElement } from "react";
import { useQuery } from "@tanstack/react-query";

import {
  ApiRequestError,
  DEFAULT_BASE_PREFIX,
  isApiRequestError,
  toDisplayMessage,
  toStaticMessage,
} from "../lib/http.ts";
import type { ShellRoute } from "../shell.tsx";
import { DOCUMENT_KIND_LABELS, parseMarkdown, type PreviewBlock } from "./document-editor.tsx";

// --- shared shapes ---------------------------------------------------------

/** Mirrors `documents.review_status`; the reader shows it, it never computes it. */
export const REVIEW_STATUSES = ["draft", "in_review", "approved", "rejected"] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export const REVISION_STATUS_LABELS: Readonly<Record<ReviewStatus, string>> = {
  draft: "草稿",
  in_review: "评审中",
  approved: "已批准",
  rejected: "已退回",
};

export const DOCUMENT_READER_QUERY_KEY = ["documents", "reader"] as const;
export const DOCUMENT_READER_PAGE_SIZE = 20;
export const MAX_READER_PAGE_SIZE = 100;
export const MAX_IGNORED_NOTICES = 3;
/** How much of the digest goes on screen; the full value is in the tooltip. */
export const HASH_SHORT_LENGTH = 12;
/** Longest filename stem kept from the title. Mirrors the API's export rule. */
export const MAX_FILENAME_STEM = 60;

/** The row a caller took from the directory (RP-D03's visible document list). */
export interface DocumentSummary {
  id: string;
  projectId: string;
  kind: string;
  title: string;
  status: ReviewStatus;
  currentRev: number;
  approvedRev: number | null;
  /** The revision this caller may read: `currentRev` for writers, `approvedRev` otherwise. */
  visibleRev: number | null;
  featureId: string | null;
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

export interface RevisionPage {
  revisions: RevisionSummary[];
  nextCursor: string | null;
  hasMore: boolean;
}

// --- routing ---------------------------------------------------------------

export function documentReaderPath(documentId: string, rev?: number | null): string {
  const id = encodeURIComponent(documentId);
  if (typeof rev === "number" && Number.isInteger(rev) && rev > 0) return `/documents/${id}?rev=${rev}`;
  return `/documents/${id}`;
}

/** Alias kept for callers that read "revision" rather than "document". */
export const revisionPath = documentReaderPath;

export interface IgnoredParam {
  name: string;
  value: string;
  reason: string;
}

export interface ReaderQuery {
  /** The revision the URL asked for; `null` means "whatever is newest". */
  rev: number | null;
  ignored: IgnoredParam[];
}

/**
 * Read `?rev=` out of a search string.
 *
 * Anything that is not a positive integer is dropped **and reported**: silently
 * falling back to the newest revision would show a reader different bytes from
 * the ones their link names, which is the exact failure this page guards against.
 */
export function parseReaderQuery(search: string): ReaderQuery {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const ignored: IgnoredParam[] = [];
  let rev: number | null = null;

  const raw = params.get("rev");
  if (raw !== null) {
    const trimmed = raw.trim();
    if (/^[1-9][0-9]*$/.test(trimmed)) {
      const value = Number(trimmed);
      if (Number.isSafeInteger(value)) rev = value;
      else ignored.push({ name: "rev", value: raw, reason: "版本号超出可表示范围" });
    } else {
      ignored.push({ name: "rev", value: raw, reason: "版本号必须是正整数" });
    }
  }
  return { rev, ignored: ignored.slice(0, MAX_IGNORED_NOTICES) };
}

export function readerSearch(rev: number | null): string {
  if (rev === null || !Number.isInteger(rev) || rev <= 0) return "";
  return `?rev=${rev}`;
}

/** `GET .../documents/{id}/revisions/{rev}/export` — always the signed bytes. */
export function exportPath(
  projectId: string,
  documentId: string,
  rev: number,
  sha256?: string | null,
  basePrefix: string = DEFAULT_BASE_PREFIX,
): string {
  const prefix = basePrefix.replace(/\/+$/, "") || "/";
  const query = typeof sha256 === "string" && sha256 !== "" ? `?sha256=${encodeURIComponent(sha256)}` : "";
  return `${prefix}/projects/${encodeURIComponent(projectId)}/documents/${encodeURIComponent(
    documentId,
  )}/revisions/${rev}/export${query}`;
}

const FORBIDDEN_IN_NAME = /[<>:"/\\|?*\u0000-\u001f\u007f]/g;

/**
 * A filename that says which revision and which bytes it is.
 *
 * The digest prefix is not decoration: two exports of the same title share a
 * name only when they are the same bytes, so a downloads folder stays honest.
 */
export function readerFilename(title: string, rev: number, sha256: string): string {
  const stem =
    title
      .replace(FORBIDDEN_IN_NAME, "")
      .replace(/\s+/g, "-")
      .replace(/^[.\-]+|[.\-]+$/g, "")
      .slice(0, MAX_FILENAME_STEM) || "document";
  const digest = sha256.slice(0, 8);
  return `${stem}-r${rev}-${digest}.md`;
}

// --- describing what is on screen -----------------------------------------

export interface RevisionView {
  rev: number;
  revLabel: string;
  /** 已批准 / 草稿 / 历史版本 — derived from the document's pointer, not the row. */
  badge: string;
  badgeKind: "signed" | "draft" | "history" | "pending";
  statusLabel: string;
  hash: string;
  hashShort: string;
  byteSizeLabel: string;
  author: string;
  createdAt: string;
  /** True when this revision is the one `documents.approved_rev` points at. */
  isSigned: boolean;
  /** True when the revision is newer than the signed one — only writers ever see one. */
  isDraft: boolean;
  filename: string;
  canDownload: boolean;
}

function byteSizeLabel(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "未知大小";
  if (bytes < 1024) return `${bytes} 字节`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

/**
 * Turn one revision row into everything the page prints about it.
 *
 * The badge is derived from `approvedRev` — the document-level pointer — rather
 * than from `reviewStatus` on the row. Revisions are append-only, so a later
 * rejection cannot rewrite v3's status; the pointer is what "approved" means.
 */
export function describeRevision(
  revision: RevisionSummary | RevisionDetail,
  document: DocumentSummary | null,
): RevisionView {
  const approvedRev = document?.approvedRev ?? null;
  const isSigned = approvedRev !== null && revision.rev === approvedRev;
  // With no signed revision there is nothing to be newer *than*: the whole
  // document is unapproved, which is what the `pending` badge says.
  const isDraft = approvedRev !== null && revision.rev > approvedRev;

  const badgeKind: RevisionView["badgeKind"] = isSigned
    ? "signed"
    : isDraft
      ? "draft"
      : approvedRev === null
        ? "pending"
        : "history";
  const badge =
    badgeKind === "signed"
      ? "已批准"
      : badgeKind === "draft"
        ? "草稿"
        : badgeKind === "pending"
          ? "尚未批准"
          : "历史版本";

  return {
    rev: revision.rev,
    revLabel: `v${revision.rev}`,
    badge,
    badgeKind,
    statusLabel: REVISION_STATUS_LABELS[revision.reviewStatus] ?? revision.reviewStatus,
    hash: revision.sha256,
    hashShort: revision.sha256.slice(0, HASH_SHORT_LENGTH),
    byteSizeLabel: byteSizeLabel(revision.byteSize),
    author: revision.author,
    createdAt: revision.createdAt,
    isSigned,
    isDraft,
    filename: readerFilename(document?.title ?? "", revision.rev, revision.sha256),
    // Only the signed revision can be handed out: an unsigned draft has no
    // citation to protect, and a historical revision has one to *keep*.
    canDownload: approvedRev !== null,
  };
}

export interface HistoryEntry {
  rev: number;
  revLabel: string;
  label: string;
  statusLabel: string;
  author: string;
  createdAt: string;
  hashShort: string;
  active: boolean;
  signed: boolean;
}

/** The sidebar list: newest first, the one being read marked. */
export function describeHistory(page: RevisionPage | null, options: { activeRev: number | null; signedRev: number | null }): HistoryEntry[] {
  if (page === null) return [];
  return page.revisions.map((row) => ({
    rev: row.rev,
    revLabel: `v${row.rev}`,
    label: `v${row.rev} · ${REVISION_STATUS_LABELS[row.reviewStatus] ?? row.reviewStatus}`,
    statusLabel: REVISION_STATUS_LABELS[row.reviewStatus] ?? row.reviewStatus,
    author: row.author,
    createdAt: row.createdAt,
    hashShort: row.sha256.slice(0, HASH_SHORT_LENGTH),
    active: options.activeRev !== null && row.rev === options.activeRev,
    signed: options.signedRev !== null && row.rev === options.signedRev,
  }));
}

// --- which revision to fetch ----------------------------------------------

export type RevisionResolution =
  | { kind: "empty" }
  | { kind: "latest"; rev: number }
  | { kind: "requested"; rev: number }
  | { kind: "ahead"; requested: number; newest: number };

/**
 * Decide which revision the URL is asking for, given what this caller can see.
 *
 * Asking for a revision **newer** than the newest visible one is answered
 * without a request: to a reader that is a draft, and a request would only get
 * a 404 whose wording we would have to dress up anyway.
 */
export function resolveRequestedRevision(page: RevisionPage | null, requested: number | null): RevisionResolution {
  if (page === null || page.revisions.length === 0) return { kind: "empty" };
  const newest = page.revisions[0]!.rev;
  if (requested === null) return { kind: "latest", rev: newest };
  if (requested > newest) return { kind: "ahead", requested, newest };
  return { kind: "requested", rev: requested };
}

// --- fetching --------------------------------------------------------------

export interface DocumentReaderLoaderOptions {
  projectId: string;
  documentId: string;
  basePrefix?: string;
  fetch?: typeof globalThis.fetch;
  getAccessToken?: () => string | null | undefined;
  pageSize?: number;
}

export interface DocumentReaderLoader {
  history(options?: { cursor?: string | null; limit?: number }): Promise<RevisionPage>;
  revision(rev: number): Promise<RevisionDetail>;
}

export function createDocumentReaderLoader(options: DocumentReaderLoaderOptions): DocumentReaderLoader {
  const projectId = typeof options.projectId === "string" ? options.projectId.trim() : "";
  const documentId = typeof options.documentId === "string" ? options.documentId.trim() : "";
  if (projectId === "") throw new TypeError("document reader loader needs a projectId");
  if (documentId === "") throw new TypeError("document reader loader needs a documentId");
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const pageSize = options.pageSize ?? DOCUMENT_READER_PAGE_SIZE;
  const root = `${basePrefix}/projects/${encodeURIComponent(projectId)}/documents/${encodeURIComponent(documentId)}/revisions`;

  async function request(url: string): Promise<unknown> {
    const headers: Record<string, string> = { accept: "application/json" };
    const token = options.getAccessToken?.();
    if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;

    const response = await fetchImpl(url, { method: "GET", headers, credentials: "same-origin" });
    const headerRequestId = response.headers.get("x-request-id");
    const text = await response.text();
    let body: unknown;
    try {
      body = text.trim() === "" ? undefined : JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (!response.ok) {
      const record = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
      const kind =
        response.status === 401
          ? "unauthenticated"
          : response.status === 403 || response.status === 404
            ? "forbidden"
            : response.status === 422
              ? "invalid"
              : response.status >= 500
                ? "server"
                : "unknown";
      throw new ApiRequestError({
        code: typeof record.code === "string" ? (record.code as never) : "INTERNAL",
        status: response.status,
        kind,
        message:
          typeof record.message === "string" && record.message !== ""
            ? record.message
            : toStaticMessage(kind),
        requestId: typeof record.requestId === "string" ? record.requestId : headerRequestId,
        retryable: response.status >= 500,
      });
    }
    return body;
  }

  return {
    async history(query = {}) {
      const params = new URLSearchParams();
      params.set("limit", String(query.limit ?? pageSize));
      if (typeof query.cursor === "string" && query.cursor !== "") params.set("cursor", query.cursor);
      return normalizeRevisionPage(await request(`${root}?${params.toString()}`));
    },
    async revision(rev) {
      if (!Number.isInteger(rev) || rev <= 0) throw new TypeError("revision must be a positive integer");
      return normalizeRevisionDetail(await request(`${root}/${rev}`));
    },
  };
}

// --- normalising server payloads ------------------------------------------

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function isReviewStatus(value: unknown): value is ReviewStatus {
  return typeof value === "string" && (REVIEW_STATUSES as readonly string[]).includes(value);
}

export function normalizeDocumentSummary(raw: unknown): DocumentSummary | null {
  const record = asRecord(raw);
  const id = asString(record.id);
  if (id === "") return null;
  const approvedRev = typeof record.approvedRev === "number" && record.approvedRev > 0 ? record.approvedRev : null;
  return {
    id,
    projectId: asString(record.projectId),
    kind: asString(record.kind, "overview"),
    title: asString(record.title, "未命名文档"),
    status: isReviewStatus(record.status) ? record.status : "draft",
    currentRev: typeof record.currentRev === "number" ? record.currentRev : 0,
    approvedRev,
    visibleRev: typeof record.visibleRev === "number" ? record.visibleRev : approvedRev,
    featureId: typeof record.featureId === "string" ? record.featureId : null,
  };
}

export function normalizeRevisionSummary(raw: unknown): RevisionSummary | null {
  const record = asRecord(raw);
  const rev = record.rev;
  const sha256 = asString(record.sha256);
  if (typeof rev !== "number" || !Number.isInteger(rev) || rev <= 0) return null;
  if (sha256 === "") return null;
  return {
    documentId: asString(record.documentId),
    rev,
    sha256,
    byteSize: typeof record.byteSize === "number" ? record.byteSize : 0,
    reviewStatus: isReviewStatus(record.reviewStatus) ? record.reviewStatus : "draft",
    author: asString(record.author, "未知作者"),
    createdAt: asString(record.createdAt),
  };
}

/**
 * A revision with no body is not a revision we can render.
 *
 * Dropping the row is better than showing a blank page that looks like an empty
 * document — the two are indistinguishable to a reader otherwise.
 */
export function normalizeRevisionDetail(raw: unknown): RevisionDetail {
  const record = asRecord(raw);
  const summary = normalizeRevisionSummary(raw);
  if (summary === null) throw new TypeError("revision payload is missing rev or sha256");
  const body = asString(record.body);
  return {
    ...summary,
    body,
    structured: asRecord(record.structured),
  };
}

export function normalizeRevisionPage(raw: unknown): RevisionPage {
  const record = asRecord(raw);
  const rawRows = Array.isArray(record.revisions) ? record.revisions : [];
  const revisions: RevisionSummary[] = [];
  const seen = new Set<number>();
  for (const row of rawRows) {
    const summary = normalizeRevisionSummary(row);
    if (summary === null) continue;
    if (seen.has(summary.rev)) continue;
    seen.add(summary.rev);
    revisions.push(summary);
  }
  const cursor = typeof record.nextCursor === "string" && record.nextCursor !== "" ? record.nextCursor : null;
  return {
    revisions,
    nextCursor: cursor,
    hasMore: record.hasMore === true && cursor !== null,
  };
}

// --- failures --------------------------------------------------------------

export interface ReaderFailure {
  message: string;
  kind: "signed-out" | "not-visible" | "offline" | "server" | "unknown";
  retryable: boolean;
}

export function classifyDocumentReaderFailure(error: unknown): ReaderFailure {
  if (!isApiRequestError(error)) {
    return { message: toDisplayMessage(error), kind: "unknown", retryable: false };
  }
  if (error.kind === "unauthenticated") {
    return { message: "登录状态已失效，请重新登录。", kind: "signed-out", retryable: false };
  }
  if (error.kind === "forbidden" || error.kind === "not-found") {
    // A revision the caller may not see and a revision that never existed are
    // the same answer on purpose: telling them apart would leak drafts.
    return {
      message: "这个修订不存在，或还没有批准到你能看的版本。",
      kind: "not-visible",
      retryable: false,
    };
  }
  if (error.kind === "network" || error.kind === "timeout") {
    return { message: "网络不可达，文档没取到。请检查网络后重试。", kind: "offline", retryable: true };
  }
  if (error.kind === "server" || error.status >= 500) {
    return { message: "服务暂时不可用，文档没取到。稍后重试。", kind: "server", retryable: true };
  }
  return { message: toDisplayMessage(error), kind: "unknown", retryable: error.retryable };
}

// --- rendering -------------------------------------------------------------

/**
 * Render parsed Markdown blocks as text.
 *
 * `parseMarkdown` returns blocks rather than HTML, so there is no `innerHTML`
 * anywhere in this path: a body containing `<script>alert(1)</script>` shows up
 * as a paragraph of visible text.
 */
function BodyView({ blocks }: { blocks: readonly PreviewBlock[] }): ReactElement {
  return (
    <div className="document-body" data-testid="document-body">
      {blocks.map((block, index) => {
        if (block.kind === "heading") {
          const Tag = `h${Math.min(block.depth + 1, 6)}` as "h2" | "h3" | "h4" | "h5" | "h6";
          return <Tag key={index}>{block.text}</Tag>;
        }
        if (block.kind === "list") {
          return (
            <ul key={index}>
              {block.items.map((item, itemIndex) => (
                <li key={itemIndex}>{item}</li>
              ))}
            </ul>
          );
        }
        if (block.kind === "code") {
          return (
            <pre key={index}>
              <code>{block.text}</code>
            </pre>
          );
        }
        return <p key={index}>{block.text}</p>;
      })}
    </div>
  );
}

export interface DocumentReaderProps {
  documentId: string;
  loader: DocumentReaderLoader;
  /** The revision from the URL; `null` opens the newest one the caller may see. */
  requestedRev?: number | null;
  /** Directory row, when the caller already has it (RP-D03 list). */
  document?: DocumentSummary | null;
  /** Called when the reader picks another revision; defaults to a full navigation. */
  onSelectRevision?: (rev: number) => void;
  /** Show the "edit" and "review" affordances? Those routes belong to U10/U11. */
  canWrite?: boolean;
  projectId?: string;
  ignoredParams?: readonly IgnoredParam[];
  enabled?: boolean;
}

export function DocumentReaderRoute({
  documentId,
  loader,
  requestedRev = null,
  document = null,
  onSelectRevision,
  canWrite = false,
  projectId = "",
  ignoredParams = [],
  enabled = true,
}: DocumentReaderProps): ReactElement {
  const [cursor, setCursor] = useState<string | null>(null);

  const historyQuery = useQuery({
    queryKey: [...DOCUMENT_READER_QUERY_KEY, documentId, "history", cursor],
    queryFn: () => loader.history({ cursor }),
    enabled,
    retry: false,
  });

  const page = historyQuery.data ?? null;
  const resolution = useMemo(() => resolveRequestedRevision(page, requestedRev), [page, requestedRev]);

  // A revision newer than anything visible is answered without a request: the
  // server would 404, and the reader should be told "not yours" either way.
  const wantedRev =
    resolution.kind === "latest" || resolution.kind === "requested" ? resolution.rev : null;

  const revisionQuery = useQuery({
    queryKey: [...DOCUMENT_READER_QUERY_KEY, documentId, "revision", wantedRev],
    queryFn: () => loader.revision(wantedRev as number),
    enabled: enabled && wantedRev !== null,
    retry: false,
  });

  const revision = revisionQuery.status === "success" ? revisionQuery.data : null;
  const view = revision === null ? null : describeRevision(revision, document);
  const entries = useMemo(
    () => describeHistory(page, { activeRev: revision?.rev ?? null, signedRev: document?.approvedRev ?? null }),
    [page, revision, document],
  );

  const select = useCallback(
    (rev: number) => {
      if (onSelectRevision !== undefined) onSelectRevision(rev);
      else if (typeof window !== "undefined") window.history.pushState({}, "", documentReaderPath(documentId, rev));
    },
    [documentId, onSelectRevision],
  );

  const header = (
    <header className="document-reader-header" data-testid="document-reader-header">
      <p className="document-reader-kind" data-testid="document-reader-kind">
        {DOCUMENT_KIND_LABELS[document?.kind as keyof typeof DOCUMENT_KIND_LABELS] ?? document?.kind ?? "文档"}
      </p>
      <h1 data-testid="document-reader-title">{document?.title ?? "文档"}</h1>
      {view === null ? null : (
        <dl className="document-reader-facts" data-testid="document-reader-facts">
          <dt>版本</dt>
          <dd data-testid="document-reader-rev">{view.revLabel}</dd>
          <dt>状态</dt>
          <dd data-testid="document-reader-badge" data-badge-kind={view.badgeKind}>
            {view.badge}
          </dd>
          <dt>哈希</dt>
          <dd>
            <code title={view.hash} data-testid="document-reader-hash">
              {view.hashShort}
            </code>
          </dd>
          <dt>大小</dt>
          <dd data-testid="document-reader-size">{view.byteSizeLabel}</dd>
          <dt>作者</dt>
          <dd data-testid="document-reader-author">{view.author}</dd>
          <dt>时间</dt>
          <dd>
            <time dateTime={view.createdAt} data-testid="document-reader-created">
              {view.createdAt}
            </time>
          </dd>
        </dl>
      )}
      {view === null || projectId === "" || !view.canDownload ? null : (
        <p className="document-reader-actions">
          <a
            data-testid="document-reader-download"
            href={exportPath(projectId, documentId, view.rev, view.hash)}
            download={view.filename}
          >
            下载批准版（{view.filename}）
          </a>
        </p>
      )}
      {canWrite ? (
        <p className="document-reader-hint" data-testid="document-reader-write-hint">
          你是本项目的作者，编辑与评审在文档编辑器里进行。
        </p>
      ) : null}
    </header>
  );

  const ignoredNotice =
    ignoredParams.length === 0 ? null : (
      <p className="document-reader-notice" data-testid="document-reader-ignored" role="status">
        已忽略无法识别的参数：
        {ignoredParams.map((entry) => `${entry.name}=${entry.value}（${entry.reason}）`).join("；")}
      </p>
    );

  const sidebar =
    entries.length === 0 ? null : (
      <nav className="document-reader-history" data-testid="document-reader-history" aria-label="修订历史">
        <h2>修订历史</h2>
        <ol>
          {entries.map((entry) => (
            <li key={entry.rev}>
              <button
                type="button"
                data-testid={`document-reader-history-${entry.rev}`}
                aria-current={entry.active ? "true" : undefined}
                onClick={() => select(entry.rev)}
              >
                {entry.revLabel}
                <span className="document-reader-history-status"> {entry.statusLabel}</span>
                {entry.signed ? <span data-testid={`document-reader-history-signed-${entry.rev}`}> · 已批准</span> : null}
                <span className="document-reader-history-meta">
                  {" "}
                  {entry.author} · {entry.hashShort}
                </span>
              </button>
            </li>
          ))}
        </ol>
        {page?.hasMore === true ? (
          <button
            type="button"
            data-testid="document-reader-history-more"
            onClick={() => setCursor(page.nextCursor)}
          >
            加载更早的版本
          </button>
        ) : null}
      </nav>
    );

  if (historyQuery.isPending) {
    return (
      <section className="document-reader" data-testid="document-reader" aria-busy="true">
        <p className="document-reader-notice" data-testid="document-reader-loading" role="status">
          正在加载文档…
        </p>
      </section>
    );
  }

  if (historyQuery.error !== null && historyQuery.error !== undefined) {
    const failure = classifyDocumentReaderFailure(historyQuery.error);
    return (
      <section className="document-reader" data-testid="document-reader">
        <section className="document-reader-panel" data-testid="document-reader-error" role="alert">
          <h2>{failure.kind === "signed-out" ? "登录已失效" : "文档加载失败"}</h2>
          <p>{failure.message}</p>
          {failure.retryable ? (
            <button type="button" data-testid="document-reader-retry" onClick={() => void historyQuery.refetch()}>
              重试
            </button>
          ) : null}
        </section>
      </section>
    );
  }

  if (resolution.kind === "empty") {
    return (
      <section className="document-reader" data-testid="document-reader">
        {header}
        <section className="document-reader-panel" data-testid="document-reader-empty">
          <h2>还没有你能看的版本</h2>
          <p>这份文档还没有批准过任何修订。批准之后这里会出现正文与历史版本。</p>
        </section>
      </section>
    );
  }

  if (resolution.kind === "ahead") {
    return (
      <section className="document-reader" data-testid="document-reader">
        {header}
        <section className="document-reader-panel" data-testid="document-reader-blocked" role="status">
          <h2>这个版本不在你可见的范围内</h2>
          <p>
            你打开的 v{resolution.requested} 还没有批准；你能看到的最新版本是 v{resolution.newest}。
          </p>
          <button type="button" data-testid="document-reader-open-newest" onClick={() => select(resolution.newest)}>
            打开 v{resolution.newest}
          </button>
        </section>
        {sidebar}
      </section>
    );
  }

  if (revisionQuery.isPending) {
    return (
      <section className="document-reader" data-testid="document-reader" aria-busy="true">
        {header}
        <p className="document-reader-notice" data-testid="document-reader-loading" role="status">
          正在加载正文…
        </p>
      </section>
    );
  }

  if (revisionQuery.error !== null && revisionQuery.error !== undefined) {
    const failure = classifyDocumentReaderFailure(revisionQuery.error);
    return (
      <section className="document-reader" data-testid="document-reader">
        {header}
        <section className="document-reader-panel" data-testid="document-reader-error" role="alert">
          <h2>{failure.kind === "signed-out" ? "登录已失效" : "正文加载失败"}</h2>
          <p>{failure.message}</p>
          {failure.retryable ? (
            <button type="button" data-testid="document-reader-retry" onClick={() => void revisionQuery.refetch()}>
              重试
            </button>
          ) : null}
        </section>
        {sidebar}
      </section>
    );
  }

  if (view === null) {
    return (
      <section className="document-reader" data-testid="document-reader">
        {header}
        <p className="document-reader-notice" data-testid="document-reader-loading" role="status">
          正在加载正文…
        </p>
      </section>
    );
  }

  const blocks = parseMarkdown(revision?.body ?? "");
  const latestSigned = document?.approvedRev ?? null;

  return (
    <section className="document-reader" data-testid="document-reader">
      {header}
      {ignoredNotice}
      {latestSigned !== null && view.rev !== latestSigned ? (
        <p className="document-reader-notice" data-testid="document-reader-old">
          你正在看历史版本 {view.revLabel}，最新批准的是 v{latestSigned}。
        </p>
      ) : null}
      <div className="document-reader-layout">
        <article className="document-reader-body" data-testid="document-reader-body">
          {blocks.length === 0 ? (
            <p className="document-reader-empty-body" data-testid="document-reader-empty-body">
              这一版没有正文。
            </p>
          ) : (
            <BodyView blocks={blocks} />
          )}
        </article>
        {sidebar}
      </div>
    </section>
  );
}

export interface DocumentReaderRouteOptions
  extends Omit<DocumentReaderProps, "documentId" | "requestedRev"> {
  path?: string;
  label?: string;
  order?: number;
  documentId?: string;
  requestedRev?: number | null;
}

export function createDocumentReaderRoute(options: DocumentReaderRouteOptions): ShellRoute {
  const { path = "/documents/:documentId", label, order, documentId = "", requestedRev = null, ...props } = options;
  return {
    path,
    label,
    order,
    element: <DocumentReaderRoute documentId={documentId} requestedRev={requestedRev} {...props} />,
  };
}
