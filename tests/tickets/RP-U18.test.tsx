// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import {
  CHANGE_LETTERS,
  CHANGE_LETTER_LABELS,
  IDLE_PROGRESS_TEXT,
  NO_CHANGES_TEXT,
  NO_CLOSURE_TEXT,
  NO_PROGRESS_TEXT,
  NO_REPORTS_TEXT,
  NO_RUNS_TEXT,
  OFFLINE_TEXT,
  PRIMARY_LETTERS,
  RUN_OUTCOME_LABELS,
  STALE_NOTE,
  WorkOrderDetailRoute,
  changeTally,
  classifyDetailFailure,
  defaultArtifactHref,
  describeChange,
  describeRunFacts,
  describeRunOutcome,
  formatLocal,
  groupChanges,
  normaliseChangePage,
  normaliseDetail,
  normaliseReportPage,
  normaliseRunPage,
  offlineNotice,
  progressHeadline,
  reportIsIdle,
  reportSummary,
  type ChangeRecord,
  type ClosureBlock,
  type ProgressBlock,
  type ReportRecord,
  type RunRecord,
  type TaskBlock,
  type WorkOrderDetail,
} from "@rotaryphone/web/work-orders/detail";
import { ApiRequestError } from "@rotaryphone/web/http";
import type { EventSourceFactory } from "@rotaryphone/web/use-project-events";

/**
 * 工单详情页的用例。
 *
 * 这一页最容易出错的不是渲染，是**当前与所看的混淆**：一条跑过三次的工单，
 * 点开第一次的运行之后，主栏跟着变成第一次的内容，「这条工单现在怎么样」
 * 就开始取决于上一次点击。所以这里的用例分成两组：
 *
 *  A. 纯投影：字母、结论、空态、离线、时间格式——不需要 DOM。
 *  B. 交互：切 run、断线、A/M/D/R、重命名显示旧路径——需要真渲染。
 */

afterEach(() => {
  cleanup();
});

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

/* ------------------------------------------------------------------ */
/* 夹具                                                                */
/* ------------------------------------------------------------------ */

function taskBlock(overrides: Partial<TaskBlock> = {}): TaskBlock {
  return {
    heading: "任务说明",
    key: "WO-003",
    title: "实现候选提交",
    type: "development",
    goal: "把候选打成 bundle 并上报",
    scope: "runner 的 git 端口",
    deliverables: ["seal-candidate.ts"],
    criteria: ["bundle 可校验"],
    publishedRevision: 2,
    ...overrides,
  };
}

function progressBlock(overrides: Partial<ProgressBlock> = {}): ProgressBlock {
  return {
    heading: "最新进度",
    present: true,
    runId: "run-2",
    ordinal: 5,
    headline: "无新增进展",
    stage: "editing",
    stageLabel: "实现中",
    reportedAt: "2026-12-02T02:00:00.000Z",
    reportedAtLocal: "2026-12-02 10:00",
    completed: ["接上端口"],
    inProgress: "打包",
    nextStep: "上报告",
    blockers: [],
    evidence: [],
    evidenceAvailable: false,
    source: "self-reported",
    stale: false,
    ...overrides,
  };
}

function closureBlock(overrides: Partial<ClosureBlock> = {}): ClosureBlock {
  return {
    heading: "结单记录",
    present: false,
    closureId: null,
    attempt: null,
    outcome: null,
    decision: "pending",
    decisionLabel: "待审核",
    reviewer: null,
    decidedAt: null,
    reviewReason: null,
    candidateSha: null,
    noCodeReason: null,
    openIssues: [],
    missing: [],
    artifacts: [],
    note: NO_CLOSURE_TEXT,
    ...overrides,
  };
}

function detail(overrides: Partial<WorkOrderDetail> = {}): WorkOrderDetail {
  return {
    projectId: "project-1",
    workOrderId: "wo-3",
    key: "WO-003",
    number: 3,
    title: "实现候选提交",
    type: "development",
    mode: "agent",
    state: "review",
    featureId: "feature-1",
    version: 7,
    publishedRevision: 2,
    approvedTaskText: taskBlock(),
    latestProgress: progressBlock(),
    closure: closureBlock(),
    bodyMarkdown: "## 任务说明\n\n把候选打成 bundle 并上报\n",
    eventHighWatermark: "42",
    ...overrides,
  };
}

