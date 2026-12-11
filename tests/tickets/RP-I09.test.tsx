// @vitest-environment happy-dom
/**
 * RP-I09 — 工单与运行操作的页面装配。
 *
 * 这一单测的不是某个组件（它们各自有单），而是**装配**：同一张工单页在
 * 不同的 mode、不同的角色下挂出哪些动作，以及换一张单之后上一个单的状态
 * 有没有跟过去。
 *
 *   A. 路由表: 工单详情与实例目录各自有一条路径，且不与 I08 的表撞车。
 *   B. 动作可见性: 纯函数，把 mode × 角色 的整张表钉死。
 *   C. 人工单: 开始 / 记录进展 / 提交都在，派工与选实例都不在。
 *   D. Agent 单: 选实例与派工在，人工三件套不在。
 *   E. 不串单: 同一路由位置从人工单切到 Agent 单，人工表单必须消失——
 *      这是 `key={workOrderId}` 存在的唯一理由。
 *   F. 派工事实: 发布包两步读取，以及"没有发布包"时的事实形状。
 *   G. 路由表去重: 重复路径当场抛错，而不是让后来者安静失效。
 */
import { afterEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import { QueryClientProvider } from "@tanstack/react-query";

import { AppShell } from "@rotaryphone/web";
import { PROJECT_ROLES } from "@rotaryphone/web/wiring/project-pages";
import {
  actionVisibility,
  cancelFactsOf,
  createClosuresLoader,
  createDispatchFactsLoader,
  createProgressHistoryLoader,
  createPageContext,
  createWorkOrderRoutes,
  WorkOrderActions,
  dispatchFactsFrom,
  isManualOrder,
  latestRunOf,
  liveRunOf,
  orderLinksFor,
  retryFactsOf,
  reviewableTypeOf,
  roleHolds,
  workOrderDetailPath,
  harnessCatalogPath,
  type WorkOrderPagesOptions,
} from "@rotaryphone/web/wiring/work-order-pages";
import {
  DuplicateRouteError,
  breadcrumbFor,
  createAppRoutes,
  landingPath,
  mergeRoutes,
} from "@rotaryphone/web/wiring/routes";
import { readBootstrap, BootstrapError } from "@rotaryphone/web/main";

afterEach(() => {
  cleanup();
});

const PROJECT = "8c9e4f62-1d3a-4b7e-9f21-6a5d2c8b0e41";
const MANUAL_ORDER = "w-manual-1";
const AGENT_ORDER = "w-agent-1";
const SHA = "a".repeat(40);

/* ------------------------------------------------------------------ */
/* 假服务端                                                            */
/* ------------------------------------------------------------------ */

interface Call {
  url: string;
  method: string;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function orderDetail(overrides: Record<string, unknown> & { workOrderId: string }): Record<string, unknown> {
  return {
    projectId: PROJECT,
    key: "WO-001",
    number: 1,
    title: "把候选包存进制品库",
    type: "development",
    mode: "agent",
    state: "ready",
    featureId: null,
    version: 1,
    publishedRevision: 2,
    approvedTaskText: { heading: "任务说明", key: "WO-001", title: "把候选包存进制品库", type: "development" },
    latestProgress: { heading: "最新进度", present: false, stage: "unknown", stageLabel: "进行中", source: "unknown", stale: false },
    closure: {
      heading: "结单记录",
      present: false,
      decision: "pending",
      decisionLabel: "待审核",
      openIssues: [],
      missing: [],
      artifacts: [],
      note: "还没有结单。",
    },
    bodyMarkdown: "",
    eventHighWatermark: "7",
    ...overrides,
  };
}

interface FakeOptions {
  /** 工单号 → 详情。默认两条：一条人工单、一条 Agent 单。 */
  orders?: Readonly<Record<string, Record<string, unknown>>>;
  /** 包里放哪几单；`null` 表示没有任何发布包。 */
  packageOrders?: readonly string[] | null;
  /** 额外的 path → body 覆盖。 */
  routes?: Readonly<Record<string, unknown>>;
}

function fakeFetch(options: FakeOptions = {}): { fetch: typeof globalThis.fetch; calls: Call[] } {
  const calls: Call[] = [];
  const orders: Record<string, Record<string, unknown>> = {
    [MANUAL_ORDER]: orderDetail({
      workOrderId: MANUAL_ORDER,
      key: "WO-010",
      number: 10,
      mode: "manual",
      state: "ready",
    }),
    [AGENT_ORDER]: orderDetail({ workOrderId: AGENT_ORDER, key: "WO-020", number: 20, mode: "agent", state: "ready" }),
    ...(options.orders ?? {}),
  };
  const packageOrders = options.packageOrders === undefined ? [AGENT_ORDER] : options.packageOrders;

  const table: Record<string, unknown> = {
    // 工单详情 / 运行 / 报告 / 变更
    ...Object.fromEntries(
      Object.entries(orders).map(([id, body]) => [`/api/v1/projects/${PROJECT}/work-orders/${id}`, body]),
    ),
    ...Object.fromEntries(
      Object.entries(orders).map(([id]) => [
        `/api/v1/projects/${PROJECT}/work-orders/${id}/runs`,
        { workOrderId: id, runs: [], nextCursor: null, hasMore: false, eventWatermark: "1" },
      ]),
    ),
    ...Object.fromEntries(
      Object.entries(orders).map(([id]) => [`/api/v1/projects/${PROJECT}/work-orders/${id}/closures`, { closures: [] }]),
    ),
    ...Object.fromEntries(
      Object.entries(orders).map(([id]) => [
        `/api/v1/projects/${PROJECT}/work-orders/${id}/human-progress/history`,
        { entries: [] },
      ]),
    ),
    // 实例目录
    "/api/v1/harness/instances": {
      instances: [
        {
          id: "i-1",
          name: "codex-a",
          kind: "codex",
          enabled: true,
          revision: 1,
          configVersion: 3,
          config: { concurrency: 2, model: "gpt-5", reasoningEffort: null, executable: "codex", args: [], imageDigest: null, envRefs: [], credentialRef: null },
          capabilities: { "activity.stream": true },
          health: { status: "ready", reasonCode: null, probedAt: null, updatedAt: null, probeId: null, configVersion: 3, configHash: null },
        },
      ],
    },
    // 发布包列表
    [`/api/v1/projects/${PROJECT}/packages`]:
      packageOrders === null
        ? { packages: [], nextCursor: null, hasMore: false }
        : {
            packages: [
              {
                id: "pkg-1",
                projectId: PROJECT,
                featureId: "f-1",
                kind: "delivery",
                state: "published",
                revision: 2,
                version: 4,
                requiresApproval: true,
                items: packageOrders.map((id, ordinal) => ({ workOrderId: id, ordinal, key: `WO-0${ordinal}`, type: "development", title: "t" })),
                createdAt: "2026-12-01T00:00:00.000Z",
                updatedAt: "2026-12-01T00:00:00.000Z",
              },
            ],
            nextCursor: null,
            hasMore: false,
          },
    [`/api/v1/projects/${PROJECT}/packages/pkg-1/revisions/2`]: {
      projectId: PROJECT,
      packageId: "pkg-1",
      featureId: "f-1",
      kind: "delivery",
      revision: 2,
      sha256: SHA,
      policyVersion: 1,
      packageState: "published",
      packageVersion: 4,
      publishedBy: "alice",
      publishedAt: "2026-12-01T00:00:00.000Z",
      documents: [],
      verification: null,
      pilot: null,
      baselines: [{ repositoryId: "repo-1", repositoryName: "core", ref: "main", sha: SHA, observedAt: "2026-12-01T00:00:00.000Z" }],
      orders: (packageOrders ?? []).map((id) => ({
        workOrderId: id,
        number: 20,
        key: "WO-020",
        type: "development",
        title: "t",
        goal: "g",
        scope: "s",
        deliverables: [],
        criteria: [],
        inputs: [],
        mode: "agent",
        generation: 4,
        version: 1,
        state: "ready",
        publishedRevision: 2,
        notBefore: null,
        harness: { instanceId: "i-1", instanceName: "codex-a", kind: "codex", configVersion: 3, model: "gpt-5", reasoningEffort: null },
        dependencies: [],
        blockers: [],
        dispatchable: true,
      })),
      blockers: [],
      dispatchableIds: packageOrders ?? [],
      blockedIds: [],
    },
    ...(options.routes ?? {}),
  };

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, method: init?.method ?? "GET" });
    const pathname = url.split("?")[0] ?? url;
    const exact = table[pathname];
    if (exact !== undefined) return jsonResponse(exact);
    return jsonResponse({ features: [], orders: [], entries: [], revisions: [], projects: [], intents: [], milestones: [], documents: [], closures: [] });
  }) as typeof globalThis.fetch;

  return { fetch: fetchImpl, calls };
}

