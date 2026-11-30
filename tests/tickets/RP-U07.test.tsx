// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { createElement } from "react";

import {
  DOCUMENT_KIND_LABELS,
  FEATURE_DETAIL_QUERY_KEY,
  FEATURE_SECTION_ORDER,
  FEATURE_SECTION_TITLES,
  classifyFeatureDetailFailure,
  createFeatureDetailLoader,
  createFeatureDetailRoute,
  describeDocument,
  documentPath,
  FeatureDetailRoute,
  featureSections,
  initialSection,
  kindLabel,
  nextSectionKey,
  normalizeFeatureDetail,
  sectionDomId,
  visibleSections,
  type FeatureDetail,
  type FeatureDetailLoader,
  type FeatureDocumentRef,
  type FeatureSectionKey,
} from "@rotaryphone/web/features/feature-detail";
import { ApiRequestError } from "@rotaryphone/web/http";

afterEach(() => {
  cleanup();
});

function ref(overrides: Partial<FeatureDocumentRef> = {}): FeatureDocumentRef {
  return {
    documentId: "d-req",
    kind: "requirement",
    title: "接管需求",
    revision: 2,
    sha256: "a".repeat(64),
    status: "approved",
    ...overrides,
  };
}

function detail(overrides: Partial<FeatureDetail> = {}): FeatureDetail {
  return {
    feature: {
      id: "f-1",
      key: "FEAT-042",
      number: 42,
      title: "功能页显示未开发项的排期",
      summary: "从功能页看到排期与文档",
      ownerId: "alice",
      milestoneId: "m-1",
      parentId: null,
      version: 3,
    },
    requirement: ref(),
    plan: ref({ documentId: "d-plan", kind: "plan", title: "实施方案", revision: 2 }),
    acceptanceReport: null,
    approvedDocuments: [
      ref(),
      ref({ documentId: "d-plan", kind: "plan", title: "实施方案", revision: 2 }),
    ],
    parent: null,
    children: [],
    eventWatermark: "77",
    ...overrides,
  };
}

function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
}

function renderDetail(props: {
  loader: FeatureDetailLoader;
  slots?: Partial<Record<FeatureSectionKey, React.ReactNode>>;
  workOrderIds?: readonly string[];
  canSeeDrafts?: boolean;
  initialSectionKey?: FeatureSectionKey;
  ownerLabel?: string;
  milestoneLabel?: string | null;
}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } } });
  const result = render(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(
        MemoryRouter,
        { initialEntries: ["/features/f-1"] },
        createElement(FeatureDetailRoute, { featureId: "f-1", queryClient: qc, ...props }),
      ),
    ),
  );
  return { ...result, queryClient: qc };
}

describe("documentPath / describeDocument", () => {
  it("pins the link to the approved revision", () => {
    expect(documentPath("d-1", 2)).toBe("/documents/d-1?rev=2");
    expect(documentPath("d/1", 2)).toBe("/documents/d%2F1?rev=2");
  });

  it("tells a reader which revision is signed", () => {
    const view = describeDocument(ref({ revision: 2 }), { canSeeDrafts: false });
    expect(view.badge).toBe("已批准 v2");
    expect(view.revisionLabel).toBe("v2");
    expect(view.href).toBe("/documents/d-req?rev=2");
    expect(view.showDraftHint).toBe(false);
  });

  it("tells a contributor that the document has moved on since approval", () => {
    const view = describeDocument(ref({ status: "draft" }), { canSeeDrafts: true });
    expect(view.showDraftHint).toBe(true);
    expect(view.badge).toBe("已批准 v2 · 有更新的草稿");
  });

  it("never leaks a draft hint to a reader, whatever the status says", () => {
    const view = describeDocument(ref({ status: "draft" }), { canSeeDrafts: false });
    expect(view.showDraftHint).toBe(false);
    expect(view.badge).not.toContain("草稿");
  });

  it("labels a known kind in Chinese and falls back to the raw kind", () => {
    expect(kindLabel("requirement")).toBe(DOCUMENT_KIND_LABELS.requirement);
    expect(kindLabel("adr")).toBe("adr");
  });
});