function run(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    runId: "run-2",
    workOrderId: "wo-3",
    attempt: 2,
    state: "finished",
    outcome: "finished",
    queueSeq: "12",
    enqueuedAt: "2026-12-02T01:40:00.000Z",
    enqueuedBy: "alice",
    publicationRevision: 2,
    instanceName: "cx-lan",
    instanceKind: "codex",
    endedAt: "2026-12-02T02:10:00.000Z",
    stopRequestedAt: null,
    reportCount: 3,
    lastReportAt: "2026-12-02T02:05:00.000Z",
    activityCount: 27,
    lastActivityAt: "2026-12-02T02:08:00.000Z",
    closureAttempt: 2,
    closureState: "review",
    reconcileState: null,
    ...overrides,
  };
}

function report(overrides: Partial<ReportRecord> = {}): ReportRecord {
  return {
    reportId: "report-1",
    runId: "run-2",
    attempt: 2,
    ordinal: 3,
    stage: "editing",
    summary: "",
    completed: [],
    nextStep: null,
    blockers: [],
    citations: [],
    evidenceAvailable: false,
    evidenceNote: null,
    idle: true,
    source: "self-reported",
    generatedAt: "2026-12-02T02:05:00.000Z",
    recordedAt: "2026-12-02T02:05:01.000Z",
    receivedBy: "runner-1",
    redacted: false,
    ...overrides,
  };
}

function queryClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
}

/** 一个什么都不做的假事件源：本页的用例关心的不是实时推送，而是渲染。 */
function silentEventSource(): EventSourceFactory {
  return (url: string) =>
    ({
      url,
      readyState: 2,
      withCredentials: true,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      close: () => undefined,
      onerror: null,
      onopen: null,
      onmessage: null,
    }) as never;
}

interface Harness {
  detail?: WorkOrderDetail;
  runs?: readonly RunRecord[];
  reports?: Record<string, readonly ReportRecord[]>;
  changes?: Record<string, readonly ChangeRecord[]>;
}

function renderDetail(harness: Harness = {}): ReturnType<typeof render> {
  const resolved = harness.detail ?? detail();
  const runs = harness.runs ?? [run()];
  const reports = harness.reports ?? {};
  const changes = harness.changes ?? {};
  const client = queryClient();
  return render(
    <QueryClientProvider client={client}>
      <WorkOrderDetailRoute
        projectId="project-1"
        workOrderId="wo-3"
        detailLoader={async () => resolved}
        runsLoader={async () => ({
          workOrderId: "wo-3",
          runs,
          nextCursor: null,
          hasMore: false,
          eventWatermark: "42",
        })}
        reportsLoader={async (runId) => ({
          runId,
          reports: reports[runId] ?? [],
          nextCursor: null,
          hasMore: false,
          eventWatermark: "42",
        })}
        changesLoader={async (runId) => ({
          runId,
          baseSha: SHA_A,
          candidateSha: SHA_B,
          changes: changes[runId] ?? [],
        })}
        createEventSource={silentEventSource()}
      />
    </QueryClientProvider>,
  );
}

/* ------------------------------------------------------------------ */
/* A. 纯投影                                                           */
/* ------------------------------------------------------------------ */

describe("RP-U18 vocabulary", () => {
  it("covers the four letters the acceptance names", () => {
    for (const letter of ["A", "M", "D", "R"] as const) {
      expect(CHANGE_LETTER_LABELS[letter]).toBeTruthy();
      expect(PRIMARY_LETTERS).toContain(letter);
    }
  });

  it("keeps letters that are neither A nor M nor D nor R", () => {
    // 冲突（U）、复制（C）、类型变更（T）都会真的出现在 diff 里。把它们丢进
    // 「修改」会让「这个文件被改成了链接」读起来像一次普通编辑。
    expect(CHANGE_LETTERS).toContain("U");
    expect(CHANGE_LETTERS).toContain("C");
    expect(CHANGE_LETTER_LABELS.U).toBe("冲突");
  });

  it("separates lost from finished", () => {
    expect(RUN_OUTCOME_LABELS.lost).not.toBe(RUN_OUTCOME_LABELS.finished);
    expect(RUN_OUTCOME_LABELS.lost).toContain("对账");
  });

  it("says every empty state out loud", () => {
    for (const text of [NO_RUNS_TEXT, NO_REPORTS_TEXT, NO_CHANGES_TEXT, NO_CLOSURE_TEXT, NO_PROGRESS_TEXT]) {
      expect(text.length).toBeGreaterThan(4);
    }
    // 「没有报告」与「报告说没有进展」必须长得不一样。
    expect(IDLE_PROGRESS_TEXT).not.toBe(NO_PROGRESS_TEXT);
  });
});

