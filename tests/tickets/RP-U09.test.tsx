// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { createElement } from "react";

import {
  DOCUMENT_READER_PAGE_SIZE,
  DOCUMENT_READER_QUERY_KEY,
  HASH_SHORT_LENGTH,
  MAX_FILENAME_STEM,
  REVISION_STATUS_LABELS,
  classifyDocumentReaderFailure,
  createDocumentReaderLoader,
  createDocumentReaderRoute,
  describeHistory,
  describeRevision,
  documentReaderPath,
  exportPath,
  normalizeDocumentSummary,
  normalizeRevisionDetail,
  normalizeRevisionPage,
  normalizeRevisionSummary,
  parseReaderQuery,
  readerFilename,
  readerSearch,
  resolveRequestedRevision,
  revisionPath,
  DocumentReaderRoute,
  type DocumentReaderLoader,
  type DocumentSummary,
  type RevisionDetail,
  type RevisionPage,
} from "@rotaryphone/web/documents/document-reader";
import { ApiRequestError } from "@rotaryphone/web/http";

afterEach(() => {
  cleanup();
});

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);

function summary(overrides: Partial<DocumentSummary> = {}): DocumentSummary {
  return {
    id: "doc-1",
    projectId: "proj-1",
    kind: "requirement",
    title: "需求说明",
    status: "approved",
    currentRev: 3,
    approvedRev: 3,
    visibleRev: 3,
    featureId: "feat-1",
    ...overrides,
  };
}

function revision(rev: number, overrides: Partial<RevisionDetail> = {}): RevisionDetail {
  return {
    documentId: "doc-1",
    rev,
    sha256: SHA_A,
    byteSize: 2048,
    reviewStatus: "approved",
    author: "alice@example.test",
    createdAt: "2026-11-30T01:00:00.000Z",
    body: "正文",
    structured: {},
    ...overrides,
  };
}

function page(revisions: RevisionDetail[], overrides: Partial<RevisionPage> = {}): RevisionPage {
  return {
    revisions: revisions.map(({ body: _body, structured: _structured, ...rest }) => rest),
    nextCursor: null,
    hasMore: false,
    ...overrides,
  };
}

function fakeLoader(options: { history?: RevisionPage; revisions?: Record<number, RevisionDetail> }): DocumentReaderLoader & {
  historyCalls: Array<{ cursor?: string | null; limit?: number } | undefined>;
  revisionCalls: number[];
} {
  const historyCalls: Array<{ cursor?: string | null; limit?: number } | undefined> = [];
  const revisionCalls: number[] = [];
  return {
    historyCalls,
    revisionCalls,
    async history(query) {
      historyCalls.push(query);
      return options.history ?? page([]);
    },
    async revision(rev) {
      revisionCalls.push(rev);
      const found = options.revisions?.[rev];
      if (found === undefined) {
        throw new ApiRequestError({ code: "NOT_FOUND", status: 404, kind: "forbidden", message: "修订不存在", retryable: false });
      }
      return found;
    },
  };
}

function renderRoute(node: ReturnType<typeof createElement>, options: { queryClient?: QueryClient } = {}) {
  const client =
    options.queryClient ??
    new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0, staleTime: 0 } } });
  return {
    client,
    ...render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(MemoryRouter, { initialEntries: ["/documents/doc-1"] }, node),
      ),
    ),
  };
}

// --- 1. the link is the promise --------------------------------------------

