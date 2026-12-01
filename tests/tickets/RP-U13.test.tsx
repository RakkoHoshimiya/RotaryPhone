// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { createElement } from "react";

import {
  MAX_PACKAGE_ITEMS,
  PACKAGE_EDITOR_QUERY_KEY,
  PACKAGE_KIND_LABELS,
  PACKAGE_STATE_LABELS,
  REQUIRED_DOCUMENTS,
  candidatesFor,
  classifyPackageEditorFailure,
  createPackageEditorLoader,
  createPackageEditorRoute,
  createPublishTransport,
  describeHistory,
  mintCommandKey,
  normalizeCandidate,
  normalizeDocument,
  normalizePackageDraft,
  normalizePublication,
  normalizePublicationList,
  PackageEditorRoute,
  previewPackage,
  toggleSelection,
  type ApprovedDocument,
  type PackageCandidate,
  type PackageEditorData,
  type PackageEditorLoader,
  type PublishResponse,
  type PublishTransport,
} from "@rotaryphone/web/packages/package-editor";
import { ApiRequestError } from "@rotaryphone/web/http";

afterEach(() => {
  cleanup();
});

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

function candidate(overrides: Partial<PackageCandidate> = {}): PackageCandidate {
  return {
    workOrderId: "wo-1",
    key: "WO-001",
    number: 1,
    type: "development",
    title: "接通第一个电话",
    state: "draft",
    ...overrides,
  };
}

const REQUIREMENT: ApprovedDocument = { documentId: "doc-req", kind: "requirement", revision: 2, sha256: SHA_A };
const PLAN: ApprovedDocument = { documentId: "doc-plan", kind: "plan", revision: 1, sha256: SHA_B };

const VERIFICATION = {
  profileRev: 3,
  imageDigest: "sha256:" + SHA_A,
  suiteRef: "suite/1",
  requiredAssertions: ["call.video.enabled"],
};

function data(overrides: Partial<PackageEditorData> = {}): PackageEditorData {
  return {
    draft: {
      id: "pkg-1",
      projectId: "proj-1",
      featureId: "feat-1",
      kind: "delivery",
      state: "draft",
      revision: 0,
      version: 4,
      items: [candidate()],
    },
    candidates: [candidate()],
    publications: [],
    approvedDocuments: [REQUIREMENT, PLAN],
    verification: VERIFICATION,
    ...overrides,
  };
}

function fakeLoader(payload: PackageEditorData): PackageEditorLoader & { calls: number } {
  const loader = {
    calls: 0,
    async load() {
      loader.calls += 1;
      return payload;
    },
  };
  return loader;
}

function fakeTransport(
  response: PublishResponse | Error = { packageId: "pkg-1", revision: 1, sha256: SHA_A, readyIds: ["wo-1"], reused: false },
): PublishTransport & { calls: Array<{ packageId: string; commandKey: string }> } {
  const calls: Array<{ packageId: string; commandKey: string }> = [];
  return {
    calls,
    async publish(request) {
      calls.push({ packageId: request.packageId, commandKey: request.commandKey });
      if (response instanceof Error) throw response;
      return response;
    },
  };
}

function renderEditor(node: ReturnType<typeof createElement>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0, staleTime: 0 } } });
  return render(
    createElement(
      QueryClientProvider,
      { client },
      createElement(MemoryRouter, { initialEntries: ["/features/feat-1/packages"] }, node),
    ),
  );
}

async function ready(node: ReturnType<typeof createElement>) {
  renderEditor(node);
  await waitFor(() => expect(screen.getByTestId("package-editor-preview")).toBeInTheDocument());
}

// --- 1. vocabulary ---------------------------------------------------------

describe("package vocabulary", () => {
  it("labels every kind", () => {
    expect(PACKAGE_KIND_LABELS.planning).toBe("规划任务包");
    expect(PACKAGE_KIND_LABELS.delivery).toBe("交付任务包");
    expect(PACKAGE_KIND_LABELS.change).toBe("变更任务包");
  });

  it("labels every state", () => {
    expect(PACKAGE_STATE_LABELS.draft).toBe("草稿");
    expect(PACKAGE_STATE_LABELS.published).toBe("已发布");
    expect(PACKAGE_STATE_LABELS.superseded).toBe("已被替代");
  });

  it("mirrors the server's required-document table", () => {
    expect(REQUIRED_DOCUMENTS.planning).toEqual(["requirement"]);
    expect(REQUIRED_DOCUMENTS.delivery).toEqual(["requirement", "plan"]);
    expect(REQUIRED_DOCUMENTS.change).toEqual(["requirement", "plan"]);
  });
});

// --- 2. the preview -------------------------------------------------------