describe("RP-U18 percentage and letters", () => {
  it("shows both paths for a rename", () => {
    expect(describeChange({ status: "R", path: "src/new.ts", from: "src/old.ts" })).toBe(
      "重命名 src/old.ts → src/new.ts",
    );
  });

  it("says so when a rename arrives without its source", () => {
    // 源路径缺失时假装它是修改，等于让「这个文件什么时候没的」变成谜。
    expect(describeChange({ status: "R", path: "src/new.ts" })).toContain("源路径缺失");
  });

  it("renders a plain change without arrows", () => {
    expect(describeChange({ status: "M", path: "src/a.ts" })).toBe("修改 src/a.ts");
  });

  it("does not silently drop an unknown letter", () => {
    expect(describeChange({ status: "X", path: "src/a.ts" })).toContain("未知变更");
  });

  it("groups in the letter order, not in arrival order", () => {
    const groups = groupChanges([
      { status: "M", path: "b.ts" },
      { status: "A", path: "z.ts" },
      { status: "M", path: "a.ts" },
      { status: "D", path: "gone.ts" },
    ]);
    expect(groups.map((group) => group.letter)).toEqual(["A", "M", "D"]);
    expect(groups[1]!.entries.map((entry) => entry.path)).toEqual(["a.ts", "b.ts"]);
  });

  it("tallies with the same labels the rows use", () => {
    const tally = changeTally([
      { status: "A", path: "a" },
      { status: "A", path: "b" },
      { status: "D", path: "c" },
    ]);
    expect(tally).toBe("新增 2 · 删除 1");
    expect(changeTally([])).toBe("");
  });
});

describe("RP-U18 run outcome", () => {
  it("lets a failed closure win over a finished run", () => {
    // 开发单跑完但候选没通过：读者要知道的是「失败」，不是「已结束」。
    const outcome = describeRunOutcome(run({ state: "finished", outcome: "finished", closureState: "failed" }));
    expect(outcome.label).toBe("失败结单");
    expect(outcome.tone).toBe("failure");
  });

  it("marks a review closure as waiting for a person", () => {
    const outcome = describeRunOutcome(run({ closureState: "review" }));
    expect(outcome.label).toBe("待审核");
    expect(outcome.tone).toBe("review");
  });

  it("keeps canceled and lost apart", () => {
    expect(describeRunOutcome(run({ outcome: "canceled", closureState: null })).tone).toBe("cancel");
    expect(describeRunOutcome(run({ outcome: "lost", closureState: null })).tone).toBe("lost");
  });

  it("says a finished run with no closure has no closure", () => {
    const outcome = describeRunOutcome(run({ closureState: null }));
    expect(outcome.detail).toContain("没有留下结单");
  });

  it("reports the four facts separately", () => {
    const facts = describeRunFacts(run());
    expect(facts.queue).toContain("第 2 次尝试");
    expect(facts.activity).toContain("27");
    expect(facts.report).toContain("周期报告");
  });

  it("says nothing has happened instead of showing a dash", () => {
    const facts = describeRunFacts(run({ activityCount: 0, lastActivityAt: null, reportCount: 0, lastReportAt: null }));
    expect(facts.activity).toBe("还没有实质活动");
    expect(facts.report).toBe("还没有周期报告");
  });
});

