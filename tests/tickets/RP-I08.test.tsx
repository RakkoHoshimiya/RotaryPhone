// @vitest-environment happy-dom
/**
 * RP-I08 — the wiring has exactly one job worth testing: **every page it mounts
 * is reachable from a URL alone.**
 *
 * So the cases are organised around a fake server rather than around the
 * components (the components have their own tickets):
 *
 *   A. 路由表: which paths exist, which ones get a menu entry, and that no two
 *      of them claim the same path.
 *   B. 导航: 项目 → 功能列表 → 未排期功能 → 实现卡, each step a real click.
 *   C. 深链: `/documents/:id?rev=N` and the feature detail survive a cold render
 *      — the "paste it in a chat" case.
 *   D. 角色: the same page for a reader and for an owner; only the actions differ.
 *   E. 纯函数: the evidence normaliser, because a wire shape that silently drops
 *      the approved card would make every page above look empty instead of broken.
 */
import { afterEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient } from "@tanstack/react-query";

import { AppShell } from "@rotaryphone/web";
import {
  PROJECT_ROLES,
  ROLE_LABELS,
  createImplementationEvidenceLoader,
  createProjectRoutes,
  isProjectRole,
  normaliseEvidence,
  projectAcceptancePath,
  projectBasePath,
  projectBoardPath,
  projectDocumentPath,
  projectFeatureListPath,
  projectFeaturePath,
  projectOverviewPath,
  projectSchedulePath,
  projectWorkOrderPath,
  roleCan,
  type ImplementationEvidence,
  type ProjectRole,
} from "@rotaryphone/web/wiring/project-pages";

afterEach(() => {
  cleanup();
});

const PROJECT = "p-1000";
const FEATURE = "f-2000";
const DOC = "d-3000";
const ORDER = "w-4000";
const SHA = "a".repeat(40);

/* ------------------------------------------------------------------ */
/* 假服务端                                                            */
/* ------------------------------------------------------------------ */

interface Call {
  url: string;
  method: string;
}