describe("previewing a publication", () => {
  const base = {
    kind: "delivery" as const,
    candidates: [candidate()],
    selected: ["wo-1"],
    approvedDocuments: [REQUIREMENT, PLAN],
    verification: VERIFICATION,
  };

  it("is publishable when nothing blocks", () => {
    const preview = previewPackage(base);
    expect(preview.canPublish).toBe(true);
    expect(preview.blockers).toEqual([]);
    expect(preview.orderCount).toBe(1);
    expect(preview.documentCount).toBe(2);
  });

  it("blocks when nothing is selected", () => {
    const preview = previewPackage({ ...base, selected: [] });
    expect(preview.canPublish).toBe(false);
    expect(preview.blockers.map((blocker) => blocker.code)).toContain("no-items");
  });

  it("blocks past the item cap", () => {
    const many = Array.from({ length: MAX_PACKAGE_ITEMS + 1 }, (_, index) =>
      candidate({ workOrderId: `wo-${index}`, key: `WO-${index}`, number: index }),
    );
    const preview = previewPackage({ ...base, candidates: many, selected: many.map((entry) => entry.workOrderId) });
    expect(preview.blockers.map((blocker) => blocker.code)).toContain("too-many-items");
  });

  it("names a work order of the wrong type", () => {
    const preview = previewPackage({
      ...base,
      candidates: [candidate({ type: "design" })],
    });
    const blocker = preview.blockers.find((entry) => entry.code === "wrong-type");
    expect(blocker?.message).toContain("WO-001");
    expect(blocker?.workOrderId).toBe("wo-1");
  });

  it("accepts design orders into a planning package and refuses them elsewhere", () => {
    const design = candidate({ type: "design" });
    expect(previewPackage({ ...base, kind: "planning", candidates: [design], approvedDocuments: [REQUIREMENT] }).canPublish).toBe(true);
    expect(previewPackage({ ...base, kind: "delivery", candidates: [design] }).blockers.map((b) => b.code)).toContain("wrong-type");
  });

  it("lets a draft order in and refuses a running one", () => {
    expect(previewPackage({ ...base, candidates: [candidate({ state: "draft" })] }).canPublish).toBe(true);
    expect(
      previewPackage({ ...base, candidates: [candidate({ state: "running" })] }).blockers.map((b) => b.code),
    ).toContain("unpublishable-state");
  });

  it("lets a ready order in only when this package already published it", () => {
    const republished = candidate({ state: "ready", publishedInPackage: true });
    expect(previewPackage({ ...base, candidates: [republished] }).canPublish).toBe(true);

    const foreign = candidate({ state: "ready", publishedInPackage: false });
    expect(previewPackage({ ...base, candidates: [foreign] }).blockers.map((b) => b.code)).toContain(
      "unpublishable-state",
    );
  });

  it("blocks a delivery package without an approved plan, naming the missing document", () => {
    const preview = previewPackage({ ...base, approvedDocuments: [REQUIREMENT] });
    expect(preview.canPublish).toBe(false);
    expect(preview.missingDocuments).toEqual(["plan"]);
    const blocker = preview.blockers.find((entry) => entry.code === "missing-document");
    expect(blocker?.message).toContain("实施方案");
  });

  it("blocks a planning package without an approved requirement", () => {
    const design = candidate({ type: "design" });
    const preview = previewPackage({
      ...base,
      kind: "planning",
      candidates: [design],
      approvedDocuments: [],
    });
    expect(preview.missingDocuments).toEqual(["requirement"]);
    const blocker = preview.blockers.find((entry) => entry.code === "missing-document");
    expect(blocker?.message).toContain("需求文档");
  });

  it("blocks a delivery package with no verification profile", () => {
    const preview = previewPackage({ ...base, verification: null });
    const blocker = preview.blockers.find((entry) => entry.code === "missing-verification");
    expect(blocker).toBeDefined();
    expect(blocker?.field).toBe("verification");
  });

  it("blocks a verification profile with no required assertions", () => {
    const preview = previewPackage({ ...base, verification: { ...VERIFICATION, requiredAssertions: [] } });
    expect(preview.blockers.map((blocker) => blocker.code)).toContain("missing-assertions");
  });

  it("does not ask a planning package for a verification profile", () => {
    const preview = previewPackage({
      ...base,
      kind: "planning",
      candidates: [candidate({ type: "design" })],
      approvedDocuments: [REQUIREMENT],
      verification: null,
    });
    expect(preview.needsVerification).toBe(false);
    expect(preview.canPublish).toBe(true);
  });

  it("requires pilot information for a change package", () => {
    const preview = previewPackage({ ...base, kind: "change", pilot: null });
    expect(preview.needsPilot).toBe(true);
    expect(preview.blockers.map((blocker) => blocker.code)).toContain("missing-pilot");
  });

  it("accepts a filled pilot and notes when both roles are the same person", () => {
    const filled = previewPackage({
      ...base,
      kind: "change",
      pilot: { caseMaintainer: "alice", ruleChangeApprover: "bob" },
    });
    expect(filled.canPublish).toBe(true);
    expect(filled.notes.some((note) => note.includes("同一个人"))).toBe(false);

    const samePerson = previewPackage({
      ...base,
      kind: "change",
      pilot: { caseMaintainer: "alice", ruleChangeApprover: "alice" },
    });
    expect(samePerson.notes.some((note) => note.includes("同一个人"))).toBe(true);
  });

  it("refuses to publish a superseded package", () => {
    const preview = previewPackage({ ...base, packageState: "superseded" });
    expect(preview.canPublish).toBe(false);
    expect(preview.blockers.map((blocker) => blocker.code)).toContain("superseded");
  });

  it("counts only the documents it will actually freeze", () => {
    const extra: ApprovedDocument = { documentId: "doc-acc", kind: "acceptance_report", revision: 1, sha256: SHA_A };
    const preview = previewPackage({ ...base, approvedDocuments: [REQUIREMENT, PLAN, extra] });
    expect(preview.documentCount).toBe(2);
  });
});