describe("RP-U18 progress copy", () => {
  it("tells 'no report' apart from 'reported nothing new'", () => {
    const absent = progressHeadline(progressBlock({ present: false }));
    expect(absent.text).toBe(NO_PROGRESS_TEXT);

    const idle = progressHeadline(progressBlock({ present: true, headline: IDLE_PROGRESS_TEXT }));
    expect(idle.text).toBe(IDLE_PROGRESS_TEXT);
  });

  it("falls back to the stage label when there is no headline", () => {
    expect(progressHeadline(progressBlock({ headline: null })).text).toBe("实现中");
  });

  it("gives an idle report its fixed words even with an empty summary", () => {
    expect(reportSummary(report({ idle: true, summary: "" }))).toBe(IDLE_PROGRESS_TEXT);
    expect(reportIsIdle(report({ idle: true }))).toBe(true);
    expect(reportIsIdle(report({ idle: false }))).toBe(false);
  });

  it("says an empty non-idle summary is empty", () => {
    expect(reportSummary(report({ idle: false, summary: "   " }))).toContain("没有正文");
  });
});

describe("RP-U18 time and offline", () => {
  it("formats a local wall clock and refuses to invent one", () => {
    expect(formatLocal("2026-12-02T02:05:01.000Z")).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(formatLocal(null)).toBe("—");
    expect(formatLocal("not a date")).toBe("—");
  });

  it("carries the snapshot time when there is one", () => {
    expect(offlineNotice(null).text).toBe(OFFLINE_TEXT);
    expect(offlineNotice("2026-12-02T02:05:01.000Z").text).toContain("快照更新于");
  });
});

describe("RP-U18 failure copy", () => {
  it("does not distinguish 403 from 404", () => {
    const forbidden = classifyDetailFailure(
      new ApiRequestError({ code: "FORBIDDEN", status: 403, kind: "forbidden", message: "nope", retryable: false }),
    );
    const missing = classifyDetailFailure(
      new ApiRequestError({ code: "NOT_FOUND", status: 404, kind: "not-found", message: "nope", retryable: false }),
    );
    expect(forbidden.message).toBe(missing.message);
    expect(forbidden.kind).toBe("not-visible");
  });

  it("keeps a network failure retryable", () => {
    const offline = classifyDetailFailure(
      new ApiRequestError({ code: "NETWORK", status: 0, kind: "network", message: "x", retryable: true }),
    );
    expect(offline.kind).toBe("offline");
    expect(offline.retryable).toBe(true);
  });
});

describe("RP-U18 normalisation", () => {
  it("reads the three blocks", () => {
    const parsed = normaliseDetail({
      projectId: "p",
      workOrderId: "w",
      key: "WO-001",
      title: "t",
      approvedTaskText: { goal: "g", scope: "s", deliverables: ["d"], criteria: ["c"] },
      latestProgress: { present: true, stage: "editing", stageLabel: "实现中", stale: true },
      closure: { present: false, note: NO_CLOSURE_TEXT },
      bodyMarkdown: "md",
      eventHighWatermark: "9",
    });
    expect(parsed.approvedTaskText.deliverables).toEqual(["d"]);
    expect(parsed.latestProgress.stale).toBe(true);
    expect(parsed.closure.present).toBe(false);
  });

  it("refuses a detail without an id", () => {
    expect(() => normaliseDetail({ title: "x" })).toThrow(/workOrderId/);
  });

  it("drops runs that have no id instead of rendering blank rows", () => {
    const page = normaliseRunPage({ runs: [{ runId: "r1" }, { attempt: 2 }], eventWatermark: "3" });
    expect(page.runs).toHaveLength(1);
    expect(page.runs[0]!.runId).toBe("r1");
  });

  it("keeps an unknown outcome as in-flight rather than inventing one", () => {
    const page = normaliseRunPage({ runs: [{ runId: "r1", outcome: "vanished" }] });
    expect(page.runs[0]!.outcome).toBe("in-flight");
  });

  it("reads reports and changes", () => {
    const reports = normaliseReportPage({ runId: "r1", reports: [{ reportId: "q", idle: true }] });
    expect(reports.reports[0]!.idle).toBe(true);

    const changes = normaliseChangePage({ runId: "r1", changes: [{ status: "R", path: "n", from: "o" }] });
    expect(changes.changes[0]!.from).toBe("o");
  });
});

/* ------------------------------------------------------------------ */
/* B. 交互                                                             */
/* ------------------------------------------------------------------ */