function renderOrder(
  workOrderId: string,
  options: { role?: WorkOrderPagesOptions["role"]; server?: FakeOptions } = {},
) {
  const fake = fakeFetch(options.server ?? {});
  const routes = createWorkOrderRoutes({
    projectId: PROJECT,
    role: options.role ?? "owner",
    fetch: fake.fetch,
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <AppShell
      routes={routes}
      initialEntries={[workOrderDetailPath(PROJECT, workOrderId)]}
      queryClient={client}
    />,
  );
  return { ...result, calls: fake.calls, routes };
}

/* ------------------------------------------------------------------ */
/* A. 路由表                                                            */
/* ------------------------------------------------------------------ */

describe("RP-I09 路由表", () => {
  it("工单详情与实例目录各有一条绝对路径", () => {
    const routes = createWorkOrderRoutes({ projectId: PROJECT, role: "owner", fetch: fakeFetch().fetch });
    const paths = routes.map((route) => String(route.path));
    expect(paths).toContain(`/projects/${PROJECT}/work-orders/:workOrderId`);
    expect(paths).toContain(harnessCatalogPath(PROJECT));
  });

  it("工单详情路径是项目看板下的一层，不是根级的 /work-orders", () => {
    expect(workOrderDetailPath(PROJECT, AGENT_ORDER)).toBe(`/projects/${PROJECT}/work-orders/${AGENT_ORDER}`);
    expect(workOrderDetailPath(PROJECT, AGENT_ORDER).startsWith("/work-orders")).toBe(false);
  });

  it("实例目录只有一条菜单项；详情不进菜单", () => {
    const routes = createWorkOrderRoutes({ projectId: PROJECT, role: "owner", fetch: fakeFetch().fetch });
    const labelled = routes.filter((route) => route.label !== undefined);
    expect(labelled.map((route) => route.label)).toEqual(["执行实例"]);
  });

  it("缺 projectId 当场报错", () => {
    expect(() => createWorkOrderRoutes({ projectId: "  ", role: "owner", fetch: fakeFetch().fetch })).toThrow(TypeError);
  });

  it("orderLinksFor 与两个路径函数一致", () => {
    const links = orderLinksFor(PROJECT, AGENT_ORDER);
    expect(links.detail).toBe(workOrderDetailPath(PROJECT, AGENT_ORDER));
    expect(links.board).toBe(`/projects/${PROJECT}/work-orders`);
  });
});

/* ------------------------------------------------------------------ */
/* B. 动作可见性                                                        */
/* ------------------------------------------------------------------ */

describe("RP-I09 动作可见性", () => {
  const manual = { mode: "manual", state: "ready" } as const;
  const agent = { mode: "agent", state: "ready" } as const;

  it("人工单上只有人工三件套，没有选实例与派工", () => {
    const view = actionVisibility("owner", manual);
    expect(view.humanStart).toBe(true);
    expect(view.humanProgress).toBe(true);
    expect(view.humanSubmit).toBe(true);
    expect(view.selectHarness).toBe(false);
    expect(view.dispatch).toBe(false);
  });

  it("Agent 单上有选实例与派工，没有人工三件套", () => {
    const view = actionVisibility("owner", agent);
    expect(view.selectHarness).toBe(true);
    expect(view.dispatch).toBe(true);
    expect(view.humanStart).toBe(false);
    expect(view.humanProgress).toBe(false);
    expect(view.humanSubmit).toBe(false);
  });

  it("读者没有派工、审核、人工操作；取消与重试也不给", () => {
    const view = actionVisibility("viewer", agent);
    expect(view.selectHarness).toBe(false);
    expect(view.dispatch).toBe(false);
    expect(view.review).toBe(false);
    expect(view.cancel).toBe(false);
    expect(view.retry).toBe(false);
  });

  it("作者能开工人工单但不能派工或审核", () => {
    const view = actionVisibility("author", manual);
    expect(view.humanStart).toBe(true);
    expect(view.dispatch).toBe(false);
    expect(view.review).toBe(false);
  });

  it("角色 × 权限的镜像表与服务端一致", () => {
    expect(roleHolds("owner", "workOrder.dispatch")).toBe(true);
    expect(roleHolds("admin", "workOrder.dispatch")).toBe(true);
    expect(roleHolds("author", "workOrder.dispatch")).toBe(false);
    expect(roleHolds("viewer", "workOrder.dispatch")).toBe(false);
    expect(roleHolds("author", "workOrder.human")).toBe(true);
    expect(roleHolds("viewer", "workOrder.human")).toBe(false);
    expect(roleHolds("admin", "workOrder.review")).toBe(true);
    expect(roleHolds("author", "workOrder.review")).toBe(false);
  });

  it("四个角色都认得，mode 判定只认 manual", () => {
    expect(PROJECT_ROLES).toEqual(["owner", "admin", "author", "viewer"]);
    expect(isManualOrder({ mode: "manual" })).toBe(true);
    expect(isManualOrder({ mode: "agent" })).toBe(false);
    expect(isManualOrder({ mode: "未来新增的" })).toBe(false);
  });

  it("认不出的工单类型按 development 处理", () => {
    expect(reviewableTypeOf("design")).toBe("design");
    expect(reviewableTypeOf("test")).toBe("test");
    expect(reviewableTypeOf("acceptance")).toBe("acceptance");
    expect(reviewableTypeOf("chore")).toBe("development");
  });
});

/* ------------------------------------------------------------------ */
/* C. 人工单                                                            */
/* ------------------------------------------------------------------ */

describe("RP-I09 人工单", () => {
  it("人工单页挂出开始、进度、提交三块", async () => {
    renderOrder(MANUAL_ORDER, { role: "owner" });
    await waitFor(() => expect(screen.getByTestId("wo-actions-slot")).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId("human-start")).toBeInTheDocument());
    expect(screen.getByTestId("human-progress")).toBeInTheDocument();
    expect(screen.getByTestId("human-submit")).toBeInTheDocument();
    expect(screen.queryByTestId("dispatch-action")).not.toBeInTheDocument();
    expect(screen.queryByTestId("harness-picker")).not.toBeInTheDocument();
  });

  it("读者打开人工单：只看到正文，没有任何人工动作", async () => {
    renderOrder(MANUAL_ORDER, { role: "viewer" });
    await waitFor(() => expect(screen.getByTestId("wo-actions-slot")).toBeInTheDocument());
    // 动作槽要等详情读回来才决定挂什么；这里等到它做出决定。
    await waitFor(() => expect(screen.queryByTestId("wo-actions-waiting")).not.toBeInTheDocument());
    expect(screen.queryByTestId("human-start")).not.toBeInTheDocument();
    expect(screen.queryByTestId("human-progress")).not.toBeInTheDocument();
    expect(screen.queryByTestId("human-submit")).not.toBeInTheDocument();
  });

  it("人工单不会去读发布包（读不到也用不上）", async () => {
    const { calls } = renderOrder(MANUAL_ORDER, { role: "owner" });
    await waitFor(() => expect(screen.getByTestId("human-start")).toBeInTheDocument());
    expect(calls.some((call) => call.url.includes("/packages"))).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* D. Agent 单                                                          */
/* ------------------------------------------------------------------ */

describe("RP-I09 Agent 单", () => {
  it("Agent 单页挂出选实例与派工", async () => {
    renderOrder(AGENT_ORDER, { role: "owner" });
    await waitFor(() => expect(screen.getByTestId("harness-picker")).toBeInTheDocument(), { timeout: 4000 });
    expect(screen.getByTestId("dispatch-action")).toBeInTheDocument();
    expect(screen.queryByTestId("human-start")).not.toBeInTheDocument();
    expect(screen.queryByTestId("human-progress")).not.toBeInTheDocument();
    expect(screen.queryByTestId("human-submit")).not.toBeInTheDocument();
  });

  it("作者打开 Agent 单：没有派工与选实例", async () => {
    renderOrder(AGENT_ORDER, { role: "author" });
    await waitFor(() => expect(screen.queryByTestId("wo-actions-waiting")).not.toBeInTheDocument());
    expect(screen.queryByTestId("dispatch-action")).not.toBeInTheDocument();
    expect(screen.queryByTestId("harness-picker")).not.toBeInTheDocument();
  });

  it("动作槽会去读发布包拿 generation，而不是拿详情里的 version 顶替", async () => {
    const { calls } = renderOrder(AGENT_ORDER, { role: "owner" });
    await waitFor(() => expect(screen.getByTestId("dispatch-action")).toBeInTheDocument(), { timeout: 4000 });
    const packages = calls.filter((call) => call.url.includes("/packages"));
    expect(packages.length).toBeGreaterThan(0);
    expect(packages.some((call) => call.url.includes("/revisions/"))).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* E. 不串单                                                            */
/* ------------------------------------------------------------------ */

describe("RP-I09 换单不串状态", () => {
  it("同一位置换单：key 变了就重挂载，人工表单不会跟到 Agent 单上", async () => {
    const fake = fakeFetch({});
    const ctx = createPageContext({ projectId: PROJECT, role: "owner", fetch: fake.fetch });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = (id: string) => (
      <QueryClientProvider client={client}>
        <WorkOrderActions key={id} ctx={ctx} workOrderId={id} />
      </QueryClientProvider>
    );

    const view = render(tree(MANUAL_ORDER));
    await waitFor(() => expect(screen.getByTestId("human-start")).toBeInTheDocument(), { timeout: 5000 });

    // 同一个容器的同一个位置，换一个 key：React 卸掉旧的、挂上新的。
    view.rerender(tree(AGENT_ORDER));
    await waitFor(() => expect(screen.queryByTestId("human-start")).not.toBeInTheDocument(), { timeout: 5000 });
    expect(screen.queryByTestId("human-progress")).not.toBeInTheDocument();
    expect(screen.queryByTestId("human-submit")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId("dispatch-action")).toBeInTheDocument(), { timeout: 5000 });
  });

  it("详情路由按 workOrderId 重建：两次渲染拿到的是两张单", async () => {
    const first = renderOrder(MANUAL_ORDER, { role: "owner" });
    await waitFor(() => expect(screen.getByTestId("human-start")).toBeInTheDocument(), { timeout: 4000 });
    first.unmount();
    renderOrder(AGENT_ORDER, { role: "owner" });
    await waitFor(() => expect(screen.getByTestId("dispatch-action")).toBeInTheDocument(), { timeout: 4000 });
    expect(screen.queryByTestId("human-start")).not.toBeInTheDocument();
  });
});

/* ------------------------------------------------------------------ */
/* F. 派工事实与两个 loader                                             */
/* ------------------------------------------------------------------ */

describe("RP-I09 派工事实", () => {
  it("有发布包时，generation 取包里的那个", async () => {
    const fake = fakeFetch({});
    const loader = createDispatchFactsLoader({ projectId: PROJECT, workOrderId: AGENT_ORDER, fetch: fake.fetch });
    const source = await loader();
    expect(source.packageRef?.packageId).toBe("pkg-1");
    expect(source.generation).toBe(4);

    const facts = dispatchFactsFrom(
      { workOrderId: AGENT_ORDER, key: "WO-020", state: "ready", version: 1 },
      source,
      null,
    );
    expect(facts.order.generation).toBe(4);
    expect(facts.order.version).toBe(1);
    expect(facts.baseline?.sha).toBe(SHA);
    expect(facts.instance?.instanceId).toBe("i-1");
    expect(facts.activeRun).toBeNull();
  });

  it("没有发布包时，包与实例都是 null，生成代次为 0", async () => {
    const fake = fakeFetch({ packageOrders: null });
    const loader = createDispatchFactsLoader({ projectId: PROJECT, workOrderId: AGENT_ORDER, fetch: fake.fetch });
    const source = await loader();
    expect(source.packageRef).toBeNull();
    const facts = dispatchFactsFrom(
      { workOrderId: AGENT_ORDER, key: "WO-020", state: "ready", version: 1 },
      source,
      null,
    );
    expect(facts.package).toBeNull();
    expect(facts.instance).toBeNull();
    expect(facts.baseline).toBeNull();
    expect(facts.order.generation).toBe(0);
  });

  it("有活动运行时把它带进事实里（派工该被挡住）", async () => {
    const fake = fakeFetch({});
    const source = await createDispatchFactsLoader({ projectId: PROJECT, workOrderId: AGENT_ORDER, fetch: fake.fetch })();
    const facts = dispatchFactsFrom(
      { workOrderId: AGENT_ORDER, key: "WO-020", state: "ready", version: 1 },
      source,
      { runId: "r-1", state: "running" },
    );
    expect(facts.activeRun).toEqual({ runId: "r-1", state: "running" });
  });

  it("缺 projectId 或 workOrderId 时构造就报错", () => {
    expect(() => createDispatchFactsLoader({ projectId: "", workOrderId: AGENT_ORDER })).toThrow(TypeError);
    expect(() => createDispatchFactsLoader({ projectId: PROJECT, workOrderId: "" })).toThrow(TypeError);
  });

  it("结单 loader 把 contentHash 当 evidenceHash 的来源", async () => {
    const fake = fakeFetch({
      routes: {
        [`/api/v1/projects/${PROJECT}/work-orders/${AGENT_ORDER}/closures`]: {
          closures: [{ id: "c-1", candidateSha: SHA, contentHash: "b".repeat(64), state: "review", recordedAt: "2026-12-01T00:00:00.000Z" }],
        },
      },
    });
    const rows = await createClosuresLoader({ projectId: PROJECT, workOrderId: AGENT_ORDER, fetch: fake.fetch })();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.contentHash).toBe("b".repeat(64));
  });

  it("进度历史 loader 读 entries 并保留 blockers", async () => {
    const fake = fakeFetch({
      routes: {
        [`/api/v1/projects/${PROJECT}/work-orders/${MANUAL_ORDER}/human-progress/history`]: {
          entries: [
            {
              id: "e-1",
              workOrderId: MANUAL_ORDER,
              seq: 1,
              summary: "先把仓库拉下来",
              blockers: ["等凭据"],
              nextStep: "跑测试",
              recordedBy: "alice",
              recordedAt: "2026-12-01T00:00:00.000Z",
              orderVersion: 2,
            },
          ],
        },
      },
    });
    const rows = await createProgressHistoryLoader({ projectId: PROJECT, workOrderId: MANUAL_ORDER, fetch: fake.fetch })();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.blockers).toEqual(["等凭据"]);
  });
});

/* ------------------------------------------------------------------ */
/* G. 纯函数与路由表去重                                                */
/* ------------------------------------------------------------------ */

describe("RP-I09 纯函数与整表", () => {
  const run = (overrides: Record<string, unknown> & { runId: string }) =>
    ({
      workOrderId: AGENT_ORDER,
      attempt: 1,
      state: "running",
      outcome: "in-flight",
      queueSeq: 1,
      enqueuedAt: "2026-12-01T00:00:00.000Z",
      enqueuedBy: "alice",
      publicationRevision: 2,
      instanceName: null,
      instanceKind: null,
      endedAt: null,
      stopRequestedAt: null,
      reportCount: 0,
      lastReportAt: null,
      activityCount: 0,
      lastActivityAt: null,
      closureAttempt: null,
      closureState: null,
      reconcileState: null,
      ...overrides,
    }) as never;

  it("liveRunOf 找得到在飞的运行；latestRunOf 只看第一条", () => {
    const done = run({ runId: "r-old", state: "done", outcome: "done" });
    const live = run({ runId: "r-new", state: "running" });
    expect(liveRunOf([done, live])?.runId).toBe("r-new");
    expect(latestRunOf([done, live])?.runId).toBe("r-old");
    expect(liveRunOf([done])).toBeNull();
  });

  it("取消事实带上最近一次运行的状态与停止请求时刻", () => {
    const facts = cancelFactsOf(
      { workOrderId: AGENT_ORDER, key: "WO-020", state: "running", version: 3, mode: "agent" } as never,
      run({ runId: "r-1", state: "running", stopRequestedAt: "2026-12-01T01:00:00.000Z" }),
    );
    expect(facts.order.version).toBe(3);
    expect(facts.run?.runId).toBe("r-1");
    expect(facts.run?.stopRequestedAt).toBe("2026-12-01T01:00:00.000Z");
  });

  it("重试事实带上尝试号与对账状态", () => {
    const facts = retryFactsOf(
      { workOrderId: AGENT_ORDER, key: "WO-020", state: "failed", version: 9, mode: "agent" } as never,
      run({ runId: "r-2", state: "lost", attempt: 2, reconcileState: "lost" }),
    );
    expect(facts.run?.attempt).toBe(2);
    expect(facts.run?.reconcileState).toBe("lost");
  });

  it("重试事实带上退出确认，否则失败工单永远重试不了", () => {
    // `retryPreconditions` 的条件是 `run.exitConfirmed !== true`。装配层不传这个
    // 字段时它是 undefined，于是**每一条**没被取消的失败/受阻工单都卡在
    // `exit-unconfirmed`：按钮可见、点了报错，重试功能整个不可用。
    const failedOrder = {
      workOrderId: AGENT_ORDER,
      key: "WO-021",
      state: "failed",
      version: 4,
      mode: "agent",
    } as never;

    // 正常结束的运行：退出已被证实，应当可重试。
    const confirmed = retryFactsOf(failedOrder, run({ runId: "r-a", state: "finished" }));
    expect(confirmed.run?.exitConfirmed).toBe(true);

    // 对账明确 held / lost：退出未证实，必须挡住。
    for (const reconcileState of ["held", "lost"]) {
      const unconfirmed = retryFactsOf(
        failedOrder,
        run({ runId: "r-b", state: "finished", reconcileState }),
      );
      expect(unconfirmed.run?.exitConfirmed, reconcileState).toBe(false);
    }
    // 运行自身状态是 lost，同样挡住。
    const lost = retryFactsOf(failedOrder, run({ runId: "r-c", state: "lost" }));
    expect(lost.run?.exitConfirmed).toBe(false);
  });

  it("mergeRoutes 对重复路径当场抛错，而不是让后来者安静失效", () => {
    const a = [{ path: "/x" }];
    const b = [{ path: "/x/" }];
    expect(() => mergeRoutes(a, b)).toThrow(DuplicateRouteError);
  });

  it("没有 path 的路由不参与去重", () => {
    expect(() => mergeRoutes([{ path: "/x" }, {}], [{ path: "/y" }])).not.toThrow();
  });

  it("createAppRoutes 拼出来的整表没有重复路径，且工单层确实接上了", () => {
    const routes = createAppRoutes({ projectId: PROJECT, role: "owner", fetch: fakeFetch().fetch });
    const paths = routes.map((route) => String(route.path));
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths).toContain(`/projects/${PROJECT}/work-orders/:workOrderId`);
    expect(paths).toContain(harnessCatalogPath(PROJECT));
  });

  it("关掉工单层时，整表里没有工单详情", () => {
    const routes = createAppRoutes({
      projectId: PROJECT,
      role: "owner",
      fetch: fakeFetch().fetch,
      includeWorkOrders: false,
    });
    expect(routes.map((route) => String(route.path))).not.toContain(`/projects/${PROJECT}/work-orders/:workOrderId`);
  });

  it("landingPath 落在项目概况，不是项目列表", () => {
    expect(landingPath(PROJECT)).toBe(`/projects/${PROJECT}/overview`);
  });

  it("breadcrumbFor 逐级加一层", () => {
    expect(breadcrumbFor(PROJECT)).toEqual([`/projects/${PROJECT}`]);
    expect(breadcrumbFor(PROJECT, AGENT_ORDER)).toEqual([
      `/projects/${PROJECT}`,
      `/projects/${PROJECT}/work-orders/${AGENT_ORDER}`,
    ]);
  });
});

/* ------------------------------------------------------------------ */
/* H. 启动参数                                                          */
/* ------------------------------------------------------------------ */

describe("RP-I09 启动参数", () => {
  function attributes(pairs: Readonly<Record<string, string>>) {
    return { get: (name: string) => pairs[name] ?? null };
  }

  it("读得全：项目、角色、显示名、API 前缀", () => {
    const options = readBootstrap(
      attributes({
        "data-project-id": PROJECT,
        "data-project-role": "admin",
        "data-display-name": "张三",
        "data-api-prefix": "/api/v1",
      }),
    );
    expect(options.projectId).toBe(PROJECT);
    expect(options.role).toBe("admin");
    expect(options.displayName).toBe("张三");
    expect(options.basePrefix).toBe("/api/v1");
  });

  it("缺项目编号就报 BootstrapError(projectId)", () => {
    expect(() => readBootstrap(attributes({ "data-project-role": "owner" }))).toThrowError(
      expect.objectContaining({ field: "projectId" }),
    );
  });

  it("认不出的角色不猜，直接报 BootstrapError(role)", () => {
    expect(() =>
      readBootstrap(attributes({ "data-project-id": PROJECT, "data-project-role": "超级管理员" })),
    ).toThrowError(expect.objectContaining({ field: "role" }));
  });

  it("没有显示名就是未登录", () => {
    const options = readBootstrap(attributes({ "data-project-id": PROJECT, "data-project-role": "viewer" }));
    expect(options.displayName).toBeNull();
  });

  it("BootstrapError 带得出人话消息", () => {
    expect(new BootstrapError("projectId").message).toContain("项目编号");
    expect(new BootstrapError("role").message).toContain("角色");
  });
});