// --- 3. selection ---------------------------------------------------------

describe("choosing work orders", () => {
  it("offers only the types the kind accepts, in board order", () => {
    const list = [
      candidate({ workOrderId: "b", number: 3, type: "development" }),
      candidate({ workOrderId: "a", number: 1, type: "design" }),
      candidate({ workOrderId: "c", number: 2, type: "test" }),
    ];
    expect(candidatesFor("delivery", list).map((entry) => entry.workOrderId)).toEqual(["c", "b"]);
    expect(candidatesFor("planning", list).map((entry) => entry.workOrderId)).toEqual(["a"]);
  });

  it("toggles one on and off", () => {
    expect(toggleSelection([], "wo-1")).toEqual(["wo-1"]);
    expect(toggleSelection(["wo-1"], "wo-1")).toEqual([]);
    expect(toggleSelection(["wo-1"], "wo-2")).toEqual(["wo-1", "wo-2"]);
  });

  it("refuses to grow past the cap", () => {
    const full = Array.from({ length: MAX_PACKAGE_ITEMS }, (_, index) => `wo-${index}`);
    expect(toggleSelection(full, "wo-extra")).toHaveLength(MAX_PACKAGE_ITEMS);
  });
});

// --- 4. history -----------------------------------------------------------

describe("publication history", () => {
  it("lists revisions newest first with a short digest", () => {
    const list = describeHistory([
      { id: "p1", packageId: "pkg", revision: 1, sha256: SHA_A, publishedBy: "alice", publishedAt: "t1", orderCount: 1, documentCount: 2, readyCount: 0 },
      { id: "p2", packageId: "pkg", revision: 3, sha256: SHA_B, publishedBy: "bob", publishedAt: "t3", orderCount: 2, documentCount: 2, readyCount: 1 },
    ]);
    expect(list.map((entry) => entry.revision)).toEqual([3, 1]);
    expect(list[0]!.revLabel).toBe("r3");
    expect(list[0]!.hashShort).toHaveLength(12);
  });

  it("is empty before anything is published", () => {
    expect(describeHistory([])).toEqual([]);
  });
});

// --- 5. normalising -------------------------------------------------------