describe("the URL says which revision, and nothing else does", () => {
  it("reads a positive revision out of the query string", () => {
    expect(parseReaderQuery("?rev=3")).toEqual({ rev: 3, ignored: [] });
    expect(parseReaderQuery("rev=7")).toEqual({ rev: 7, ignored: [] });
    expect(parseReaderQuery("?foo=bar&rev=12")).toEqual({ rev: 12, ignored: [] });
  });

  it("treats a missing revision as 'whatever is newest' rather than v0", () => {
    expect(parseReaderQuery("")).toEqual({ rev: null, ignored: [] });
    expect(parseReaderQuery("?foo=bar")).toEqual({ rev: null, ignored: [] });
  });

  it("reports a revision it cannot use instead of silently reading another one", () => {
    for (const bad of ["0", "-1", "1.5", "abc", ""]) {
      const parsed = parseReaderQuery(`?rev=${bad}`);
      expect(parsed.rev).toBeNull();
      expect(parsed.ignored).toHaveLength(1);
      expect(parsed.ignored[0]!.name).toBe("rev");
      expect(parsed.ignored[0]!.reason).toContain("正整数");
    }
  });

  it("drops a revision too large to represent on the wire", () => {
    const parsed = parseReaderQuery("?rev=99999999999999999999");
    expect(parsed.rev).toBeNull();
    expect(parsed.ignored[0]!.reason).toContain("超出");
  });

  it("caps how many ignored parameters it reports", () => {
    expect(parseReaderQuery("?rev=abc").ignored).toHaveLength(1);
  });

  it("round-trips a revision through the search string", () => {
    expect(readerSearch(3)).toBe("?rev=3");
    expect(parseReaderQuery(readerSearch(3)).rev).toBe(3);
  });

  it("omits the query entirely when there is no revision", () => {
    expect(readerSearch(null)).toBe("");
    expect(readerSearch(0)).toBe("");
  });

  it("builds a stable document path with and without a revision", () => {
    expect(documentReaderPath("doc-1", 3)).toBe("/documents/doc-1?rev=3");
    expect(documentReaderPath("doc-1")).toBe("/documents/doc-1");
    expect(documentReaderPath("doc-1", null)).toBe("/documents/doc-1");
  });

  it("escapes an id that would otherwise change the path", () => {
    expect(documentReaderPath("a/b")).toBe("/documents/a%2Fb");
  });

  it("keeps the revision alias pointing at the same path builder", () => {
    expect(revisionPath("doc-1", 2)).toBe(documentReaderPath("doc-1", 2));
  });
});

// --- 2. which revision gets fetched ---------------------------------------

describe("which revision the reader asks for", () => {
  const history = page([revision(7), revision(5), revision(3)]);

  it("opens the newest visible revision when the URL names none", () => {
    expect(resolveRequestedRevision(history, null)).toEqual({ kind: "latest", rev: 7 });
  });

  it("opens exactly the revision the URL names, even long after it was written", () => {
    expect(resolveRequestedRevision(history, 3)).toEqual({ kind: "requested", rev: 3 });
  });

  it("refuses to fetch a revision newer than anything visible", () => {
    expect(resolveRequestedRevision(history, 9)).toEqual({ kind: "ahead", requested: 9, newest: 7 });
  });

  it("has nothing to show when no revision is visible at all", () => {
    expect(resolveRequestedRevision(page([]), 3)).toEqual({ kind: "empty" });
    expect(resolveRequestedRevision(null, null)).toEqual({ kind: "empty" });
  });
});

// --- 3. what the page says about a revision -------------------------------

describe("describing a revision", () => {
  it("marks the revision the document points at as signed", () => {
    const view = describeRevision(revision(3), summary({ approvedRev: 3 }));
    expect(view.isSigned).toBe(true);
    expect(view.isDraft).toBe(false);
    expect(view.badge).toBe("已批准");
    expect(view.badgeKind).toBe("signed");
  });

  it("calls an older revision history, not a draft", () => {
    const view = describeRevision(revision(2), summary({ approvedRev: 3 }));
    expect(view.isSigned).toBe(false);
    expect(view.isDraft).toBe(false);
    expect(view.badge).toBe("历史版本");
  });

  it("calls a newer revision a draft for someone who can see it", () => {
    const view = describeRevision(revision(4, { reviewStatus: "draft" }), summary({ approvedRev: 3, currentRev: 4 }));
    expect(view.isDraft).toBe(true);
    expect(view.badge).toBe("草稿");
  });

  it("says nothing is approved yet when the pointer is empty", () => {
    const view = describeRevision(revision(1, { reviewStatus: "draft" }), summary({ approvedRev: null, status: "draft" }));
    expect(view.isSigned).toBe(false);
    expect(view.badge).toBe("尚未批准");
    expect(view.canDownload).toBe(false);
  });

  it("derives the badge from the pointer, not from the row's own status", () => {
    // v3 is signed; a later rejection elsewhere must not rewrite it to "returned".
    const view = describeRevision(revision(3, { reviewStatus: "rejected" }), summary({ approvedRev: 3 }));
    expect(view.badge).toBe("已批准");
    expect(view.statusLabel).toBe(REVISION_STATUS_LABELS.rejected);
  });

  it("prints a shortened digest beside the full one", () => {
    const view = describeRevision(revision(3, { sha256: SHA_B }), summary());
    expect(view.hash).toBe(SHA_B);
    expect(view.hashShort).toHaveLength(HASH_SHORT_LENGTH);
    expect(SHA_B.startsWith(view.hashShort)).toBe(true);
  });

  it("formats byte sizes in the unit a person would use", () => {
    expect(describeRevision(revision(1, { byteSize: 512 }), summary()).byteSizeLabel).toBe("512 字节");
    expect(describeRevision(revision(1, { byteSize: 2048 }), summary()).byteSizeLabel).toBe("2.0 KB");
    expect(describeRevision(revision(1, { byteSize: 3 * 1024 * 1024 }), summary()).byteSizeLabel).toBe("3.0 MB");
  });

  it("names the download after the revision and the bytes", () => {
    const view = describeRevision(revision(3, { sha256: SHA_C }), summary());
    expect(view.filename).toContain("r3");
    expect(view.filename).toContain(SHA_C.slice(0, 8));
    expect(view.filename.endsWith(".md")).toBe(true);
  });

  it("allows a download only once something has been signed", () => {
    expect(describeRevision(revision(3), summary({ approvedRev: 3 })).canDownload).toBe(true);
    expect(describeRevision(revision(3), summary({ approvedRev: null })).canDownload).toBe(false);
  });
});