describe("featureSections", () => {
  const empty = { canSeeDrafts: false };

  it("returns every section in the declared order", () => {
    expect(featureSections(detail(), empty).map((section) => section.key)).toEqual([...FEATURE_SECTION_ORDER]);
  });

  it("shows requirements and an empty plan state when only the requirement is approved", () => {
    const sections = featureSections(detail({ plan: null, approvedDocuments: [ref()] }), empty);
    const implementation = sections.find((section) => section.key === "implementation");

    expect(implementation?.empty).toBe(true);
    expect(implementation?.emptyReason).toContain("实施方案还没有批准");
    // The requirement is still reachable from the documents section: the pair
    // "requirement present, plan absent" is the honest early state.
    expect(sections.find((section) => section.key === "documents")?.documents).toHaveLength(1);
  });

  it("says to start with the requirement when neither exists", () => {
    const sections = featureSections(
      detail({ requirement: null, plan: null, approvedDocuments: [] }),
      empty,
    );
    expect(sections.find((section) => section.key === "implementation")?.emptyReason).toContain("先确认要解决什么问题");
  });

  it("hides the implementation slot when there is no approved plan", () => {
    const sections = featureSections(detail({ plan: null }), {
      canSeeDrafts: false,
      slots: { implementation: createElement("p", null, "卡片") },
    });
    expect(sections.find((section) => section.key === "implementation")?.slot).toBeNull();
  });

  it("renders the implementation slot once the plan is approved", () => {
    const sections = featureSections(detail(), {
      canSeeDrafts: false,
      slots: { implementation: createElement("p", null, "卡片") },
    });
    const implementation = sections.find((section) => section.key === "implementation");
    expect(implementation?.empty).toBe(false);
    expect(implementation?.slot).not.toBeNull();
  });

  it("says plainly when this build has no schedule panel", () => {
    const sections = featureSections(detail(), empty);
    const schedule = sections.find((section) => section.key === "schedule");
    expect(schedule?.empty).toBe(true);
    expect(schedule?.emptyReason).toContain("没有装配排期面板");
  });

  it("marks the schedule section empty until its slot is supplied", () => {
    const withSlot = featureSections(detail(), {
      canSeeDrafts: false,
      slots: { schedule: createElement("p", null, "排期") },
    });
    expect(withSlot.find((section) => section.key === "schedule")?.empty).toBe(false);
  });

  it("lists the work orders it was given and no others", () => {
    const sections = featureSections(detail(), { canSeeDrafts: false, workOrderIds: ["w-1", "w-2"] });
    const orders = sections.find((section) => section.key === "work-orders");
    expect(orders?.workOrderIds).toEqual(["w-1", "w-2"]);
    expect(orders?.empty).toBe(false);
  });

  it("tells a reader there is nothing approved without inviting a draft", () => {
    const sections = featureSections(detail({ approvedDocuments: [] }), { canSeeDrafts: false });
    expect(sections.find((section) => section.key === "documents")?.emptyReason).not.toContain("草稿");
  });

  it("tells a contributor what to do next", () => {
    const sections = featureSections(detail({ approvedDocuments: [] }), { canSeeDrafts: true });
    expect(sections.find((section) => section.key === "documents")?.emptyReason).toContain("草稿");
  });
});

describe("visibleSections / initialSection", () => {
  it("opens on the first non-empty section", () => {
    const sections = featureSections(detail({ approvedDocuments: [], plan: null }), { canSeeDrafts: false, workOrderIds: ["w-1"] });
    expect(initialSection(sections)).toBe("work-orders");
    expect(visibleSections(sections).map((section) => section.key)).toEqual(["work-orders"]);
  });

  it("falls back to the first declared section when everything is empty", () => {
    const sections = featureSections(detail({ approvedDocuments: [], plan: null }), { canSeeDrafts: false });
    expect(initialSection(sections)).toBe(FEATURE_SECTION_ORDER[0]);
  });
});

describe("nextSectionKey", () => {
  const sections = featureSections(detail(), { canSeeDrafts: false });

  it("wraps forward and backward", () => {
    expect(nextSectionKey("documents", -1, sections)).toBe("work-orders");
    expect(nextSectionKey("work-orders", 1, sections)).toBe("documents");
  });

  it("returns the current key for an empty list rather than throwing", () => {
    expect(nextSectionKey("documents", 1, [])).toBe("documents");
  });

  it("gives stable DOM ids", () => {
    expect(sectionDomId("schedule", "panel")).toBe("feature-schedule-panel");
    expect(FEATURE_SECTION_TITLES.schedule).toBe("排期");
  });
});