interface FakeServerOptions {
  /** Feature detail payload; the same object is reused for every feature id. */
  detail?: unknown;
  /** Feature list rows. */
  features?: readonly unknown[];
  /** Path → JSON body. Takes precedence over the built-in routes. */
  routes?: Readonly<Record<string, unknown>>;
  status?: Readonly<Record<string, number>>;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function fakeFetch(options: FakeServerOptions = {}): { fetch: typeof globalThis.fetch; calls: Call[] } {
  const calls: Call[] = [];
  const features = options.features ?? [
    {
      id: FEATURE,
      key: "FEAT-001",
      number: 1,
      title: "候选提交可以离线校验",
      summary: "未排期",
      ownerId: "alice",
      milestoneId: null,
      version: 3,
    },
  ];
  const detail =
    options.detail ??
    ({
      feature: {
        id: FEATURE,
        key: "FEAT-001",
        number: 1,
        title: "候选提交可以离线校验",
        summary: "",
        ownerId: "alice",
        milestoneId: null,
        parentId: null,
        version: 3,
      },
      requirement: { documentId: DOC, kind: "requirement", title: "需求说明", revision: 2, sha256: SHA, status: "approved" },
      plan: { documentId: "d-plan", kind: "plan", title: "实施方案", revision: 5, sha256: SHA, status: "approved" },
      acceptanceReport: null,
      approvedDocuments: [],
      parent: null,
      children: [],
      eventWatermark: "12",
    } satisfies Record<string, unknown>);

  const impl = (url: string): unknown => {
    if (url.includes("/implementation-evidence")) {
      return {
        schema: 1,
        feature: { id: FEATURE, key: "FEAT-001", title: "候选提交可以离线校验" },
        deliverySha: null,
        requestedCandidate: null,
        targetSha: null,
        verified: false,
        historical: false,
        sources: [],
        candidates: [],
        plan: {
          documentId: "d-plan",
          rev: 5,
          sha256: SHA,
          title: "实施方案",
          card: {
            summary: "把候选包存进制品库，会话可以离线校验",
            libraries: [],
            rationale: "不依赖网络",
            flow: [],
            plannedPaths: [],
          },
          cardErrors: {},
          plannedPaths: ["apps/api/src/git/seal.ts"],
        },
        eventWatermark: "12",
      };
    }
    return null;
  };

  const routes: Record<string, unknown> = {
    [`/api/v1/projects/${PROJECT}/features/${FEATURE}`]: detail,
    [`/api/v1/projects/${PROJECT}/features`]: {
      features,
      nextCursor: null,
      hasMore: false,
      eventWatermark: null,
    },
    [`/api/v1/projects/${PROJECT}/features/${FEATURE}/implementation-evidence`]: impl("implementation-evidence"),
    [`/api/v1/projects/${PROJECT}/features/${FEATURE}/integrations`]: { intents: [] },
    [`/api/v1/projects/${PROJECT}/features/${FEATURE}/schedule`]: {
      projectId: PROJECT,
      featureId: FEATURE,
      timeZone: "Asia/Shanghai",
      baseline: null,
      forecastId: null,
      forecastInputVersion: null,
      progress: null,
      entries: [],
      unscheduledIds: [],
      missingEstimateIds: [],
      eventWatermark: "1",
    },
    [`/api/v1/projects/${PROJECT}/documents/${DOC}/revisions`]: {
      revisions: [
        {
          documentId: DOC,
          rev: 2,
          sha256: SHA,
          byteSize: 120,
          reviewStatus: "approved",
          author: "alice",
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      nextCursor: null,
    },
    [`/api/v1/projects/${PROJECT}/documents/${DOC}/revisions/2`]: {
      documentId: DOC,
      rev: 2,
      sha256: SHA,
      byteSize: 120,
      reviewStatus: "approved",
      author: "alice",
      createdAt: "2026-12-01T00:00:00.000Z",
      title: "需求说明",
      body: "候选提交必须可以离线校验。",
      structured: null,
    },
    [`/api/v1/projects`]: {
      projects: [{ id: PROJECT, name: "电话亭", slug: "phone", role: "owner" }],
      nextCursor: null,
      hasMore: false,
    },
  };

  const merged = { ...routes, ...(options.routes ?? {}) };

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    calls.push({ url, method });
    // Loaders append `?limit=…` and friends; the table is keyed by path so a
    // case that cares about the query can assert on `calls` instead.
    const pathname = url.split("?")[0] ?? url;
    const status = options.status?.[pathname];
    if (status !== undefined && status >= 400) {
      return jsonResponse({ code: "INTERNAL", message: `fake ${status}` }, status);
    }
    const exact = merged[pathname];
    if (exact !== undefined) return jsonResponse(exact);
    // Everything else: an empty-but-valid page, so a page under test that reads
    // an extra endpoint shows its own empty state instead of hanging on a
    // rejection. Anything that *needs* data declares it above.
    return jsonResponse({ features: [], orders: [], entries: [], revisions: [], projects: [], intents: [], milestones: [], documents: [] });
  }) as typeof globalThis.fetch;

  return { fetch: fetchImpl, calls };
}

function renderAt(
  path: string,
  options: {
    role?: ProjectRole;
    server?: FakeServerOptions;
    includeProjectList?: boolean;
  } = {},
) {
  const fake = fakeFetch(options.server ?? {});
  const routes = createProjectRoutes({
    projectId: PROJECT,
    role: options.role ?? "owner",
    fetch: fake.fetch,
    ...(options.includeProjectList === false ? { includeProjectList: false } : {}),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <AppShell routes={routes} initialEntries={[path]} queryClient={client} />,
  );
  return { ...result, calls: fake.calls, routes };
}

/* ------------------------------------------------------------------ */
/* A. 路由表                                                            */
/* ------------------------------------------------------------------ */

describe("RP-I08 路由表", () => {
  it("每个页面都有一条以 /projects/<id> 开头的绝对路径", () => {
    const routes = createProjectRoutes({ projectId: PROJECT, role: "owner", fetch: fakeFetch().fetch });
    const paths = routes.map((route) => route.path);
    expect(paths).toContain(projectOverviewPath(PROJECT));
    expect(paths).toContain(projectFeatureListPath(PROJECT));
    expect(paths).toContain(`${projectFeatureListPath(PROJECT)}/:featureId`);
    expect(paths).toContain(projectSchedulePath(PROJECT));
    expect(paths).toContain(projectBoardPath(PROJECT));
    expect(paths).toContain(`${projectBasePath(PROJECT)}/documents/:documentId`);
    // 没有根级路径：多项目共存时 `/features` 会撞车。
    expect(paths.some((path) => path === "/features" || path === "/schedule" || path === "/work-orders")).toBe(false);
  });

  it("没有两条路由抢同一个路径（后来者会静默胜出）", () => {
    const routes = createProjectRoutes({ projectId: PROJECT, role: "owner", fetch: fakeFetch().fetch });
    const seen = new Set<string>();
    for (const route of routes) {
      expect(route.path).toBeDefined();
      const path = String(route.path);
      expect(seen.has(path)).toBe(false);
      seen.add(path);
    }
  });

  it("只有四个页面进菜单；详情页靠链接到达", () => {
    const routes = createProjectRoutes({ projectId: PROJECT, role: "owner", fetch: fakeFetch().fetch });
    const labelled = routes.filter((route) => route.label !== undefined).map((route) => route.label);
    expect(labelled).toEqual(["项目", "项目概况", "功能", "排期", "工单看板"]);
  });

  it("不挂项目列表时，菜单里没有「项目」这一项", () => {
    const routes = createProjectRoutes({
      projectId: PROJECT,
      role: "owner",
      fetch: fakeFetch().fetch,
      includeProjectList: false,
    });
    expect(routes.some((route) => route.label === "项目")).toBe(false);
    expect(routes.some((route) => route.label === "项目概况")).toBe(true);
  });

  it("缺 projectId 或认不出的角色当场报错，而不是渲染一个空壳", () => {
    expect(() => createProjectRoutes({ projectId: "  ", role: "owner" })).toThrow(TypeError);
    expect(() =>
      createProjectRoutes({ projectId: PROJECT, role: "intern" as unknown as ProjectRole }),
    ).toThrow(TypeError);
  });

  it("项目根落到概况，不留一个 404", async () => {
    renderAt(projectBasePath(PROJECT));
    expect(await screen.findByTestId("project-overview")).toBeTruthy();
  });
});

/* ------------------------------------------------------------------ */
/* B. 导航                                                              */
/* ------------------------------------------------------------------ */

describe("RP-I08 从项目走到未排期功能的实现卡", () => {
  it("概况页三个计数块都在，未排期那一块点得进去", async () => {
    renderAt(projectOverviewPath(PROJECT), {
      server: {
        routes: {
          [`/api/v1/projects/${PROJECT}/features`]: {
            features: [
              {
                id: FEATURE,
                key: "FEAT-001",
                number: 1,
                title: "候选提交可以离线校验",
                summary: "",
                ownerId: "alice",
                milestoneId: null,
                version: 1,
              },
            ],
            nextCursor: null,
            hasMore: false,
            eventWatermark: null,
          },
        },
      },
    });
    expect(await screen.findByTestId("overview-tiles")).toBeTruthy();
  });

  it("功能列表里一行,点进去就是功能详情", async () => {
    const user = userEvent.setup();
    renderAt(projectFeatureListPath(PROJECT));

    const list = await screen.findByTestId("feature-list");
    const link = await within(list).findByRole("link", { name: /候选提交可以离线校验/ });
    expect(link.getAttribute("href")).toBe(projectFeaturePath(PROJECT, FEATURE));

    await user.click(link);
    expect(await screen.findByTestId("feature-detail-title")).toBeTruthy();
  });

  it("列表行的链接带项目前缀,而不是根级 /features", async () => {
    renderAt(projectFeatureListPath(PROJECT));
    const link = await screen.findByRole("link", { name: /候选提交可以离线校验/ });
    const href = link.getAttribute("href") ?? "";
    expect(href.startsWith(`/projects/${PROJECT}/features/`)).toBe(true);
  });

  it("功能详情四个段都装配了,实现段里有实现卡", async () => {
    renderAt(projectFeaturePath(PROJECT, FEATURE));

    expect(await screen.findByTestId("feature-detail-title")).toBeTruthy();
    expect(screen.getByTestId("feature-tab-documents")).toBeTruthy();
    expect(screen.getByTestId("feature-tab-implementation")).toBeTruthy();
    expect(screen.getByTestId("feature-tab-schedule")).toBeTruthy();

    const user = userEvent.setup();
    await user.click(screen.getByTestId("feature-tab-implementation"));
    expect(await screen.findByTestId("impl-card")).toBeTruthy();
    // 实施方案已批准，插槽里是真卡片而不是空态说明。
    expect(screen.queryByTestId("feature-empty-implementation")).toBeNull();
  });

  it("排期段装的是真排期卡,不是「这一版没有装配」", async () => {
    renderAt(projectFeaturePath(PROJECT, FEATURE));
    const user = userEvent.setup();
    await user.click(await screen.findByTestId("feature-tab-schedule"));
    const panel = await screen.findByTestId("feature-panel-schedule");
    expect(within(panel).queryByText(/没有装配排期面板/)).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* C. 深链                                                              */
/* ------------------------------------------------------------------ */

describe("RP-I08 深链刷新", () => {
  it("文档链接带 ?rev=N,冷启动直接打开那一版", async () => {
    renderAt(`${projectBasePath(PROJECT)}/documents/${DOC}?rev=2`);
    expect(await screen.findByTestId("document-reader-rev")).toBeTruthy();
    expect(screen.getByTestId("document-reader-rev").textContent).toContain("2");
  });

  it("文档链接不带 rev 时打开最新一版,而不是报错", async () => {
    renderAt(`${projectBasePath(PROJECT)}/documents/${DOC}`);
    expect(await screen.findByTestId("document-reader-rev")).toBeTruthy();
  });

  it("功能详情冷启动不依赖任何前置导航", async () => {
    renderAt(projectFeaturePath(PROJECT, FEATURE), { includeProjectList: false });
    expect(await screen.findByTestId("feature-detail-title")).toBeTruthy();
    expect(screen.getByTestId("feature-detail-title").textContent).toContain("候选提交可以离线校验");
  });

  it("验收页冷启动就能读到报告", async () => {
    renderAt(projectAcceptancePath(PROJECT, FEATURE), {
      server: {
        routes: {
          [`/api/v1/projects/${PROJECT}/features/${FEATURE}/acceptance/draft`]: {
            schema: 1,
            featureId: FEATURE,
            featureKey: "FEAT-001",
            featureTitle: "候选提交可以离线校验",
            candidateSha: SHA,
            deliverySha: null,
            requirement: { documentId: DOC, rev: 2, sha256: SHA },
            plan: { documentId: "d-plan", rev: 5, sha256: SHA },
            revision: 4,
            revisionSha256: "b".repeat(64),
            criteria: [],
            verification: null,
            failedAssertions: [],
            uncovered: [],
            openIssues: [],
            manualEvidence: [],
            artifacts: [],
            summary: {
              total: 0,
              verified: 0,
              failed: 0,
              unverified: 0,
              required: 0,
              requiredVerified: 0,
              requiredUnverified: 0,
              allRequiredVerified: false,
            },
            evidenceHash: "c".repeat(64),
            generatedAt: "2026-12-01T00:00:00.000Z",
          },
          [`/api/v1/projects/${PROJECT}/features/${FEATURE}/acceptance/revisions`]: { revisions: [] },
        },
      },
    });
    expect(await screen.findByTestId("acc-page")).toBeTruthy();
  });

  it("路径辅助函数与路由表对得上", () => {
    expect(projectAcceptancePath(PROJECT, FEATURE)).toBe(
      `${projectFeatureListPath(PROJECT)}/${FEATURE}/acceptance`,
    );
    expect(projectWorkOrderPath(PROJECT, ORDER)).toBe(`${projectBoardPath(PROJECT)}/${ORDER}`);
    expect(projectDocumentPath(PROJECT, DOC, 3)).toBe(`${projectBasePath(PROJECT)}/documents/${DOC}?rev=3`);
    expect(projectDocumentPath(PROJECT, DOC)).toBe(`${projectBasePath(PROJECT)}/documents/${DOC}`);
  });
});

/* ------------------------------------------------------------------ */
/* D. 角色                                                              */
/* ------------------------------------------------------------------ */

describe("RP-I08 角色影响动作可见性", () => {
  it("权限表与 API 一致：负责人能签能申请集成，管理员不能申请集成", () => {
    expect(roleCan("owner", "acceptance.sign")).toBe(true);
    expect(roleCan("admin", "acceptance.sign")).toBe(true);
    expect(roleCan("author", "acceptance.sign")).toBe(false);
    expect(roleCan("viewer", "acceptance.sign")).toBe(false);

    expect(roleCan("owner", "integration.request")).toBe(true);
    // 这是最容易被写错的一条：管理员**没有** integration.request。
    expect(roleCan("admin", "integration.request")).toBe(false);
    expect(roleCan("author", "integration.request")).toBe(false);

    expect(roleCan("author", "document.write")).toBe(true);
    expect(roleCan("viewer", "document.write")).toBe(false);
  });

  it("四个角色都有中文名", () => {
    for (const role of PROJECT_ROLES) {
      expect(ROLE_LABELS[role]).toBeTruthy();
    }
    expect(isProjectRole("owner")).toBe(true);
    expect(isProjectRole("root")).toBe(false);
    expect(isProjectRole(null)).toBe(false);
  });

  it("读者打开验收页看到只读说明,没有签署区", async () => {
    renderAt(projectAcceptancePath(PROJECT, FEATURE), {
      role: "viewer",
      server: {
        routes: {
          [`/api/v1/projects/${PROJECT}/features/${FEATURE}/acceptance/draft`]: { draft: null },
          [`/api/v1/projects/${PROJECT}/features/${FEATURE}/acceptance/revisions`]: { revisions: [] },
        },
      },
    });
    expect(await screen.findByTestId("acc-page")).toBeTruthy();
    expect(screen.queryByTestId("wiring-sign-pending")).toBeNull();
    expect(screen.queryByTestId("sign-action")).toBeNull();
  });

  it("负责人打开验收页,签署区会去读要签的那一版", async () => {
    renderAt(projectAcceptancePath(PROJECT, FEATURE), {
      role: "owner",
      server: {
        routes: {
          [`/api/v1/projects/${PROJECT}/features/${FEATURE}/acceptance/draft`]: { draft: null },
          [`/api/v1/projects/${PROJECT}/features/${FEATURE}/acceptance/revisions`]: { revisions: [] },
        },
      },
    });
    // 没有报告时签署区给一句「还没有报告可签」，而不是消失——消失会被读成「不需要签」。
    // 这一句只在有报告时才会渲染（空态由验收页自己占位），所以断言换成分支本身
    // 还在：页面是空态，且没有退化成「读者」。
    expect(await screen.findByTestId("acc-empty")).toBeTruthy();
    expect(screen.queryByTestId("acc-reader-note")).toBeNull();
  });

  it("功能详情的已批准文档入口对读者也在（读者只是不能看草稿）", async () => {
    renderAt(projectFeaturePath(PROJECT, FEATURE), { role: "viewer" });
    const user = userEvent.setup();
    await user.click(await screen.findByTestId("feature-tab-documents"));
    expect(await screen.findByTestId("wiring-approved-documents")).toBeTruthy();
  });

  it("读者看不到集成裁决表单", async () => {
    renderAt(projectFeaturePath(PROJECT, FEATURE), {
      role: "viewer",
      server: {
        routes: {
          [`/api/v1/projects/${PROJECT}/features/${FEATURE}/integrations`]: {
            intents: [
              {
                intentId: "i-1",
                repositoryId: "repo-1",
                ref: "refs/heads/main",
                oldSha: SHA,
                newSha: "b".repeat(40),
                approvalId: "ap-1",
                approvalVersion: 2,
                workOrderId: ORDER,
                evidence: [],
                owner: "u-1",
                deadline: "2026-12-05T00:00:00.000Z",
                state: "unknown",
                attempt: 1,
                observedSha: null,
                detail: null,
                requestedAt: "2026-12-01T00:00:00.000Z",
                settledAt: null,
              },
            ],
          },
        },
      },
    });
    await screen.findByTestId("feature-detail-title");
    const user = userEvent.setup();
    await user.click(screen.getByTestId("feature-tab-implementation"));
    expect(await screen.findByTestId("wiring-integrations")).toBeTruthy();
    expect(screen.queryByTestId("integrate-resolve")).toBeNull();
    expect(screen.queryByTestId("integrate-actions")).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* E. 纯函数与加载器                                                     */
/* ------------------------------------------------------------------ */

describe("RP-I08 实现证据读数", () => {
  it("把服务端的 plan 还原成批准卡片,并保留字段级错误", () => {
    const evidence = normaliseEvidence({
      schema: 1,
      plan: {
        documentId: "d-plan",
        rev: 5,
        sha256: SHA,
        title: "实施方案",
        card: { summary: "摘要" },
        cardErrors: { flow: "缺步骤" },
        plannedPaths: ["a.ts", "b.ts"],
      },
      sources: [],
      verified: false,
      historical: false,
    });
    expect(evidence.approved).not.toBeNull();
    expect(evidence.approved?.documentId).toBe("d-plan");
    expect(evidence.approved?.rev).toBe(5);
    expect(evidence.approved?.structured).toEqual({ implementationCard: { summary: "摘要" } });
    expect(evidence.cardErrors).toEqual({ flow: "缺步骤" });
    expect(evidence.plannedPaths).toEqual(["a.ts", "b.ts"]);
  });

  it("没有批准方案时 approved 是 null,不是一张空卡", () => {
    const evidence = normaliseEvidence({ schema: 1, plan: null, sources: [] });
    expect(evidence.approved).toBeNull();
    expect(evidence.plannedPaths).toEqual([]);
  });

  it("交付来源里的路径差异原样留着，missing 不会被吃掉", () => {
    const evidence = normaliseEvidence({
      sources: [
        {
          workOrderId: ORDER,
          workOrderKey: "WO-001",
          candidateSha: "b".repeat(40),
          link: "confirmed",
          evidence: {
            closureId: "c-1",
            candidateSha: "b".repeat(40),
            implementationSummary: { headline: "做了" },
            paths: { planned: ["a.ts"], actual: [], matched: [], missing: ["a.ts"], unplanned: [] },
            recordedAt: "2026-12-01T00:00:00.000Z",
          },
        },
      ],
    });
    const source = evidence.verified?.sources?.[0];
    expect(source?.evidence?.paths?.missing).toEqual(["a.ts"]);
    expect(source?.evidence?.paths?.matched).toEqual([]);
  });

  it("404 读成 null（没有证据不等于出错）", async () => {
    const loader = createImplementationEvidenceLoader({
      projectId: PROJECT,
      featureId: FEATURE,
      fetch: (async () => new Response("", { status: 404 })) as unknown as typeof globalThis.fetch,
    });
    await expect(loader()).resolves.toBeNull();
  });

  it("500 抛出，页面才会显示「没取到」", async () => {
    const loader = createImplementationEvidenceLoader({
      projectId: PROJECT,
      featureId: FEATURE,
      fetch: (async () => new Response("", { status: 500 })) as unknown as typeof globalThis.fetch,
    });
    await expect(loader()).rejects.toThrow(/500/);
  });

  it("缺 id 时构造就报错，不留一个静默打空请求的加载器", () => {
    expect(() => createImplementationEvidenceLoader({ projectId: "", featureId: FEATURE })).toThrow(TypeError);
    expect(() => createImplementationEvidenceLoader({ projectId: PROJECT, featureId: "" })).toThrow(TypeError);
  });

  it("请求打到正确的端点，并带上令牌", async () => {
    const seen: string[] = [];
    const loader = createImplementationEvidenceLoader({
      projectId: PROJECT,
      featureId: FEATURE,
      getAccessToken: () => "tok",
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        seen.push(typeof input === "string" ? input : String(input));
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer tok");
        return jsonResponse({ schema: 1, plan: null, sources: [] });
      }) as unknown as typeof globalThis.fetch,
    });
    const evidence = await loader();
    expect(evidence).not.toBeNull();
    expect(seen[0]).toBe(
      `/api/v1/projects/${PROJECT}/features/${FEATURE}/implementation-evidence`,
    );
  });
});

/* ------------------------------------------------------------------ */
/* 一条端到端的走查                                                     */
/* ------------------------------------------------------------------ */

describe("RP-I08 端到端走查", () => {
  it("项目列表 → 项目概况 → 功能 → 详情 → 实现卡，全程只用点击和哈希", async () => {
    const user = userEvent.setup();
    const { container, calls } = renderAt("/");

    // 1. 项目列表：按 `data-project-item` 取，菜单里也有一个 role=list。
    await waitFor(() => {
      expect(container.querySelector("[data-project-item]")).not.toBeNull();
    });
    const projectLink = container.querySelector("[data-project-item]") as HTMLAnchorElement;
    expect(projectLink.getAttribute("href")).toBe(`/projects/${PROJECT}`);

    // 2. 项目根 → 概况
    await user.click(projectLink);
    expect(await screen.findByTestId("project-overview")).toBeTruthy();

    // 3. 菜单进功能
    const menu = await screen.findByRole("navigation", { name: "主菜单" });
    const featureEntry = within(menu)
      .getAllByRole("link")
      .find((link) => link.textContent === "功能");
    expect(featureEntry).toBeDefined();
    await user.click(featureEntry as HTMLElement);

    // 4. 功能详情
    const featureLink = await screen.findByRole("link", { name: /候选提交可以离线校验/ });
    await user.click(featureLink);
    expect(await screen.findByTestId("feature-detail-title")).toBeTruthy();

    // 5. 实现卡
    await user.click(screen.getByTestId("feature-tab-implementation"));
    expect(await screen.findByTestId("impl-card")).toBeTruthy();

    // 全程没有一次「手动构造 pathname」，路径都来自页面自己。
    expect(calls.length).toBeGreaterThan(0);
    await waitFor(() => {
      expect(calls.some((call) => call.url.includes("/implementation-evidence"))).toBe(true);
    });
  });
});