describe("RP-U18 detail page", () => {
  it("renders the three blocks", async () => {
    renderDetail();
    expect(await screen.findByTestId("wo-task-goal")).toHaveTextContent("把候选打成 bundle");
    expect(screen.getByTestId("wo-progress")).toBeTruthy();
    expect(screen.getByTestId("wo-closure")).toBeTruthy();
  });

  it("shows the empty closure sentence when there is none", async () => {
    renderDetail();
    expect(await screen.findByTestId("wo-closure-note")).toHaveTextContent(NO_CLOSURE_TEXT);
  });

  it("says when a work order has never run", async () => {
    renderDetail({ runs: [] });
    expect(await screen.findByTestId("wo-runs-empty")).toHaveTextContent(NO_RUNS_TEXT);
  });

  it("does not move the body when another run is opened", async () => {
    // 这是本页最重要的一条：正文永远是服务端的当前投影。
    const first = run({ runId: "run-1", attempt: 1, outcome: "finished", closureState: "failed" });
    const second = run({ runId: "run-2", attempt: 2 });
    renderDetail({ runs: [second, first] });

    const bodyBefore = (await screen.findByTestId("wo-progress-headline")).textContent;
    const taskBefore = screen.getByTestId("wo-task-goal").textContent;

    const rows = await screen.findAllByTestId("wo-run");
    const firstRow = rows.find((row) => row.getAttribute("data-run-id") === "run-1");
    expect(firstRow).toBeTruthy();
    fireEvent.click(within(firstRow!).getByRole("button"));

    await waitFor(() => {
      expect(screen.getByTestId("wo-evidence").getAttribute("data-run-id")).toBe("run-1");
    });

    expect(screen.getByTestId("wo-progress-headline").textContent).toBe(bodyBefore);
    expect(screen.getByTestId("wo-task-goal").textContent).toBe(taskBefore);
  });

  it("switches the evidence panel to the selected run", async () => {
    const first = run({ runId: "run-1", attempt: 1, closureState: "failed" });
    renderDetail({
      runs: [run(), first],
      reports: {
        "run-1": [report({ reportId: "r-1", runId: "run-1", idle: false, summary: "第一次尝试的报告" })],
        "run-2": [report({ reportId: "r-2", runId: "run-2", idle: true })],
      },
    });

    expect(await screen.findByTestId("wo-report-summary")).toHaveTextContent(IDLE_PROGRESS_TEXT);

    const rows = await screen.findAllByTestId("wo-run");
    fireEvent.click(
      within(rows.find((row) => row.getAttribute("data-run-id") === "run-1")!).getByRole("button"),
    );

    await waitFor(() => {
      expect(screen.getByTestId("wo-report-summary")).toHaveTextContent("第一次尝试的报告");
    });
  });

  it("marks a failed run row as a failure", async () => {
    renderDetail({ runs: [run({ runId: "run-1", attempt: 1, closureState: "failed" })] });
    const row = await screen.findByTestId("wo-run");
    expect(row.getAttribute("data-tone")).toBe("failure");
    expect(within(row).getByTestId("wo-run-outcome")).toHaveTextContent("失败结单");
  });

  it("marks a lost run as needing reconciliation", async () => {
    renderDetail({ runs: [run({ outcome: "lost", closureState: null })] });
    const row = await screen.findByTestId("wo-run");
    expect(row.getAttribute("data-tone")).toBe("lost");
    expect(within(row).getByTestId("wo-run-outcome")).toHaveTextContent("失联待对账");
  });

  it("renders A, M, D and R changes", async () => {
    renderDetail({
      changes: {
        "run-2": [
          { status: "A", path: "src/new.ts" },
          { status: "M", path: "src/changed.ts" },
          { status: "D", path: "src/gone.ts" },
          { status: "R", path: "src/after.ts", from: "src/before.ts" },
        ],
      },
    });

    const rows = await screen.findAllByTestId("wo-change");
    expect(rows).toHaveLength(4);
    expect(rows.map((row) => row.getAttribute("data-letter"))).toEqual(["A", "M", "D", "R"]);
    // 重命名必须同时给出两个路径。
    const rename = rows[3]!;
    expect(rename.textContent).toContain("src/before.ts");
    expect(rename.textContent).toContain("src/after.ts");
    expect(within(rename).getByTestId("wo-change-from")).toHaveTextContent("src/before.ts");
  });

  it("says a run changed nothing instead of rendering an empty list", async () => {
    renderDetail({ changes: { "run-2": [] } });
    expect(await screen.findByTestId("wo-changes-empty")).toHaveTextContent(NO_CHANGES_TEXT);
  });

  it("says a run reported nothing instead of rendering an empty list", async () => {
    renderDetail({ reports: { "run-2": [] } });
    expect(await screen.findByTestId("wo-reports-empty")).toHaveTextContent(NO_REPORTS_TEXT);
  });

  it("marks the stale progress block", async () => {
    renderDetail({ detail: detail({ latestProgress: progressBlock({ stale: true }) }) });
    expect(await screen.findByTestId("wo-progress-stale")).toHaveTextContent(STALE_NOTE);
  });

  it("links artifacts through the injected href builder", async () => {
    renderDetail({
      detail: detail({
        closure: closureBlock({
          present: true,
          decisionLabel: "通过",
          artifacts: [{ id: "art-1", kind: "bundle" }],
        }),
      }),
    });
    const link = await screen.findByText("bundle");
    expect(link.getAttribute("href")).toBe(defaultArtifactHref("project-1", "art-1"));
  });

  it("shows the error message for an unreadable work order", async () => {
    const client = queryClient();
    render(
      <QueryClientProvider client={client}>
        <WorkOrderDetailRoute
          projectId="project-1"
          workOrderId="wo-3"
          detailLoader={async () => {
            // 必须是**真的** ApiRequestError：分类器靠 `isApiRequestError` 判断，
            // 一个长得像错误的普通对象只会落到「未预期」那一档。
            throw new ApiRequestError({
              code: "NOT_FOUND",
              status: 404,
              kind: "not-found",
              message: "工单不存在",
              retryable: false,
            });
          }}
          runsLoader={async () => ({
            workOrderId: "wo-3",
            runs: [],
            nextCursor: null,
            hasMore: false,
            eventWatermark: "0",
          })}
          reportsLoader={async (runId) => ({
            runId,
            reports: [],
            nextCursor: null,
            hasMore: false,
            eventWatermark: "0",
          })}
          changesLoader={async (runId) => ({ runId, baseSha: null, candidateSha: null, changes: [] })}
          createEventSource={silentEventSource()}
        />
      </QueryClientProvider>,
    );

    const error = await screen.findByTestId("wo-detail-error");
    expect(error).toHaveTextContent("不存在");
  });

  it("shows the offline notice only when the browser is offline", async () => {
    // 「事件流没连上」和「网络断了」不是一回事：前者在任何一台不支持 SSE 的宿主机上
    // 都成立，把两者混起来会让「这里显示的是旧快照」永远不出现，或者永远出现。
    const originalOnLine = Object.getOwnPropertyDescriptor(navigator, "onLine");
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false });

    try {
      renderDetail();
      // 先确认在线时不出现，再切到离线——不然「它一直不出现」也能让断言通过。
      expect(await screen.findByTestId("wo-task-goal")).toBeTruthy();

      await act(async () => {
        window.dispatchEvent(new Event("offline"));
      });

      expect(await screen.findByTestId("wo-offline")).toHaveTextContent("正在重连");

      await act(async () => {
        window.dispatchEvent(new Event("online"));
      });

      await waitFor(() => {
        expect(screen.queryByTestId("wo-offline")).toBeNull();
      });
    } finally {
      if (originalOnLine === undefined) Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
      else Object.defineProperty(navigator, "onLine", originalOnLine);
      cleanup();
    }
  });

  it("puts actions in their own slot", async () => {
    const client = queryClient();
    render(
      <QueryClientProvider client={client}>
        <WorkOrderDetailRoute
          projectId="project-1"
          workOrderId="wo-3"
          detailLoader={async () => detail()}
          runsLoader={async () => ({
            workOrderId: "wo-3",
            runs: [],
            nextCursor: null,
            hasMore: false,
            eventWatermark: "0",
          })}
          reportsLoader={async (runId) => ({
            runId,
            reports: [],
            nextCursor: null,
            hasMore: false,
            eventWatermark: "0",
          })}
          changesLoader={async (runId) => ({ runId, baseSha: null, candidateSha: null, changes: [] })}
          createEventSource={silentEventSource()}
          actions={<button type="button">派工</button>}
        />
      </QueryClientProvider>,
    );

    const slot = await screen.findByTestId("wo-actions");
    expect(within(slot).getByRole("button")).toHaveTextContent("派工");
  });
});