describe("normalizeFeatureDetail", () => {
  it("reads the payload", () => {
    const parsed = normalizeFeatureDetail({
      feature: { id: "f-1", key: "FEAT-001", number: 1, title: "T", summary: "S", ownerId: "a", milestoneId: null, version: 1 },
      approvedDocuments: [ref()],
      parent: null,
      children: [],
      eventWatermark: "9",
    });
    expect(parsed.feature.title).toBe("T");
    expect(parsed.approvedDocuments).toHaveLength(1);
    expect(parsed.eventWatermark).toBe("9");
  });

  it("throws when there is no feature at all", () => {
    expect(() => normalizeFeatureDetail({})).toThrow(TypeError);
    expect(() => normalizeFeatureDetail(null)).toThrow(TypeError);
    expect(() => normalizeFeatureDetail({ feature: {} })).toThrow(TypeError);
  });

  it("drops a document with no revision, because an unpinned link would drift", () => {
    const parsed = normalizeFeatureDetail({
      feature: { id: "f-1" },
      approvedDocuments: [ref(), { documentId: "d-x", kind: "plan", title: "X", status: "approved" }],
    });
    expect(parsed.approvedDocuments.map((entry) => entry.documentId)).toEqual(["d-req"]);
  });

  it("orders documents requirement-first regardless of arrival order", () => {
    const parsed = normalizeFeatureDetail({
      feature: { id: "f-1" },
      approvedDocuments: [
        ref({ documentId: "d-acc", kind: "acceptance_report" }),
        ref({ documentId: "d-p", kind: "plan" }),
        ref({ documentId: "d-r", kind: "requirement" }),
      ],
    });
    expect(parsed.approvedDocuments.map((entry) => entry.kind)).toEqual(["requirement", "plan", "acceptance_report"]);
  });

  it("deduplicates a document that arrives twice", () => {
    const parsed = normalizeFeatureDetail({
      feature: { id: "f-1" },
      approvedDocuments: [ref(), ref()],
    });
    expect(parsed.approvedDocuments).toHaveLength(1);
  });

  it("keeps an unknown document kind rather than dropping the row", () => {
    const parsed = normalizeFeatureDetail({
      feature: { id: "f-1" },
      approvedDocuments: [ref({ kind: "adr", documentId: "d-adr" })],
    });
    expect(parsed.approvedDocuments[0]?.kind).toBe("adr");
  });

  it("derives the key from the number when the server omitted it", () => {
    const parsed = normalizeFeatureDetail({ feature: { id: "f-1", number: 7 } });
    expect(parsed.feature.key).toBe("FEAT-7");
    expect(parsed.feature.title).toBe("FEAT-7");
  });
});

describe("createFeatureDetailLoader", () => {
  it("needs both ids", () => {
    expect(() => createFeatureDetailLoader({ projectId: "", featureId: "f-1" })).toThrow(TypeError);
    expect(() => createFeatureDetailLoader({ projectId: "p-1", featureId: " " })).toThrow(TypeError);
  });

  it("calls the project-scoped endpoint", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(detail()));
    const loader = createFeatureDetailLoader({ projectId: "p-1", featureId: "f-1", fetch: fetchMock });
    await loader();
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(url).toBe("/api/v1/projects/p-1/features/f-1");
  });

  it("sends the bearer token when present", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(detail()));
    const loader = createFeatureDetailLoader({
      projectId: "p-1",
      featureId: "f-1",
      fetch: fetchMock,
      getAccessToken: () => "t-9",
    });
    await loader();
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer t-9");
  });

  it("treats 404 as not-visible rather than as a different error", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ code: "NOT_FOUND" }, { status: 404 }));
    const loader = createFeatureDetailLoader({ projectId: "p-1", featureId: "f-1", fetch: fetchMock });
    await expect(loader()).rejects.toMatchObject({ status: 404, kind: "forbidden", retryable: false });
  });

  it("marks a 5xx retryable", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ code: "INTERNAL" }, { status: 503 }));
    const loader = createFeatureDetailLoader({ projectId: "p-1", featureId: "f-1", fetch: fetchMock });
    await expect(loader()).rejects.toMatchObject({ kind: "server", retryable: true });
  });
});

describe("classifyFeatureDetailFailure", () => {
  const err = (kind: "unauthenticated" | "forbidden" | "not-found" | "network" | "server", status = 500) =>
    new ApiRequestError({ code: "INTERNAL", status, kind, message: "x", retryable: kind === "server" });

  it("distinguishes signed-out from not-visible", () => {
    expect(classifyFeatureDetailFailure(err("unauthenticated", 401)).kind).toBe("signed-out");
    expect(classifyFeatureDetailFailure(err("forbidden", 403)).kind).toBe("not-visible");
    expect(classifyFeatureDetailFailure(err("not-found", 404)).kind).toBe("not-visible");
  });

  it("does not reveal whether a 404 means missing or hidden", () => {
    const missing = classifyFeatureDetailFailure(err("not-found", 404)).message;
    const hidden = classifyFeatureDetailFailure(err("forbidden", 403)).message;
    expect(missing).toBe(hidden);
  });

  it("offers a retry only where one can help", () => {
    expect(classifyFeatureDetailFailure(err("network", 0)).retryable).toBe(true);
    expect(classifyFeatureDetailFailure(err("server", 500)).retryable).toBe(true);
    expect(classifyFeatureDetailFailure(err("not-found", 404)).retryable).toBe(false);
  });

  it("survives a non-API error", () => {
    expect(classifyFeatureDetailFailure(new Error("boom")).kind).toBe("unknown");
  });
});