describe("normalising payloads", () => {
  it("keeps a well-formed candidate", () => {
    expect(normalizeCandidate({ workOrderId: "wo-1", key: "WO-001", number: 1, type: "development" })).toMatchObject({
      workOrderId: "wo-1",
      key: "WO-001",
    });
  });

  it("drops a candidate with no id", () => {
    expect(normalizeCandidate({ key: "WO-001" })).toBeNull();
  });

  it("drops a document without an id or a kind", () => {
    expect(normalizeDocument({ documentId: "d" })).toBeNull();
    expect(normalizeDocument({ kind: "plan" })).toBeNull();
  });

  it("sorts draft items by work-order number", () => {
    const draft = normalizePackageDraft({
      id: "pkg-1",
      kind: "delivery",
      state: "draft",
      revision: 2,
      version: 5,
      items: [
        { workOrderId: "b", number: 5 },
        { workOrderId: "a", number: 2 },
      ],
    });
    expect(draft?.items.map((item) => item.workOrderId)).toEqual(["a", "b"]);
    expect(draft?.revision).toBe(2);
  });

  it("falls back to safe defaults on an unknown kind or state", () => {
    const draft = normalizePackageDraft({ id: "pkg-1", kind: "nonsense", state: "nonsense" });
    expect(draft?.kind).toBe("delivery");
    expect(draft?.state).toBe("draft");
  });

  it("drops a publication without a revision", () => {
    expect(normalizePublication({ id: "p1" })).toBeNull();
    expect(normalizePublication({ id: "p1", revision: 0 })).toBeNull();
  });

  it("reads counts out of the frozen snapshot", () => {
    const publication = normalizePublication({
      id: "p1",
      revision: 2,
      sha256: SHA_A,
      readyIds: ["a", "b"],
      snapshot: { orders: [{}, {}], documents: [{}] },
    });
    expect(publication?.orderCount).toBe(2);
    expect(publication?.documentCount).toBe(1);
    expect(publication?.readyCount).toBe(2);
  });

  it("deduplicates revisions and sorts newest first", () => {
    const list = normalizePublicationList([
      { id: "p1", revision: 1, sha256: SHA_A },
      { id: "p3", revision: 3, sha256: SHA_B },
      { id: "p3b", revision: 3, sha256: SHA_A },
    ]);
    expect(list.map((entry) => entry.revision)).toEqual([3, 1]);
    expect(list[0]!.id).toBe("p3");
  });

  it("accepts either a bare array or a wrapped list", () => {
    expect(normalizePublicationList({ publications: [{ id: "p1", revision: 1, sha256: SHA_A }] })).toHaveLength(1);
    expect(normalizePublicationList({})).toEqual([]);
  });
});

// --- 6. failures ----------------------------------------------------------

describe("failure messages", () => {
  function error(code: string, kind: string, status: number, details?: unknown): ApiRequestError {
    return new ApiRequestError({ code: code as never, status, kind: kind as never, message: "x", details, retryable: status >= 500 });
  }

  it("keeps the server's not-ready message and its missing list", () => {
    const failure = classifyPackageEditorFailure(
      error("DEPENDENCY_NOT_READY", "conflict", 409, { missing: ["plan"] }),
    );
    expect(failure.kind).toBe("not-ready");
    expect(failure.missing).toEqual(["plan"]);
  });

  it("treats a conflict as final, not retryable", () => {
    const failure = classifyPackageEditorFailure(error("CONFLICT", "conflict", 409));
    expect(failure.kind).toBe("conflict");
    expect(failure.retryable).toBe(false);
  });

  it("promises that a retry after a server fault reuses the submission", () => {
    const failure = classifyPackageEditorFailure(error("INTERNAL", "server", 503));
    expect(failure.message).toContain("同一次提交");
    expect(failure.retryable).toBe(true);
  });

  it("treats a hidden feature as not visible", () => {
    expect(classifyPackageEditorFailure(error("NOT_FOUND", "forbidden", 404)).kind).toBe("not-visible");
  });

  it("says the session expired", () => {
    expect(classifyPackageEditorFailure(error("UNAUTHENTICATED", "unauthenticated", 401)).kind).toBe("signed-out");
  });

  it("does not invent a retry for an unknown error", () => {
    expect(classifyPackageEditorFailure(new Error("boom")).retryable).toBe(false);
  });
});

// --- 7. the loader -------------------------------------------------------