describe("the history sidebar", () => {
  it("lists revisions newest first and marks the one being read", () => {
    const entries = describeHistory(page([revision(7), revision(5), revision(3)]), { activeRev: 5, signedRev: 7 });
    expect(entries.map((entry) => entry.rev)).toEqual([7, 5, 3]);
    expect(entries.filter((entry) => entry.active).map((entry) => entry.rev)).toEqual([5]);
    expect(entries.filter((entry) => entry.signed).map((entry) => entry.rev)).toEqual([7]);
  });

  it("has nothing to list before the history arrives", () => {
    expect(describeHistory(null, { activeRev: null, signedRev: null })).toEqual([]);
  });

  it("labels each entry with its revision and status", () => {
    const entries = describeHistory(page([revision(3, { reviewStatus: "in_review" })]), {
      activeRev: null,
      signedRev: null,
    });
    expect(entries[0]!.revLabel).toBe("v3");
    expect(entries[0]!.label).toBe("v3 · 评审中");
  });
});

// --- 4. filenames and the export URL --------------------------------------

describe("the download link", () => {
  it("carries the revision and the digest", () => {
    const url = exportPath("proj-1", "doc-1", 3, SHA_A);
    expect(url).toBe(`/api/v1/projects/proj-1/documents/doc-1/revisions/3/export?sha256=${SHA_A}`);
  });

  it("still points at the right revision when no digest is known", () => {
    expect(exportPath("proj-1", "doc-1", 3)).toBe("/api/v1/projects/proj-1/documents/doc-1/revisions/3/export");
  });

  it("honours a non-default base prefix without doubling the slash", () => {
    expect(exportPath("p", "d", 1, null, "/x/")).toBe("/x/projects/p/documents/d/revisions/1/export");
  });

  it("strips characters that break a filesystem or a header", () => {
    const name = readerFilename('a/b:c*d?e"f<g>h|i', 3, SHA_A);
    expect(name).not.toMatch(/[<>:"/\\|?*]/);
    expect(name).toContain("r3");
  });

  it("falls back to a generic stem when the title has nothing usable", () => {
    expect(readerFilename("///", 1, SHA_A)).toBe(`document-r1-${SHA_A.slice(0, 8)}.md`);
  });

  it("caps the stem length", () => {
    const name = readerFilename("长".repeat(200), 1, SHA_A);
    expect(name.length).toBeLessThanOrEqual(MAX_FILENAME_STEM + 20);
  });
});

// --- 5. normalising what the server sends --------------------------------

describe("normalising payloads", () => {
  it("keeps a well-formed document row", () => {
    const row = normalizeDocumentSummary({
      id: "doc-1",
      projectId: "proj-1",
      kind: "plan",
      title: "实施方案",
      status: "approved",
      currentRev: 2,
      approvedRev: 2,
      visibleRev: 2,
      featureId: "feat-1",
    });
    expect(row?.title).toBe("实施方案");
    expect(row?.approvedRev).toBe(2);
  });

  it("drops a document row with no id", () => {
    expect(normalizeDocumentSummary({ title: "x" })).toBeNull();
  });

  it("falls back to the reader's pointer when visibleRev is missing", () => {
    const row = normalizeDocumentSummary({ id: "d", approvedRev: 4, currentRev: 9 });
    expect(row?.visibleRev).toBe(4);
  });

  it("drops a revision without a revision number or a digest", () => {
    expect(normalizeRevisionSummary({ rev: 3 })).toBeNull();
    expect(normalizeRevisionSummary({ sha256: SHA_A })).toBeNull();
    expect(normalizeRevisionSummary({ rev: 0, sha256: SHA_A })).toBeNull();
  });

  it("drops duplicate revisions rather than rendering one twice", () => {
    const parsed = normalizeRevisionPage({
      revisions: [
        { rev: 3, sha256: SHA_A },
        { rev: 3, sha256: SHA_B },
        { rev: 2, sha256: SHA_C },
      ],
      nextCursor: null,
      hasMore: false,
    });
    expect(parsed.revisions.map((row) => row.rev)).toEqual([3, 2]);
    expect(parsed.revisions[0]!.sha256).toBe(SHA_A);
  });

  it("never claims more pages without a cursor", () => {
    const parsed = normalizeRevisionPage({ revisions: [], nextCursor: null, hasMore: true });
    expect(parsed.hasMore).toBe(false);
  });

  it("round-trips a full revision including its body", () => {
    const detail = normalizeRevisionDetail({
      documentId: "doc-1",
      rev: 3,
      sha256: SHA_A,
      byteSize: 10,
      reviewStatus: "approved",
      author: "alice@example.test",
      createdAt: "2026-11-30T01:00:00.000Z",
      body: "# 标题\n\n正文",
      structured: { sections: [] },
    });
    expect(detail.body).toContain("# 标题");
    expect(detail.structured).toEqual({ sections: [] });
  });

  it("refuses a revision payload with no revision number", () => {
    expect(() => normalizeRevisionDetail({ body: "x" })).toThrow(/rev or sha256/);
  });
});

// --- 6. failures ----------------------------------------------------------

describe("failure messages", () => {
  function error(kind: string, status: number, message = "x"): ApiRequestError {
    return new ApiRequestError({
      code: "NOT_FOUND",
      status,
      kind: kind as never,
      message,
      retryable: status >= 500,
    });
  }

  it("treats a hidden draft and a typo'd revision as the same answer", () => {
    const forbidden = classifyDocumentReaderFailure(error("forbidden", 404));
    const notFound = classifyDocumentReaderFailure(error("not-found", 404));
    expect(forbidden.kind).toBe("not-visible");
    expect(notFound.message).toBe(forbidden.message);
    expect(forbidden.retryable).toBe(false);
  });

  it("says the session expired rather than 'not found'", () => {
    expect(classifyDocumentReaderFailure(error("unauthenticated", 401)).kind).toBe("signed-out");
  });

  it("offers a retry for the network", () => {
    expect(classifyDocumentReaderFailure(error("network", 0)).retryable).toBe(true);
    expect(classifyDocumentReaderFailure(error("timeout", 0)).retryable).toBe(true);
  });

  it("offers a retry for a server fault", () => {
    expect(classifyDocumentReaderFailure(error("server", 503)).kind).toBe("server");
  });

  it("does not invent a retry for something unknown", () => {
    expect(classifyDocumentReaderFailure(new Error("boom")).retryable).toBe(false);
  });
});

// --- 7. the loader --------------------------------------------------------

describe("the loader", () => {
  function response(body: unknown, init: { status?: number; requestId?: string } = {}) {
    return {
      ok: (init.status ?? 200) < 400,
      status: init.status ?? 200,
      headers: { get: (name: string) => (name === "x-request-id" ? (init.requestId ?? null) : null) },
      text: async () => (body === undefined ? "" : JSON.stringify(body)),
    } as unknown as Response;
  }

  it("asks for the history with a page size", async () => {
    const calls: string[] = [];
    const loader = createDocumentReaderLoader({
      projectId: "proj-1",
      documentId: "doc-1",
      fetch: (async (url: string) => {
        calls.push(url);
        return response({ revisions: [], nextCursor: null, hasMore: false });
      }) as unknown as typeof globalThis.fetch,
    });
    await loader.history();
    expect(calls[0]).toBe(
      `/api/v1/projects/proj-1/documents/doc-1/revisions?limit=${DOCUMENT_READER_PAGE_SIZE}`,
    );
  });

  it("passes the cursor through on the next page", async () => {
    const calls: string[] = [];
    const loader = createDocumentReaderLoader({
      projectId: "proj-1",
      documentId: "doc-1",
      fetch: (async (url: string) => {
        calls.push(url);
        return response({ revisions: [], nextCursor: null, hasMore: false });
      }) as unknown as typeof globalThis.fetch,
    });
    await loader.history({ cursor: "3" });
    expect(calls[0]).toContain("cursor=3");
  });

  it("fetches one revision by number", async () => {
    const calls: string[] = [];
    const loader = createDocumentReaderLoader({
      projectId: "proj-1",
      documentId: "doc-1",
      fetch: (async (url: string) => {
        calls.push(url);
        return response({ rev: 5, sha256: SHA_A, body: "正文" });
      }) as unknown as typeof globalThis.fetch,
    });
    const detail = await loader.revision(5);
    expect(calls[0]).toBe("/api/v1/projects/proj-1/documents/doc-1/revisions/5");
    expect(detail.rev).toBe(5);
  });

  it("refuses a revision number that is not a positive integer", async () => {
    const loader = createDocumentReaderLoader({ projectId: "p", documentId: "d" });
    await expect(loader.revision(0)).rejects.toThrow(/positive integer/);
  });

  it("turns a 404 into a forbidden failure, not a parse error", async () => {
    const loader = createDocumentReaderLoader({
      projectId: "proj-1",
      documentId: "doc-1",
      fetch: (async () =>
        response({ code: "NOT_FOUND", message: "修订不存在" }, { status: 404 })) as unknown as typeof globalThis.fetch,
    });
    await expect(loader.revision(3)).rejects.toMatchObject({ kind: "forbidden", status: 404 });
  });

  it("keeps the server's message and request id", async () => {
    const loader = createDocumentReaderLoader({
      projectId: "proj-1",
      documentId: "doc-1",
      fetch: (async () =>
        response({ code: "INTERNAL", message: "服务内部错误" }, { status: 500, requestId: "req-9" })) as unknown as typeof globalThis.fetch,
    });
    await expect(loader.revision(3)).rejects.toMatchObject({ message: "服务内部错误", requestId: "req-9" });
  });

  it("sends the bearer token when one is available", async () => {
    let seen: Record<string, string> = {};
    const loader = createDocumentReaderLoader({
      projectId: "proj-1",
      documentId: "doc-1",
      getAccessToken: () => "tok",
      fetch: (async (_url: string, init: RequestInit) => {
        seen = init.headers as Record<string, string>;
        return response({ revisions: [], nextCursor: null, hasMore: false });
      }) as unknown as typeof globalThis.fetch,
    });
    await loader.history();
    expect(seen.authorization).toBe("Bearer tok");
  });

  it("needs both ids up front", () => {
    expect(() => createDocumentReaderLoader({ projectId: "", documentId: "d" })).toThrow(/projectId/);
    expect(() => createDocumentReaderLoader({ projectId: "p", documentId: "" })).toThrow(/documentId/);
  });
});

// --- 8. the page ----------------------------------------------------------

describe("the reader page", () => {
  it("opens the revision the link names, not the newest one", async () => {
    const loader = fakeLoader({
      history: page([revision(7), revision(3, { body: "第一版的正文" })]),
      revisions: { 7: revision(7, { body: "最新的正文" }), 3: revision(3, { body: "第一版的正文" }) },
    });
    renderRoute(
      createElement(DocumentReaderRoute, {
        documentId: "doc-1",
        loader,
        requestedRev: 3,
        document: summary({ approvedRev: 7 }),
      }),
    );
    await waitFor(() => expect(screen.getByTestId("document-reader-body")).toBeInTheDocument());
    expect(screen.getByTestId("document-reader-body")).toHaveTextContent("第一版的正文");
    expect(loader.revisionCalls).toEqual([3]);
  });

  it("says out loud that an old link is showing an old revision", async () => {
    const loader = fakeLoader({
      history: page([revision(7), revision(3)]),
      revisions: { 3: revision(3) },
    });
    renderRoute(
      createElement(DocumentReaderRoute, {
        documentId: "doc-1",
        loader,
        requestedRev: 3,
        document: summary({ approvedRev: 7 }),
      }),
    );
    await waitFor(() => expect(screen.getByTestId("document-reader-old")).toBeInTheDocument());
    expect(screen.getByTestId("document-reader-old")).toHaveTextContent("v3");
    expect(screen.getByTestId("document-reader-old")).toHaveTextContent("v7");
  });

  it("does not nag when the reader is on the newest signed revision", async () => {
    const loader = fakeLoader({
      history: page([revision(3)]),
      revisions: { 3: revision(3) },
    });
    renderRoute(
      createElement(DocumentReaderRoute, {
        documentId: "doc-1",
        loader,
        requestedRev: 3,
        document: summary({ approvedRev: 3 }),
      }),
    );
    await waitFor(() => expect(screen.getByTestId("document-reader-body")).toBeInTheDocument());
    expect(screen.queryByTestId("document-reader-old")).toBeNull();
  });

  it("shows the revision number, badge, hash and size", async () => {
    const loader = fakeLoader({
      history: page([revision(3, { sha256: SHA_B, byteSize: 2048 })]),
      revisions: { 3: revision(3, { sha256: SHA_B, byteSize: 2048 }) },
    });
    renderRoute(
      createElement(DocumentReaderRoute, { documentId: "doc-1", loader, document: summary({ approvedRev: 3 }) }),
    );
    await waitFor(() => expect(screen.getByTestId("document-reader-facts")).toBeInTheDocument());
    expect(screen.getByTestId("document-reader-rev")).toHaveTextContent("v3");
    expect(screen.getByTestId("document-reader-badge")).toHaveTextContent("已批准");
    expect(screen.getByTestId("document-reader-hash")).toHaveTextContent(SHA_B.slice(0, HASH_SHORT_LENGTH));
    expect(screen.getByTestId("document-reader-size")).toHaveTextContent("2.0 KB");
  });

  it("renders a script tag in the body as text, never as an element", async () => {
    const body = "前一段\n\n<script>window.__pwned = true;</script>\n\n后一段";
    const loader = fakeLoader({
      history: page([revision(3)]),
      revisions: { 3: revision(3, { body }) },
    });
    const { container } = renderRoute(
      createElement(DocumentReaderRoute, { documentId: "doc-1", loader, document: summary({ approvedRev: 3 }) }),
    );
    await waitFor(() => expect(screen.getByTestId("document-reader-body")).toBeInTheDocument());
    expect(container.querySelector("script")).toBeNull();
    expect(screen.getByTestId("document-reader-body")).toHaveTextContent("<script>");
    expect((globalThis as { __pwned?: boolean }).__pwned).toBeUndefined();
  });

  it("renders an image-onerror payload as text too", async () => {
    const body = '<img src=x onerror="window.__pwned = true">';
    const loader = fakeLoader({
      history: page([revision(3)]),
      revisions: { 3: revision(3, { body }) },
    });
    const { container } = renderRoute(
      createElement(DocumentReaderRoute, { documentId: "doc-1", loader, document: summary({ approvedRev: 3 }) }),
    );
    await waitFor(() => expect(screen.getByTestId("document-reader-body")).toBeInTheDocument());
    expect(container.querySelector("img")).toBeNull();
  });

  it("renders headings, lists and code blocks", async () => {
    const body = "# 标题\n\n- 一\n- 二\n\n```\ncode\n```";
    const loader = fakeLoader({
      history: page([revision(3)]),
      revisions: { 3: revision(3, { body }) },
    });
    renderRoute(
      createElement(DocumentReaderRoute, { documentId: "doc-1", loader, document: summary({ approvedRev: 3 }) }),
    );
    await waitFor(() => expect(screen.getByTestId("document-reader-body")).toBeInTheDocument());
    expect(screen.getByRole("heading", { name: "标题" })).toBeInTheDocument();
    // Scoped to the body: the history sidebar is an <ol>, whose entries are
    // list items too.
    expect(screen.getByTestId("document-reader-body").querySelectorAll("li")).toHaveLength(2);
    expect(screen.getByTestId("document-reader-body").querySelector("pre")).not.toBeNull();
  });

  it("says a revision has no body instead of rendering a blank page", async () => {
    const loader = fakeLoader({
      history: page([revision(3)]),
      revisions: { 3: revision(3, { body: "" }) },
    });
    renderRoute(
      createElement(DocumentReaderRoute, { documentId: "doc-1", loader, document: summary({ approvedRev: 3 }) }),
    );
    await waitFor(() => expect(screen.getByTestId("document-reader-empty-body")).toBeInTheDocument());
  });

  it("tells a reader with no visible revision that nothing is approved yet", async () => {
    const loader = fakeLoader({ history: page([]) });
    renderRoute(
      createElement(DocumentReaderRoute, {
        documentId: "doc-1",
        loader,
        document: summary({ approvedRev: null, status: "draft" }),
      }),
    );
    await waitFor(() => expect(screen.getByTestId("document-reader-empty")).toBeInTheDocument());
    expect(screen.getByTestId("document-reader-empty")).toHaveTextContent("还没有批准");
    expect(loader.revisionCalls).toEqual([]);
  });

  it("answers a link to an unapproved revision without fetching it", async () => {
    const loader = fakeLoader({ history: page([revision(3)]) });
    renderRoute(
      createElement(DocumentReaderRoute, { documentId: "doc-1", loader, requestedRev: 9, document: summary() }),
    );
    await waitFor(() => expect(screen.getByTestId("document-reader-blocked")).toBeInTheDocument());
    expect(screen.getByTestId("document-reader-blocked")).toHaveTextContent("v9");
    expect(loader.revisionCalls).toEqual([]);
  });

  it("lets the reader jump from that message to the newest visible revision", async () => {
    const loader = fakeLoader({
      history: page([revision(3)]),
      revisions: { 3: revision(3) },
    });
    const onSelect = vi.fn();
    renderRoute(
      createElement(DocumentReaderRoute, {
        documentId: "doc-1",
        loader,
        requestedRev: 9,
        document: summary(),
        onSelectRevision: onSelect,
      }),
    );
    await waitFor(() => expect(screen.getByTestId("document-reader-open-newest")).toBeInTheDocument());
    await userEvent.click(screen.getByTestId("document-reader-open-newest"));
    expect(onSelect).toHaveBeenCalledWith(3);
  });

  it("lists the history and moves between revisions", async () => {
    const loader = fakeLoader({
      history: page([revision(7), revision(5), revision(3)]),
      revisions: { 7: revision(7, { body: "第七版" }), 5: revision(5, { body: "第五版" }) },
    });
    const onSelect = vi.fn();
    renderRoute(
      createElement(DocumentReaderRoute, {
        documentId: "doc-1",
        loader,
        requestedRev: 7,
        document: summary({ approvedRev: 7 }),
        onSelectRevision: onSelect,
      }),
    );
    await waitFor(() => expect(screen.getByTestId("document-reader-history-5")).toBeInTheDocument());
    await userEvent.click(screen.getByTestId("document-reader-history-5"));
    expect(onSelect).toHaveBeenCalledWith(5);
  });

  it("marks the revision currently open in the history list", async () => {
    const loader = fakeLoader({
      history: page([revision(7), revision(3)]),
      revisions: { 3: revision(3) },
    });
    renderRoute(
      createElement(DocumentReaderRoute, {
        documentId: "doc-1",
        loader,
        requestedRev: 3,
        document: summary({ approvedRev: 7 }),
      }),
    );
    await waitFor(() => expect(screen.getByTestId("document-reader-history-3")).toBeInTheDocument());
    expect(screen.getByTestId("document-reader-history-3")).toHaveAttribute("aria-current", "true");
    expect(screen.getByTestId("document-reader-history-7")).not.toHaveAttribute("aria-current");
  });

  it("marks which history entry is the signed one", async () => {
    const loader = fakeLoader({
      history: page([revision(7), revision(3)]),
      revisions: { 7: revision(7) },
    });
    renderRoute(
      createElement(DocumentReaderRoute, {
        documentId: "doc-1",
        loader,
        document: summary({ approvedRev: 7 }),
      }),
    );
    await waitFor(() => expect(screen.getByTestId("document-reader-history-signed-7")).toBeInTheDocument());
    expect(screen.queryByTestId("document-reader-history-signed-3")).toBeNull();
  });

  it("loads older revisions on request", async () => {
    const loader = fakeLoader({
      history: page([revision(7)], { nextCursor: "7", hasMore: true }),
      revisions: { 7: revision(7) },
    });
    renderRoute(
      createElement(DocumentReaderRoute, { documentId: "doc-1", loader, document: summary({ approvedRev: 7 }) }),
    );
    await waitFor(() => expect(screen.getByTestId("document-reader-history-more")).toBeInTheDocument());
    await userEvent.click(screen.getByTestId("document-reader-history-more"));
    await waitFor(() => expect(loader.historyCalls).toHaveLength(2));
    expect(loader.historyCalls[1]!.cursor).toBe("7");
  });

  it("offers no 'more' button when the history ends", async () => {
    const loader = fakeLoader({
      history: page([revision(7)]),
      revisions: { 7: revision(7) },
    });
    renderRoute(
      createElement(DocumentReaderRoute, { documentId: "doc-1", loader, document: summary({ approvedRev: 7 }) }),
    );
    await waitFor(() => expect(screen.getByTestId("document-reader-history")).toBeInTheDocument());
    expect(screen.queryByTestId("document-reader-history-more")).toBeNull();
  });

  it("links the download to the revision and its digest", async () => {
    const loader = fakeLoader({
      history: page([revision(3, { sha256: SHA_C })]),
      revisions: { 3: revision(3, { sha256: SHA_C }) },
    });
    renderRoute(
      createElement(DocumentReaderRoute, {
        documentId: "doc-1",
        loader,
        projectId: "proj-1",
        document: summary({ approvedRev: 3 }),
      }),
    );
    await waitFor(() => expect(screen.getByTestId("document-reader-download")).toBeInTheDocument());
    const href = screen.getByTestId("document-reader-download").getAttribute("href") ?? "";
    expect(href).toContain("/revisions/3/export");
    expect(href).toContain(SHA_C);
  });

  it("offers no download before anything is signed", async () => {
    const loader = fakeLoader({
      history: page([revision(1, { reviewStatus: "draft" })]),
      revisions: { 1: revision(1, { reviewStatus: "draft" }) },
    });
    renderRoute(
      createElement(DocumentReaderRoute, {
        documentId: "doc-1",
        loader,
        projectId: "proj-1",
        canWrite: true,
        document: summary({ approvedRev: null, status: "draft" }),
      }),
    );
    await waitFor(() => expect(screen.getByTestId("document-reader-body")).toBeInTheDocument());
    expect(screen.queryByTestId("document-reader-download")).toBeNull();
  });

  it("points a writer at the editor instead of putting edit buttons here", async () => {
    const loader = fakeLoader({
      history: page([revision(3)]),
      revisions: { 3: revision(3) },
    });
    renderRoute(
      createElement(DocumentReaderRoute, {
        documentId: "doc-1",
        loader,
        canWrite: true,
        document: summary({ approvedRev: 3 }),
      }),
    );
    await waitFor(() => expect(screen.getByTestId("document-reader-write-hint")).toBeInTheDocument());
  });

  it("shows a not-visible failure for a revision the server refuses", async () => {
    const loader = fakeLoader({ history: page([revision(7), revision(3)]) });
    renderRoute(
      createElement(DocumentReaderRoute, { documentId: "doc-1", loader, requestedRev: 3, document: summary() }),
    );
    await waitFor(() => expect(screen.getByTestId("document-reader-error")).toBeInTheDocument());
    expect(screen.getByTestId("document-reader-error")).toHaveTextContent("不存在");
  });

  it("offers a retry only when the failure is retryable", async () => {
    const loader: DocumentReaderLoader = {
      history: async () => {
        throw new ApiRequestError({ code: "INTERNAL", status: 503, kind: "server", message: "挂了", retryable: true });
      },
      revision: async () => revision(1),
    };
    renderRoute(createElement(DocumentReaderRoute, { documentId: "doc-1", loader }));
    await waitFor(() => expect(screen.getByTestId("document-reader-error")).toBeInTheDocument());
    expect(screen.getByTestId("document-reader-retry")).toBeInTheDocument();
  });

  it("shows a loading state before the history arrives", () => {
    const loader: DocumentReaderLoader = {
      history: () => new Promise(() => {}),
      revision: () => new Promise(() => {}),
    };
    renderRoute(createElement(DocumentReaderRoute, { documentId: "doc-1", loader }));
    expect(screen.getByTestId("document-reader-loading")).toBeInTheDocument();
  });

  it("reports parameters it had to ignore", async () => {
    const loader = fakeLoader({
      history: page([revision(3)]),
      revisions: { 3: revision(3) },
    });
    renderRoute(
      createElement(DocumentReaderRoute, {
        documentId: "doc-1",
        loader,
        document: summary({ approvedRev: 3 }),
        ignoredParams: [{ name: "rev", value: "abc", reason: "版本号必须是正整数" }],
      }),
    );
    await waitFor(() => expect(screen.getByTestId("document-reader-ignored")).toBeInTheDocument());
    expect(screen.getByTestId("document-reader-ignored")).toHaveTextContent("rev=abc");
  });

  it("shows the document kind and title from the directory row", async () => {
    const loader = fakeLoader({
      history: page([revision(3)]),
      revisions: { 3: revision(3) },
    });
    renderRoute(
      createElement(DocumentReaderRoute, {
        documentId: "doc-1",
        loader,
        document: summary({ kind: "plan", title: "实施方案", approvedRev: 3 }),
      }),
    );
    await waitFor(() => expect(screen.getByTestId("document-reader-title")).toBeInTheDocument());
    expect(screen.getByTestId("document-reader-title")).toHaveTextContent("实施方案");
    expect(screen.getByTestId("document-reader-kind")).toHaveTextContent("实施方案");
  });

  it("falls back to a generic title when the caller has no directory row", async () => {
    const loader = fakeLoader({
      history: page([revision(3)]),
      revisions: { 3: revision(3) },
    });
    renderRoute(createElement(DocumentReaderRoute, { documentId: "doc-1", loader }));
    await waitFor(() => expect(screen.getByTestId("document-reader-title")).toBeInTheDocument());
    expect(screen.getByTestId("document-reader-title")).toHaveTextContent("文档");
  });

  it("builds a shell route at /documents/:documentId with no menu entry", () => {
    const loader = fakeLoader({ history: page([]) });
    const route = createDocumentReaderRoute({ loader });
    expect(route.path).toBe("/documents/:documentId");
    expect(route.label).toBeUndefined();
  });

  it("lets the caller override the path for a host router", () => {
    const loader = fakeLoader({ history: page([]) });
    expect(createDocumentReaderRoute({ loader, path: "/docs/:documentId" }).path).toBe("/docs/:documentId");
  });
});

describe("query key", () => {
  it("scopes by document so two readers do not share cache entries", () => {
    expect(DOCUMENT_READER_QUERY_KEY[0]).toBe("documents");
    expect(DOCUMENT_READER_QUERY_KEY).toContain("reader");
  });
});