describe("FeatureDetailRoute", () => {
  const loader = (data: FeatureDetail): FeatureDetailLoader => async () => data;

  it("shows the requirement and an empty plan state when there is no plan", async () => {
    renderDetail({ loader: loader(detail({ plan: null, approvedDocuments: [ref()] })), initialSectionKey: "documents" });

    expect(await screen.findByTestId("feature-detail-title")).toHaveTextContent("功能页显示未开发项的排期");
    expect(screen.getByTestId("feature-document-requirement")).toHaveAttribute("href", "/documents/d-req?rev=2");
    await userEvent.click(screen.getByTestId("feature-tab-implementation"));
    expect(await screen.findByTestId("feature-empty-implementation")).toHaveTextContent("实施方案还没有批准");
  });

  it("says to start from the requirement when neither the requirement nor the plan exists", async () => {
    renderDetail({
      loader: loader(detail({ requirement: null, plan: null, approvedDocuments: [] })),
      initialSectionKey: "implementation",
    });
    expect(await screen.findByTestId("feature-empty-implementation")).toHaveTextContent("先确认要解决什么问题");
  });

  it("renders the approved revision badge for a reader", async () => {
    renderDetail({ loader: loader(detail()), initialSectionKey: "documents", canSeeDrafts: false });
    expect(await screen.findByTestId("feature-document-badge-requirement")).toHaveTextContent("已批准 v2");
    expect(screen.getByTestId("feature-document-badge-requirement")).not.toHaveTextContent("草稿");
  });

  it("shows a contributor that an approved document has moved on", async () => {
    renderDetail({
      loader: loader(detail({ approvedDocuments: [ref({ status: "draft" })], requirement: ref({ status: "draft" }) })),
      initialSectionKey: "documents",
      canSeeDrafts: true,
    });
    expect(await screen.findByTestId("feature-document-badge-requirement")).toHaveTextContent("有更新的草稿");
  });

  it("never links a reader to the working copy", async () => {
    renderDetail({
      loader: loader(detail({ approvedDocuments: [ref({ status: "draft" })], requirement: ref({ status: "draft" }) })),
      initialSectionKey: "documents",
      canSeeDrafts: false,
    });
    const link = await screen.findByTestId("feature-document-requirement");
    expect(link).toHaveAttribute("href", "/documents/d-req?rev=2");
    expect(link.getAttribute("href")).not.toContain("draft");
  });

  it("opens on the first section that has something in it", async () => {
    renderDetail({
      loader: loader(detail({ approvedDocuments: [], plan: null, requirement: null })),
      workOrderIds: ["w-1"],
    });
    await screen.findByTestId("feature-detail-title");
    expect(screen.getByTestId("feature-panel-work-orders")).toBeInTheDocument();
    expect(screen.getByTestId("feature-tab-work-orders")).toHaveAttribute("aria-selected", "true");
  });

  it("renders a supplied slot inside its section", async () => {
    renderDetail({
      loader: loader(detail()),
      initialSectionKey: "schedule",
      slots: { schedule: createElement("p", { "data-testid": "stub-schedule" }, "基线 D12–D14") },
    });
    expect(await screen.findByTestId("feature-slot-schedule")).toHaveTextContent("基线 D12–D14");
  });

  it("explains an absent schedule panel instead of showing a blank", async () => {
    renderDetail({ loader: loader(detail()), initialSectionKey: "schedule" });
    expect(await screen.findByTestId("feature-empty-schedule")).toHaveTextContent("没有装配排期面板");
  });

  it("moves between sections with the arrow keys", async () => {
    renderDetail({ loader: loader(detail()), initialSectionKey: "documents" });
    const tab = await screen.findByTestId("feature-tab-documents");
    tab.focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(screen.getByTestId("feature-panel-implementation")).toBeInTheDocument();
    await userEvent.keyboard("{ArrowLeft}");
    expect(screen.getByTestId("feature-panel-documents")).toBeInTheDocument();
  });

  it("keeps exactly one tabbable tab", async () => {
    renderDetail({ loader: loader(detail()), initialSectionKey: "documents" });
    await screen.findByTestId("feature-detail-title");
    const tabs = screen.getAllByRole("tab");
    expect(tabs.filter((tab) => tab.getAttribute("tabindex") === "0")).toHaveLength(1);
  });

  it("returns focus to the newly selected tab", async () => {
    renderDetail({ loader: loader(detail()), initialSectionKey: "documents" });
    await userEvent.click(await screen.findByTestId("feature-tab-work-orders"));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("feature-tab-work-orders")));
  });

  it("shows the failure panel and retries", async () => {
    let attempt = 0;
    const flaky: FeatureDetailLoader = async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new ApiRequestError({ code: "INTERNAL", status: 500, kind: "server", message: "x", retryable: true });
      }
      return detail();
    };
    renderDetail({ loader: flaky });
    expect(await screen.findByTestId("feature-detail-error")).toHaveTextContent("功能详情加载失败");
    await userEvent.click(screen.getByTestId("feature-detail-retry"));
    expect(await screen.findByTestId("feature-detail-title")).toBeInTheDocument();
  });

  it("does not offer a retry for a hidden feature", async () => {
    const loader404: FeatureDetailLoader = async () => {
      throw new ApiRequestError({ code: "NOT_FOUND", status: 404, kind: "forbidden", message: "x", retryable: false });
    };
    renderDetail({ loader: loader404 });
    expect(await screen.findByTestId("feature-detail-error")).toHaveTextContent("看不到它");
    expect(screen.queryByTestId("feature-detail-retry")).not.toBeInTheDocument();
  });

  it("shows the loading state while the read is in flight", () => {
    const pending: FeatureDetailLoader = () => new Promise(() => undefined);
    renderDetail({ loader: pending });
    expect(screen.getByTestId("feature-detail-loading")).toBeInTheDocument();
  });

  it("lists work orders without inventing any", async () => {
    renderDetail({ loader: loader(detail()), workOrderIds: ["w-1", "w-2"], initialSectionKey: "work-orders" });
    const list = await screen.findByTestId("feature-work-orders");
    expect(within(list).getAllByRole("link")).toHaveLength(2);
    expect(within(list).getByText("w-1")).toHaveAttribute("href", "/work-orders/w-1");
  });

  it("links to parent and children by id", async () => {
    renderDetail({
      loader: loader(
        detail({
          parent: { id: "f-0", key: "FEAT-001", title: "上游" },
          children: [{ id: "f-2", key: "FEAT-003", title: "下游" }],
        }),
      ),
    });
    expect(await screen.findByTestId("feature-detail-parent")).toHaveTextContent("FEAT-001 上游");
    expect(screen.getByTestId("feature-detail-children")).toHaveTextContent("FEAT-003 下游");
  });

  it("uses the supplied owner and milestone labels", async () => {
    renderDetail({ loader: loader(detail()), ownerLabel: "Alice", milestoneLabel: "第一期" });
    expect(await screen.findByTestId("feature-detail-owner")).toHaveTextContent("Alice");
    expect(screen.getByTestId("feature-detail-milestone")).toHaveTextContent("第一期");
  });

  it("says 未排期 rather than leaking a null milestone", async () => {
    renderDetail({ loader: loader(detail()) });
    expect(await screen.findByTestId("feature-detail-milestone")).toHaveTextContent("未排期");
  });

  it("caches under the key the SSE hook will invalidate", async () => {
    const { queryClient } = renderDetail({ loader: loader(detail()) });
    await screen.findByTestId("feature-detail-title");
    const keys = queryClient.getQueryCache().getAll().map((entry) => entry.queryKey);
    expect(keys).toContainEqual([...FEATURE_DETAIL_QUERY_KEY, "f-1"]);
  });

  it("does not fetch while disabled", async () => {
    const spy = vi.fn(async () => detail());
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          MemoryRouter,
          null,
          createElement(FeatureDetailRoute, { featureId: "f-1", loader: spy, enabled: false }),
        ),
      ),
    );
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("createFeatureDetailRoute", () => {
  it("mounts at a feature-scoped path without a menu entry", () => {
    const route = createFeatureDetailRoute({ loader: async () => detail() });
    expect(route.path).toBe("/features/:featureId");
    expect(route.label).toBeUndefined();
    expect(route.element).toBeTruthy();
  });

  it("lets the wiring ticket choose the path and feature", () => {
    const route = createFeatureDetailRoute({ loader: async () => detail(), path: "/p/:projectId/features/:id", label: "功能详情", featureId: "f-9" });
    expect(route.path).toBe("/p/:projectId/features/:id");
    expect(route.label).toBe("功能详情");
  });
});