describe("the loader", () => {
  function response(body: unknown, init: { status?: number; requestId?: string } = {}) {
    return {
      ok: (init.status ?? 200) < 400,
      status: init.status ?? 200,
      headers: { get: (name: string) => (name === "x-request-id" ? (init.requestId ?? null) : null) },
      text: async () => (body === undefined ? "" : JSON.stringify(body)),
    } as unknown as Response;
  }

  function loaderFor(handler: (url: string) => unknown) {
    const calls: string[] = [];
    const loader = createPackageEditorLoader({
      projectId: "proj-1",
      featureId: "feat-1",
      fetch: (async (url: string) => {
        calls.push(url);
        const body = handler(url);
        if (body instanceof Error) return response({ code: "INTERNAL", message: body.message }, { status: 500 });
        if (body === 404) return response({ code: "NOT_FOUND", message: "没有" }, { status: 404 });
        return response(body);
      }) as unknown as typeof globalThis.fetch,
    });
    return { loader, calls };
  }

  it("loads the draft, candidates, documents and verification", async () => {
    const { loader } = loaderFor((url) => {
      if (url.endsWith("/packages")) return [{ id: "pkg-1", kind: "delivery", state: "draft", revision: 0, version: 4 }];
      if (url.includes("/work-orders")) return { workOrders: [{ workOrderId: "wo-1", key: "WO-001", number: 1, type: "development", state: "draft" }] };
      if (url.includes("/publications")) return [];
      if (url.includes("/documents")) return [{ id: "doc-req", kind: "requirement", approvedRev: 2, approvedSha256: SHA_A }];
      if (url.includes("/verification-profile")) return { profileRev: 3, requiredAssertions: ["a"] };
      return {};
    });
    const loaded = await loader.load();
    expect(loaded.draft?.id).toBe("pkg-1");
    expect(loaded.candidates).toHaveLength(1);
    expect(loaded.approvedDocuments[0]!.revision).toBe(2);
    expect(loaded.verification?.profileRev).toBe(3);
  });

  it("reports no draft when the feature has none", async () => {
    const { loader } = loaderFor((url) => {
      if (url.endsWith("/packages")) return [];
      if (url.includes("/work-orders")) return { workOrders: [] };
      if (url.includes("/documents")) return [];
      if (url.includes("/verification-profile")) return 404;
      return {};
    });
    const loaded = await loader.load();
    expect(loaded.draft).toBeNull();
    expect(loaded.publications).toEqual([]);
  });

  it("skips superseded packages when choosing a draft", async () => {
    const { loader } = loaderFor((url) => {
      if (url.endsWith("/packages")) {
        return [
          { id: "pkg-old", kind: "delivery", state: "superseded", revision: 1, version: 2 },
          { id: "pkg-new", kind: "delivery", state: "draft", revision: 1, version: 3 },
        ];
      }
      if (url.includes("/work-orders")) return { workOrders: [] };
      if (url.includes("/publications")) return [];
      if (url.includes("/documents")) return [];
      if (url.includes("/verification-profile")) return 404;
      return {};
    });
    const loaded = await loader.load();
    expect(loaded.draft?.id).toBe("pkg-new");
  });

  it("only treats a document with an approved revision as approved", async () => {
    const { loader } = loaderFor((url) => {
      if (url.endsWith("/packages")) return [];
      if (url.includes("/work-orders")) return { workOrders: [] };
      if (url.includes("/documents")) {
        return [
          { id: "doc-a", kind: "requirement", approvedRev: 2, approvedSha256: SHA_A },
          { id: "doc-b", kind: "plan", approvedRev: null },
        ];
      }
      if (url.includes("/verification-profile")) return 404;
      return {};
    });
    const loaded = await loader.load();
    expect(loaded.approvedDocuments.map((document) => document.documentId)).toEqual(["doc-a"]);
  });

  it("needs both ids up front", () => {
    expect(() => createPackageEditorLoader({ projectId: "", featureId: "f" })).toThrow(/projectId/);
    expect(() => createPackageEditorLoader({ projectId: "p", featureId: "" })).toThrow(/featureId/);
  });

  it("turns a 404 into a forbidden failure", async () => {
    const { loader } = loaderFor(() => 404);
    await expect(loader.load()).rejects.toMatchObject({ kind: "forbidden" });
  });
});

// --- 8. the transport and its command key --------------------------------

describe("the publish transport", () => {
  it("posts the command key and the pilot when there is one", async () => {
    let body: Record<string, unknown> = {};
    const transport = createPublishTransport({
      projectId: "proj-1",
      fetch: (async (_url: string, init: RequestInit) => {
        body = JSON.parse(String(init.body)) as Record<string, unknown>;
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify({ packageId: "pkg-1", revision: 2, sha256: SHA_A, readyIds: [], reused: false }),
        } as unknown as Response;
      }) as unknown as typeof globalThis.fetch,
    });
    const response = await transport.publish({
      packageId: "pkg-1",
      commandKey: "k-1",
      pilot: { caseMaintainer: "alice", ruleChangeApprover: "bob" },
    });
    expect(body.commandKey).toBe("k-1");
    expect(body.pilot).toEqual({ caseMaintainer: "alice", ruleChangeApprover: "bob" });
    expect(response.revision).toBe(2);
  });

  it("omits the pilot for kinds that do not need one", async () => {
    let body: Record<string, unknown> = {};
    const transport = createPublishTransport({
      projectId: "proj-1",
      fetch: (async (_url: string, init: RequestInit) => {
        body = JSON.parse(String(init.body)) as Record<string, unknown>;
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify({ packageId: "pkg-1", revision: 1, sha256: SHA_A }),
        } as unknown as Response;
      }) as unknown as typeof globalThis.fetch,
    });
    await transport.publish({ packageId: "pkg-1", commandKey: "k-1" });
    expect("pilot" in body).toBe(false);
  });

  it("surfaces a not-ready refusal with its details", async () => {
    const transport = createPublishTransport({
      projectId: "proj-1",
      fetch: (async () =>
        ({
          ok: false,
          status: 409,
          headers: { get: () => null },
          text: async () =>
            JSON.stringify({ code: "DEPENDENCY_NOT_READY", message: "缺少文档", details: { missing: ["plan"] } }),
        }) as unknown as Response) as unknown as typeof globalThis.fetch,
    });
    await expect(transport.publish({ packageId: "pkg-1", commandKey: "k" })).rejects.toMatchObject({
      code: "DEPENDENCY_NOT_READY",
      details: { missing: ["plan"] },
    });
  });

  it("mints a fresh key each time it is asked", () => {
    const first = mintCommandKey();
    const second = mintCommandKey();
    expect(first).not.toBe(second);
    expect(first.startsWith("pkg-")).toBe(true);
  });
});

// --- 9. the page ---------------------------------------------------------

describe("the package editor page", () => {
  it("shows the frozen document count and the work-order count", async () => {
    await ready(createElement(PackageEditorRoute, { featureId: "feat-1", loader: fakeLoader(data()), transport: fakeTransport() }));
    expect(screen.getByTestId("package-editor-preview-orders")).toHaveTextContent("1");
    expect(screen.getByTestId("package-editor-preview-documents")).toHaveTextContent("2");
    expect(screen.getByTestId("package-editor-preview-kind")).toHaveTextContent("交付任务包");
  });

  it("shows the blocker and disables publishing when the plan is not approved", async () => {
    await ready(
      createElement(PackageEditorRoute, {
        featureId: "feat-1",
        loader: fakeLoader(data({ approvedDocuments: [REQUIREMENT] })),
        transport: fakeTransport(),
      }),
    );
    expect(screen.getByTestId("package-editor-blockers")).toHaveTextContent("实施方案");
    expect(screen.getByTestId("package-editor-publish")).toBeDisabled();
  });

  it("enables publishing once nothing blocks", async () => {
    await ready(createElement(PackageEditorRoute, { featureId: "feat-1", loader: fakeLoader(data()), transport: fakeTransport() }));
    expect(screen.getByTestId("package-editor-preview-clear")).toBeInTheDocument();
    expect(screen.getByTestId("package-editor-publish")).toBeEnabled();
  });

  it("publishes once and shows the revision the server wrote", async () => {
    const transport = fakeTransport();
    await ready(createElement(PackageEditorRoute, { featureId: "feat-1", loader: fakeLoader(data()), transport }));
    await userEvent.click(screen.getByTestId("package-editor-publish"));
    await waitFor(() => expect(screen.getByTestId("package-editor-published")).toBeInTheDocument());
    expect(screen.getByTestId("package-editor-published")).toHaveTextContent("r1");
    expect(transport.calls).toHaveLength(1);
  });

  it("does not publish twice when the button is pressed twice", async () => {
    const transport = fakeTransport();
    await ready(createElement(PackageEditorRoute, { featureId: "feat-1", loader: fakeLoader(data()), transport }));
    const button = screen.getByTestId("package-editor-publish");
    await userEvent.dblClick(button);
    await waitFor(() => expect(transport.calls).toHaveLength(1));
    // Give the component a tick to settle: a second call would land by now.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(transport.calls).toHaveLength(1);
  });

  it("reuses one command key across a retry of the same intent", async () => {
    let attempt = 0;
    const calls: string[] = [];
    const transport: PublishTransport = {
      async publish(request) {
        calls.push(request.commandKey);
        attempt += 1;
        if (attempt === 1) {
          throw new ApiRequestError({ code: "INTERNAL", status: 503, kind: "server", message: "挂了", retryable: true });
        }
        return { packageId: "pkg-1", revision: 1, sha256: SHA_A, readyIds: [], reused: true };
      },
    };
    await ready(createElement(PackageEditorRoute, { featureId: "feat-1", loader: fakeLoader(data()), transport }));
    await userEvent.click(screen.getByTestId("package-editor-publish"));
    await waitFor(() => expect(screen.getByTestId("package-editor-publish-error")).toBeInTheDocument());
    await userEvent.click(screen.getByTestId("package-editor-publish-again"));
    await waitFor(() => expect(screen.getByTestId("package-editor-published")).toBeInTheDocument());
    expect(calls).toHaveLength(2);
    expect(calls[0]).toBe(calls[1]);
  });

  it("uses a new key once the selection changes after a publish", async () => {
    const payload = data({
      candidates: [candidate({ workOrderId: "wo-1" }), candidate({ workOrderId: "wo-2", key: "WO-002", number: 2 })],
    });
    const transport = fakeTransport();
    await ready(createElement(PackageEditorRoute, { featureId: "feat-1", loader: fakeLoader(payload), transport }));
    await userEvent.click(screen.getByTestId("package-editor-publish"));
    await waitFor(() => expect(transport.calls).toHaveLength(1));

    await userEvent.click(screen.getByTestId("package-editor-candidate-wo-2"));
    await waitFor(() => expect(screen.getByTestId("package-editor-preview-orders")).toHaveTextContent("2"));

    // A different selection is a different publication, and it is allowed even
    // though the previous one already succeeded.
    await userEvent.click(screen.getByTestId("package-editor-publish"));
    await waitFor(() => expect(transport.calls).toHaveLength(2));
    expect(transport.calls[0]!.commandKey).not.toBe(transport.calls[1]!.commandKey);
  });

  it("says a replayed submission already published", async () => {
    const transport = fakeTransport({ packageId: "pkg-1", revision: 4, sha256: SHA_A, readyIds: [], reused: true });
    await ready(createElement(PackageEditorRoute, { featureId: "feat-1", loader: fakeLoader(data()), transport }));
    await userEvent.click(screen.getByTestId("package-editor-publish"));
    await waitFor(() => expect(screen.getByTestId("package-editor-published")).toBeInTheDocument());
    expect(screen.getByTestId("package-editor-published")).toHaveTextContent("已发布过 r4");
  });

  it("shows the not-ready refusal with the missing documents named", async () => {
    const transport: PublishTransport = {
      async publish() {
        throw new ApiRequestError({
          code: "DEPENDENCY_NOT_READY",
          status: 409,
          kind: "conflict",
          message: "该功能没有已批准的需求文档，规划任务包不能发布",
          details: { missing: ["requirement"] },
          retryable: false,
        });
      },
    };
    await ready(
      createElement(PackageEditorRoute, {
        featureId: "feat-1",
        loader: fakeLoader(data()),
        transport,
      }),
    );
    await userEvent.click(screen.getByTestId("package-editor-publish"));
    await waitFor(() => expect(screen.getByTestId("package-editor-publish-error")).toBeInTheDocument());
    expect(screen.getByTestId("package-editor-publish-error-missing")).toHaveTextContent("需求文档");
    expect(screen.queryByTestId("package-editor-publish-again")).toBeNull();
  });

  it("keeps earlier revisions visible while preparing the next one", async () => {
    const payload = data({
      publications: [
        { id: "p2", packageId: "pkg-1", revision: 2, sha256: SHA_B, publishedBy: "bob", publishedAt: "t2", orderCount: 2, documentCount: 2, readyCount: 0 },
        { id: "p1", packageId: "pkg-1", revision: 1, sha256: SHA_A, publishedBy: "alice", publishedAt: "t1", orderCount: 1, documentCount: 2, readyCount: 0 },
      ],
    });
    await ready(createElement(PackageEditorRoute, { featureId: "feat-1", loader: fakeLoader(payload), transport: fakeTransport() }));
    expect(screen.getByTestId("package-editor-history-2")).toHaveTextContent("r2");
    expect(screen.getByTestId("package-editor-history-1")).toHaveTextContent("r1");
    expect(screen.getByTestId("package-editor-publish")).toBeEnabled();
  });

  it("says when nothing has been published yet", async () => {
    await ready(createElement(PackageEditorRoute, { featureId: "feat-1", loader: fakeLoader(data()), transport: fakeTransport() }));
    expect(screen.getByTestId("package-editor-history-empty")).toBeInTheDocument();
  });

  it("shows the pilot fields for a change package with no draft yet", async () => {
    await ready(
      createElement(PackageEditorRoute, {
        featureId: "feat-1",
        loader: fakeLoader(data({ draft: null, candidates: [candidate()] })),
        transport: fakeTransport(),
        initialKind: "change",
      }),
    );
    expect(screen.getByTestId("package-editor-pilot")).toBeInTheDocument();
  });

  it("hides the pilot fields for a delivery package", async () => {
    await ready(createElement(PackageEditorRoute, { featureId: "feat-1", loader: fakeLoader(data()), transport: fakeTransport() }));
    expect(screen.queryByTestId("package-editor-pilot")).toBeNull();
  });

  it("blocks a change package until both pilot roles are filled", async () => {
    const changeData = data({
      draft: { id: "pkg-1", projectId: "proj-1", featureId: "feat-1", kind: "change", state: "draft", revision: 0, version: 1, items: [candidate()] },
    });
    await ready(createElement(PackageEditorRoute, { featureId: "feat-1", loader: fakeLoader(changeData), transport: fakeTransport() }));
    expect(screen.getByTestId("package-editor-publish")).toBeDisabled();
    await userEvent.type(screen.getByTestId("package-editor-pilot-maintainer"), "alice");
    await userEvent.type(screen.getByTestId("package-editor-pilot-approver"), "bob");
    await waitFor(() => expect(screen.getByTestId("package-editor-publish")).toBeEnabled());
  });

  it("selects and deselects a work order", async () => {
    const payload = data({ candidates: [candidate({ workOrderId: "wo-1" }), candidate({ workOrderId: "wo-2", key: "WO-002", number: 2 })] });
    payload.draft!.items = [];
    await ready(createElement(PackageEditorRoute, { featureId: "feat-1", loader: fakeLoader(payload), transport: fakeTransport() }));
    expect(screen.getByTestId("package-editor-publish")).toBeDisabled();
    await userEvent.click(screen.getByTestId("package-editor-candidate-wo-1"));
    await waitFor(() => expect(screen.getByTestId("package-editor-preview-orders")).toHaveTextContent("1"));
    await userEvent.click(screen.getByTestId("package-editor-candidate-wo-1"));
    await waitFor(() => expect(screen.getByTestId("package-editor-preview-orders")).toHaveTextContent("0"));
  });

  it("says there is no draft instead of offering a publish button that would fail", async () => {
    await ready(
      createElement(PackageEditorRoute, {
        featureId: "feat-1",
        loader: fakeLoader(data({ draft: null, publications: [] })),
        transport: fakeTransport(),
      }),
    );
    expect(screen.getByTestId("package-editor-kind")).toHaveTextContent("还没有任务包草稿");
    expect(screen.getByTestId("package-editor-publish")).toHaveTextContent("需要先创建草稿");
    expect(screen.getByTestId("package-editor-publish")).toBeDisabled();
  });

  it("lists which types the kind accepts when there are no candidates", async () => {
    await ready(
      createElement(PackageEditorRoute, {
        featureId: "feat-1",
        loader: fakeLoader(data({ candidates: [], draft: { ...data().draft!, items: [] } })),
        transport: fakeTransport(),
      }),
    );
    expect(screen.getByTestId("package-editor-no-candidates")).toHaveTextContent("development");
  });

  it("shows a load failure with a retry only when it is retryable", async () => {
    const loader: PackageEditorLoader = {
      async load() {
        throw new ApiRequestError({ code: "INTERNAL", status: 503, kind: "server", message: "挂了", retryable: true });
      },
    };
    renderEditor(createElement(PackageEditorRoute, { featureId: "feat-1", loader, transport: fakeTransport() }));
    await waitFor(() => expect(screen.getByTestId("package-editor-error")).toBeInTheDocument());
    expect(screen.getByTestId("package-editor-retry")).toBeInTheDocument();
  });

  it("says the session expired rather than showing an empty editor", async () => {
    const loader: PackageEditorLoader = {
      async load() {
        throw new ApiRequestError({ code: "UNAUTHENTICATED", status: 401, kind: "unauthenticated", message: "x", retryable: false });
      },
    };
    renderEditor(createElement(PackageEditorRoute, { featureId: "feat-1", loader, transport: fakeTransport() }));
    await waitFor(() => expect(screen.getByTestId("package-editor-error")).toHaveTextContent("登录已失效"));
  });

  it("shows a loading state before the draft arrives", () => {
    const loader: PackageEditorLoader = { load: () => new Promise(() => {}) };
    renderEditor(createElement(PackageEditorRoute, { featureId: "feat-1", loader, transport: fakeTransport() }));
    expect(screen.getByTestId("package-editor-loading")).toBeInTheDocument();
  });

  it("refetches the history after a successful publish", async () => {
    const loader = fakeLoader(data());
    const transport = fakeTransport();
    await ready(createElement(PackageEditorRoute, { featureId: "feat-1", loader, transport }));
    expect(loader.calls).toBe(1);
    await userEvent.click(screen.getByTestId("package-editor-publish"));
    await waitFor(() => expect(loader.calls).toBe(2));
  });

  it("tells the shell about a publish so it can refresh the board", async () => {
    const onPublished = vi.fn();
    const transport = fakeTransport();
    await ready(createElement(PackageEditorRoute, { featureId: "feat-1", loader: fakeLoader(data()), transport, onPublished }));
    await userEvent.click(screen.getByTestId("package-editor-publish"));
    await waitFor(() => expect(onPublished).toHaveBeenCalledTimes(1));
    expect(onPublished.mock.calls[0]![0]).toMatchObject({ revision: 1 });
  });

  it("builds a shell route at /features/:featureId/packages", () => {
    const route = createPackageEditorRoute({ featureId: "feat-1", loader: fakeLoader(data()), transport: fakeTransport() });
    expect(route.path).toBe("/features/:featureId/packages");
    expect(route.label).toBeUndefined();
  });

  it("lets the caller override the path", () => {
    const route = createPackageEditorRoute({
      featureId: "feat-1",
      loader: fakeLoader(data()),
      transport: fakeTransport(),
      path: "/f/:featureId/publish",
    });
    expect(route.path).toBe("/f/:featureId/publish");
  });
});

describe("query key", () => {
  it("is scoped by feature", () => {
    expect(PACKAGE_EDITOR_QUERY_KEY).toContain("packages");
    expect(PACKAGE_EDITOR_QUERY_KEY).toContain("editor");
  });
});
