// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import {
  ACTIVE_RUN_STATES,
  CLOSED_STATES,
  FAILURE_CLASSES,
  FAILURE_CLASS_LABELS,
  MAX_RETRY_REASON_LENGTH,
  ORDER_STATE_LABELS,
  RETRYABLE_STATES,
  RETRY_BLOCKER_ACTIONS,
  RETRY_BLOCKER_LABELS,
  RETRY_BLOCKERS,
  RETRY_PERMISSION,
  RETRY_QUERY_KEY,
  RETRY_REFUSAL_LABELS,
  RUN_STATE_LABELS,
  RetryAction,
  classifyOldRun,
  classifyRetryFailure,
  createRetryRoute,
  createRetryTransport,
  describeOldRun,
  dispatchPath,
  formatRequestedAt,
  nextAttemptLabel,
  oldRunPath,
  reasonProblem,
  retryPreconditions,
  type RetryOrderFacts,
  type RetryResponse,
  type RetryTransport,
} from "@rotaryphone/web/work-orders/retry-action";
import { ApiRequestError } from "@rotaryphone/web/http";

afterEach(() => {
  cleanup();
});

const ORDER_ID = "11111111-2222-3333-4444-555555555555";
const PROJECT_ID = "99999999-8888-4777-8666-555555555555";
const RUN_ID = "77777777-6666-4555-8444-333333333333";

function facts(overrides: Partial<RetryOrderFacts> = {}): RetryOrderFacts {
  return {
    order: { id: ORDER_ID, key: "WO-001", state: "blocked", version: 7, mode: "agent" },
    run: {
      runId: RUN_ID,
      state: "finished",
      attempt: 2,
      reconcileState: null,
      deliveryUnknown: false,
      exitConfirmed: true,
    },
    failure: { kind: "crashed", exitCode: 1, proofSource: "native-oci-exit", detail: null },
    ...overrides,
  };
}

function response(overrides: Partial<RetryResponse> = {}): RetryResponse {
  return {
    workOrderId: ORDER_ID,
    workOrderKey: "WO-001",
    retriedFrom: "blocked",
    workOrderState: "ready",
    version: 8,
    previousRunId: RUN_ID,
    previousAttempt: 2,
    previousRunState: "finished",
    proofId: "proof-0001",
    proofSource: "native-oci-exit",
    reason: "重跑一次",
    requestedBy: "alice@example.test",
    requestedAt: "2026-11-30T12:00:00.000Z",
    replayed: false,
    ...overrides,
  };
}

function apiError(code: string, status: number, kind: string, message = "服务端说的", details?: unknown): ApiRequestError {
  return new ApiRequestError({
    code: code as never,
    status,
    kind: kind as never,
    message,
    details,
    retryable: status >= 500,
  });
}

/** A transport that answers with a fixed list of outcomes and records calls. */
function stubTransport(
  outcomes: ReadonlyArray<RetryResponse | Error>,
): { transport: RetryTransport; calls: Array<{ workOrderId: string; expectedVersion: number; reason: string; commandKey: string }> } {
  const calls: Array<{ workOrderId: string; expectedVersion: number; reason: string; commandKey: string }> = [];
  let index = 0;
  const transport: RetryTransport = async (workOrderId, request) => {
    calls.push({ workOrderId, ...request });
    const outcome = outcomes[Math.min(index, outcomes.length - 1)];
    index += 1;
    if (outcome === undefined) throw new Error("no stubbed outcome");
    if (outcome instanceof Error) throw outcome;
    return outcome;
  };
  return { transport, calls };
}

async function fillAndSubmit(reason = "上一轮的环境准备失败了，已经修好"): Promise<void> {
  await userEvent.type(screen.getByLabelText("重试理由"), reason);
  await userEvent.click(screen.getByRole("button", { name: "把这张工单放回可派工" }));
}

// --------------------------------------------------------------------------
// 1. 可重试前提
// --------------------------------------------------------------------------

describe("the preconditions, shown before anything is pressed", () => {
  it("lets a blocked order with a clean exit through", () => {
    const availability = retryPreconditions(facts(), true);
    expect(availability.blockers).toEqual([]);
    expect(availability.retryable).toBe(true);
    expect(availability.forbidden).toBe(false);
  });

  it("names all four blockers it can decide locally", () => {
    expect([...RETRY_BLOCKERS]).toEqual([
      "not-retryable",
      "active-run",
      "exit-unconfirmed",
      "delivery-unknown",
    ]);
    for (const blocker of RETRY_BLOCKERS) {
      expect(RETRY_BLOCKER_LABELS[blocker], blocker).toBeTruthy();
      expect(RETRY_BLOCKER_ACTIONS[blocker], blocker).toBeTruthy();
    }
  });

  it("refuses an order that never failed, and says a new order is the way", () => {
    const availability = retryPreconditions(
      facts({ order: { id: ORDER_ID, key: "WO-001", state: "running", version: 3, mode: "agent" } }),
      true,
    );
    expect(availability.retryable).toBe(false);
    expect(availability.blockers.map((blocker) => blocker.code)).toEqual(["not-retryable"]);
    expect(RETRY_BLOCKER_ACTIONS["not-retryable"]).toContain("新建");
  });

  it("counts a queued run as in flight, not as 'no run'", () => {
    // 排队中的 run 还没被领，但调度器随时会领走；当成「没有执行」就会重排出两条。
    const availability = retryPreconditions(
      facts({
        run: { runId: RUN_ID, state: "queued", attempt: null, exitConfirmed: false },
      }),
      true,
    );
    expect(availability.blockers.map((blocker) => blocker.code)).toContain("active-run");
    expect(availability.retryable).toBe(false);
  });

  it("treats every active run state the same way", () => {
    for (const state of ACTIVE_RUN_STATES) {
      const availability = retryPreconditions(
        facts({ run: { runId: RUN_ID, state, attempt: 1, exitConfirmed: true } }),
        true,
      );
      expect(availability.blockers.map((blocker) => blocker.code), state).toContain("active-run");
    }
  });

  it("refuses when the old exit was never proven", () => {
    const availability = retryPreconditions(
      facts({ run: { runId: RUN_ID, state: "lost", attempt: 1, reconcileState: "held", exitConfirmed: false } }),
      true,
    );
    expect(availability.blockers.map((blocker) => blocker.code)).toContain("exit-unconfirmed");
    expect(RETRY_BLOCKER_LABELS["exit-unconfirmed"]).toContain("两个容器");
  });

  it("does not ask a cancelled run for an exit proof", () => {
    // 取消有账可查（RP-Q05/Q12），不需要独立的容器退出证明。
    const availability = retryPreconditions(
      facts({ run: { runId: RUN_ID, state: "canceled", attempt: 1, exitConfirmed: false } }),
      true,
    );
    expect(availability.blockers).toEqual([]);
    expect(availability.retryable).toBe(true);
  });

  it("refuses when an answer's delivery is still unknown", () => {
    const availability = retryPreconditions(
      facts({ run: { runId: RUN_ID, state: "finished", attempt: 2, deliveryUnknown: true, exitConfirmed: true } }),
      true,
    );
    expect(availability.blockers.map((blocker) => blocker.code)).toContain("delivery-unknown");
    expect(RETRY_BLOCKER_ACTIONS["delivery-unknown"]).toContain("对账");
  });

  it("lists every blocker at once instead of the first one", () => {
    const availability = retryPreconditions(
      facts({
        order: { id: ORDER_ID, key: "WO-001", state: "done", version: 9, mode: "agent" },
        run: { runId: RUN_ID, state: "lost", attempt: 1, deliveryUnknown: true, exitConfirmed: false },
      }),
      true,
    );
    expect(availability.blockers.map((blocker) => blocker.code)).toEqual([
      "not-retryable",
      "exit-unconfirmed",
      "delivery-unknown",
    ]);
  });

  it("says a caller without dispatch rights may not retry at all", () => {
    const availability = retryPreconditions(facts(), false);
    expect(availability.forbidden).toBe(true);
    expect(availability.retryable).toBe(false);
    // 权限不足时不再罗列技术原因：读者要先去找人，而不是先修环境。
    expect(availability.blockers).toEqual([]);
  });

  it("still allows a failed order that was never dispatched", () => {
    const availability = retryPreconditions(facts({ run: null }), true);
    expect(availability.blockers).toEqual([]);
    expect(availability.retryable).toBe(true);
  });

  it("keeps the closed states disjoint from the retryable ones", () => {
    for (const state of CLOSED_STATES) {
      expect(RETRYABLE_STATES as readonly string[], state).not.toContain(state);
    }
    for (const state of RETRYABLE_STATES) {
      expect(CLOSED_STATES as readonly string[], state).not.toContain(state);
    }
  });

  it("matches the permission the server checks", () => {
    expect(RETRY_PERMISSION).toBe("workOrder.dispatch");
  });
});

// --------------------------------------------------------------------------
// 2. 失败分类与旧运行
// --------------------------------------------------------------------------

describe("the failure class and the run it belongs to", () => {
  it("names six ways an attempt can end", () => {
    expect([...FAILURE_CLASSES]).toEqual([
      "crashed",
      "failed-tests",
      "stuck",
      "cancelled",
      "lost",
      "unknown",
    ]);
    for (const kind of FAILURE_CLASSES) {
      expect(FAILURE_CLASS_LABELS[kind], kind).toBeTruthy();
    }
  });

  it("reads a non-zero exit code as a crash", () => {
    expect(classifyOldRun(facts({ failure: { exitCode: 137 } }))).toBe("crashed");
  });

  it("reads a failed order with a clean exit as failed assertions", () => {
    expect(
      classifyOldRun(
        facts({
          order: { id: ORDER_ID, key: "WO-001", state: "failed", version: 7, mode: "agent" },
          failure: { exitCode: 0 },
        }),
      ),
    ).toBe("failed-tests");
  });

  it("reads a blocked order with a clean exit as stuck", () => {
    expect(classifyOldRun(facts({ failure: { exitCode: 0 } }))).toBe("stuck");
  });

  it("trusts the reconcile state over the order state", () => {
    expect(
      classifyOldRun(facts({ run: { runId: RUN_ID, state: "lost", attempt: 1, reconcileState: "held" } })),
    ).toBe("stuck");
    expect(
      classifyOldRun(facts({ run: { runId: RUN_ID, state: "finished", attempt: 1, reconcileState: "lost" } })),
    ).toBe("lost");
  });

  it("reads a cancelled run as cancelled", () => {
    expect(classifyOldRun(facts({ run: { runId: RUN_ID, state: "canceled", attempt: 1 } }))).toBe("cancelled");
  });

  it("prefers a declared class when the page has one", () => {
    expect(classifyOldRun(facts({ failure: { kind: "stuck" } }))).toBe("stuck");
  });

  it("says unknown rather than guessing when there is no run", () => {
    expect(classifyOldRun(facts({ run: null }))).toBe("unknown");
  });

  it("names the old run, its attempt number and how it ended", () => {
    const described = describeOldRun(facts());
    expect(described.headline).toContain("第 2 次尝试");
    expect(described.headline).toContain(FAILURE_CLASS_LABELS.crashed);
    expect(described.detail).toContain("已结束");
    expect(described.detail).toContain("退出码 1");
    expect(described.detail).toContain("native-oci-exit");
    expect(described.runId).toBe(RUN_ID);
    expect(described.attempt).toBe(2);
    expect(described.failureClass).toBe("crashed");
  });

  it("says an unrun order has nothing to describe", () => {
    const described = describeOldRun(facts({ run: null }));
    expect(described.headline).toContain("还没有执行过");
    expect(described.runId).toBeNull();
    expect(described.attempt).toBeNull();
  });

  it("calls out the zero exit code explicitly", () => {
    expect(describeOldRun(facts({ failure: { exitCode: 0 } })).detail).toContain("退出码 0");
  });

  it("says what the next attempt will be numbered", () => {
    expect(nextAttemptLabel(facts())).toContain("第 2 次尝试");
    expect(nextAttemptLabel(facts())).toContain("从 1 重新开始");
    expect(nextAttemptLabel(facts({ run: null }))).toContain("第一次尝试");
  });

  it("links the old run and the dispatch screen", () => {
    expect(oldRunPath(facts())).toContain(RUN_ID);
    expect(oldRunPath(facts({ run: null }))).toBeNull();
    expect(dispatchPath(facts())).toContain(ORDER_ID);
  });
});

// --------------------------------------------------------------------------
// 3. 理由
// --------------------------------------------------------------------------

describe("the reason", () => {
  it("is required, and the sentence says why", () => {
    expect(reasonProblem("")).toContain("必须写明理由");
    expect(reasonProblem("   ")).toContain("必须写明理由");
  });

  it("accepts a short reason", () => {
    expect(reasonProblem("重跑一次")).toBeNull();
  });

  it("caps the length and reports both numbers", () => {
    const problem = reasonProblem("字".repeat(MAX_RETRY_REASON_LENGTH + 1));
    expect(problem).toContain(String(MAX_RETRY_REASON_LENGTH));
    expect(problem).toContain(String(MAX_RETRY_REASON_LENGTH + 1));
  });

  it("does not count surrounding whitespace against the cap", () => {
    const padded = `  ${"字".repeat(MAX_RETRY_REASON_LENGTH)}  `;
    expect(reasonProblem(padded)).toBeNull();
  });
});

// --------------------------------------------------------------------------
// 4. 失败分类（提交后的拒绝）
// --------------------------------------------------------------------------

describe("failure classification", () => {
  it("tells a stale page to reload rather than retry", () => {
    const failure = classifyRetryFailure(apiError("STALE_VERSION", 409, "conflict"));
    expect(failure.kind).toBe("stale");
    expect(failure.reloadRequired).toBe(true);
    expect(failure.retryable).toBe(false);
  });

  it("names the server's refusal when it gives one", () => {
    const failure = classifyRetryFailure(
      apiError("CONFLICT", 409, "conflict", "旧作业的退出没有被证实", { reason: "exit-unconfirmed" }),
    );
    expect(failure.kind).toBe("blocked");
    expect(failure.refusal).toBe("exit-unconfirmed");
    expect(failure.refusalLabel).toBe(RETRY_REFUSAL_LABELS["exit-unconfirmed"]);
    expect(failure.reloadRequired).toBe(true);
  });

  it("keeps a plain conflict generic when no refusal is named", () => {
    const failure = classifyRetryFailure(apiError("CONFLICT", 409, "conflict"));
    expect(failure.kind).toBe("conflict");
    expect(failure.refusal).toBeNull();
  });

  it("labels all six server refusals", () => {
    for (const reason of [
      "not-retryable",
      "active-run",
      "exit-unconfirmed",
      "delivery-unknown",
      "retry-limit-reached",
      "native-session-open",
    ]) {
      const failure = classifyRetryFailure(apiError("CONFLICT", 409, "conflict", "…", { reason }));
      expect(failure.refusalLabel, reason).toBeTruthy();
    }
  });

  it("keeps a network failure retryable and says 'same submission'", () => {
    const failure = classifyRetryFailure(apiError("NETWORK", 0, "network"));
    expect(failure.kind).toBe("offline");
    expect(failure.retryable).toBe(true);
    expect(failure.message).toContain("不会多推一次");
  });

  it("says a timeout is ambiguous rather than lost", () => {
    const failure = classifyRetryFailure(apiError("TIMEOUT", 0, "timeout"));
    expect(failure.kind).toBe("offline");
    expect(failure.message).toContain("不确定");
  });

  it("passes a forbidden sentence through unchanged", () => {
    const failure = classifyRetryFailure(apiError("FORBIDDEN", 403, "forbidden", "当前项目角色无权执行该操作"));
    expect(failure.kind).toBe("forbidden");
    expect(failure.message).toBe("当前项目角色无权执行该操作");
  });

  it("treats a validation failure as a form problem, not a reload", () => {
    const failure = classifyRetryFailure(apiError("VALIDATION_FAILED", 422, "invalid", "理由最多 500 个字符"));
    expect(failure.kind).toBe("invalid");
    expect(failure.reloadRequired).toBe(false);
  });

  it("does not invent a retry for an unknown throw", () => {
    const failure = classifyRetryFailure(new Error("boom"));
    expect(failure.kind).toBe("unknown");
    expect(failure.retryable).toBe(false);
  });
});

describe("time", () => {
  it("renders a real instant", () => {
    expect(formatRequestedAt("2026-11-30T12:34:00.000Z")).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  });

  it("shows the raw string instead of inventing a time", () => {
    expect(formatRequestedAt("not-a-time")).toBe("not-a-time");
    expect(formatRequestedAt("")).toBe("未知时间");
  });
});

// --------------------------------------------------------------------------
// 5. 组件
// --------------------------------------------------------------------------

describe("the component", () => {
  it("shows the old attempt before anything is pressed", () => {
    const { transport } = stubTransport([response()]);
    render(<RetryAction facts={facts()} allowed retry={transport} />);
    // 标题与「下一次叫什么」两处都会提到第 2 次，用标题那一句来定位。
    expect(screen.getByText(/上一次执行（第 2 次尝试）/)).toBeInTheDocument();
    expect(screen.getByText("进程异常结束")).toBeInTheDocument();
    expect(screen.getByText(RUN_ID)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "查看旧运行的报告与事件" })).toHaveAttribute(
      "href",
      oldRunPath(facts()),
    );
  });

  it("keeps the button disabled until a reason is typed", async () => {
    const { transport } = stubTransport([response()]);
    render(<RetryAction facts={facts()} allowed retry={transport} />);
    const button = screen.getByRole("button", { name: "把这张工单放回可派工" });
    expect(button).toBeDisabled();
    await userEvent.type(screen.getByLabelText("重试理由"), "重跑一次");
    expect(button).toBeEnabled();
  });

  it("submits once and then shows the outcome instead of the form", async () => {
    const { transport, calls } = stubTransport([response()]);
    render(<RetryAction facts={facts()} allowed retry={transport} />);
    await fillAndSubmit();

    await waitFor(() => {
      expect(screen.getByRole("status")).toBeInTheDocument();
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.expectedVersion).toBe(7);
    expect(calls[0]?.workOrderId).toBe(ORDER_ID);
    expect(screen.queryByLabelText("重试理由")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("已回到「已发布」");
  });

  it("does not stack a second result on a double click", async () => {
    const { transport, calls } = stubTransport([response(), response({ version: 9 })]);
    render(<RetryAction facts={facts()} allowed retry={transport} />);
    await userEvent.type(screen.getByLabelText("重试理由"), "重跑一次");
    const button = screen.getByRole("button", { name: "把这张工单放回可派工" });
    await userEvent.dblClick(button);

    await waitFor(() => {
      expect(screen.getAllByRole("status")).toHaveLength(1);
    });
    expect(calls).toHaveLength(1);
  });

  it("keeps the command key across a retry so the server replays", async () => {
    const { transport, calls } = stubTransport([
      apiError("NETWORK", 0, "network"),
      response({ replayed: true }),
    ]);
    render(<RetryAction facts={facts()} allowed retry={transport} />);
    await fillAndSubmit();
    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
    // 网络失败后表单还在，同一次提交再点一次：命令键必须一样。
    await userEvent.click(screen.getByRole("button", { name: "把这张工单放回可派工" }));
    await waitFor(() => {
      expect(screen.getByRole("status")).toBeInTheDocument();
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.commandKey).toBe(calls[1]?.commandKey);
    expect(screen.getByText("这次是重试回放，服务端没有写第二条记录。")).toBeInTheDocument();
  });

  it("asks the page to reload when the order moved underneath", async () => {
    let reloaded = 0;
    const { transport } = stubTransport([apiError("STALE_VERSION", 409, "conflict")]);
    render(
      <RetryAction facts={facts()} allowed retry={transport} onReload={() => (reloaded += 1)} />,
    );
    await fillAndSubmit();
    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
    expect(reloaded).toBe(1);
    expect(screen.getByRole("alert")).toHaveTextContent("刷新");
  });

  it("shows which server refusal blocked the press", async () => {
    const { transport } = stubTransport([
      apiError("CONFLICT", 409, "conflict", "先等它停下来", { reason: "active-run" }),
    ]);
    render(<RetryAction facts={facts()} allowed retry={transport} />);
    await fillAndSubmit();
    await waitFor(() => {
      expect(screen.getByText(/拒绝原因：还有一条执行没结束/)).toBeInTheDocument();
    });
  });

  it("hides the form entirely when the caller may not act", () => {
    const { transport } = stubTransport([response()]);
    render(<RetryAction facts={facts()} allowed={false} retry={transport} />);
    expect(screen.queryByLabelText("重试理由")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("没有派工权限");
  });

  it("shows every blocker with the action that follows from it", () => {
    const { transport } = stubTransport([response()]);
    render(
      <RetryAction
        facts={facts({
          order: { id: ORDER_ID, key: "WO-001", state: "done", version: 9, mode: "agent" },
          run: { runId: RUN_ID, state: "lost", attempt: 1, deliveryUnknown: true, exitConfirmed: false },
        })}
        allowed
        retry={transport}
      />,
    );
    expect(screen.getByRole("group", { name: "现在不能重试的原因" })).toBeInTheDocument();
    expect(screen.getByText(RETRY_BLOCKER_ACTIONS["not-retryable"])).toBeInTheDocument();
    expect(screen.getByText(RETRY_BLOCKER_ACTIONS["delivery-unknown"])).toBeInTheDocument();
    expect(screen.queryByLabelText("重试理由")).not.toBeInTheDocument();
  });

  it("still shows the old attempt after the retry lands", async () => {
    // 「成功后保留旧尝试入口」是本单的单独验收之一。
    const { transport } = stubTransport([response()]);
    render(<RetryAction facts={facts()} allowed retry={transport} />);
    await fillAndSubmit();
    await waitFor(() => {
      expect(screen.getByRole("status")).toBeInTheDocument();
    });
    expect(screen.getByRole("link", { name: "旧运行的历史" })).toHaveAttribute("href", oldRunPath(facts()));
    expect(screen.getByRole("link", { name: "去派工产生新的执行" })).toHaveAttribute(
      "href",
      dispatchPath(facts()),
    );
    expect(screen.getByRole("status")).toHaveTextContent(RUN_ID);
  });

  it("says the new execution has to be dispatched, not that it is running", async () => {
    const { transport } = stubTransport([response()]);
    render(<RetryAction facts={facts()} allowed retry={transport} />);
    await fillAndSubmit();
    await waitFor(() => {
      expect(screen.getByRole("status")).toBeInTheDocument();
    });
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("新的执行要等下一次派工才会产生");
    expect(status).not.toHaveTextContent("运行中");
  });

  it("says a cancelled run needed no exit proof", async () => {
    const { transport } = stubTransport([response({ proofSource: null, proofId: null })]);
    render(<RetryAction facts={facts()} allowed retry={transport} />);
    await fillAndSubmit();
    await waitFor(() => {
      expect(screen.getByRole("status")).toBeInTheDocument();
    });
    expect(screen.getByRole("status")).toHaveTextContent("不依赖退出证明");
  });
});

// --------------------------------------------------------------------------
// 6. 传输层
// --------------------------------------------------------------------------

describe("the transport", () => {
  it("posts to the project-scoped retry route with the version, reason and key", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const transport = createRetryTransport({
      projectId: PROJECT_ID,
      fetch: (async (url: string, init: RequestInit) => {
        seen.push({ url, init });
        return new Response(
          JSON.stringify({
            result: {
              workOrderId: ORDER_ID,
              workOrderKey: "WO-001",
              retriedFrom: "blocked",
              workOrderState: "ready",
              version: 8,
              previousRunId: RUN_ID,
              previousAttempt: 2,
              previousRunState: "finished",
              evidence: { proofId: "proof-0001", source: "native-oci-exit" },
              reason: "重跑一次",
              requestedBy: "alice@example.test",
              requestedAt: "2026-11-30T12:00:00.000Z",
              replayed: false,
            },
          }),
          { status: 200, headers: { "x-request-id": "req-9" } },
        );
      }) as unknown as typeof globalThis.fetch,
    });

    const result = await transport(ORDER_ID, { expectedVersion: 7, reason: "重跑一次", commandKey: "key-1" });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(`/api/v1/projects/${PROJECT_ID}/work-orders/${ORDER_ID}/retry`);
    expect(seen[0]?.init.method).toBe("POST");
    expect(JSON.parse(String(seen[0]?.init.body))).toEqual({
      expectedVersion: 7,
      reason: "重跑一次",
      commandKey: "key-1",
    });
    expect(result.workOrderState).toBe("ready");
    expect(result.version).toBe(8);
    expect(result.proofId).toBe("proof-0001");
    expect(result.proofSource).toBe("native-oci-exit");
  });

  it("accepts a flat body as well as a wrapped one", async () => {
    const transport = createRetryTransport({
      projectId: PROJECT_ID,
      fetch: (async () =>
        new Response(
          JSON.stringify({
            workOrderId: ORDER_ID,
            retriedFrom: "failed",
            workOrderState: "ready",
            version: 2,
            reason: "r",
            requestedBy: "a",
            requestedAt: "t",
          }),
          { status: 200 },
        )) as unknown as typeof globalThis.fetch,
    });
    const result = await transport(ORDER_ID, { expectedVersion: 1, reason: "r", commandKey: "k" });
    expect(result.workOrderState).toBe("ready");
    expect(result.proofId).toBeNull();
  });

  it("turns an error body into an ApiRequestError with the request id", async () => {
    const transport = createRetryTransport({
      projectId: PROJECT_ID,
      fetch: (async () =>
        new Response(
          JSON.stringify({
            code: "CONFLICT",
            message: "这条工单还有一条执行没结束",
            requestId: "req-7",
            details: { reason: "active-run" },
          }),
          { status: 409, headers: { "x-request-id": "req-7" } },
        )) as unknown as typeof globalThis.fetch,
    });
    await expect(transport(ORDER_ID, { expectedVersion: 1, reason: "r", commandKey: "k" })).rejects.toMatchObject({
      code: "CONFLICT",
      requestId: "req-7",
    });
  });

  it("refuses a 200 without the state it moved to", async () => {
    // 没有状态就无法确认结果；当成成功会让页面显示与服务端不一致。
    const transport = createRetryTransport({
      projectId: PROJECT_ID,
      fetch: (async () => new Response(JSON.stringify({ result: { workOrderId: ORDER_ID } }), { status: 200 })) as unknown as typeof globalThis.fetch,
    });
    await expect(transport(ORDER_ID, { expectedVersion: 1, reason: "r", commandKey: "k" })).rejects.toMatchObject({
      code: "INTERNAL",
    });
  });

  it("needs a real project uuid up front", () => {
    expect(() => createRetryTransport({ projectId: "alpha" })).toThrow(TypeError);
  });

  it("needs an order id at call time", async () => {
    const transport = createRetryTransport({ projectId: PROJECT_ID });
    await expect(transport("   ", { expectedVersion: 1, reason: "r", commandKey: "k" })).rejects.toThrow(
      TypeError,
    );
  });
});

// --------------------------------------------------------------------------
// 7. 路由与词表
// --------------------------------------------------------------------------

describe("the route", () => {
  it("mounts at a path that names the order", () => {
    const route = createRetryRoute({ facts: facts(), allowed: true, projectId: PROJECT_ID });
    expect(route.path).toBe("/work-orders/:workOrderId/retry");
    expect(route.label).toBe("重试工单");
    expect(route.order).toBe(9);
  });

  it("can be remounted elsewhere", () => {
    const route = createRetryRoute({
      facts: facts(),
      allowed: true,
      projectId: PROJECT_ID,
      path: "/tries/:workOrderId",
      label: "再试一次",
      order: 3,
    });
    expect(route.path).toBe("/tries/:workOrderId");
    expect(route.label).toBe("再试一次");
    expect(route.order).toBe(3);
  });

  it("exposes the refetch key the page uses after a retry", () => {
    expect(RETRY_QUERY_KEY).toEqual(["work-orders", "detail"]);
  });
});

describe("vocabulary guards", () => {
  it("labels every order state it names", () => {
    for (const state of [
      "draft",
      "ready",
      "queued",
      "running",
      "waiting_input",
      "canceling",
      "review",
      "blocked",
      "failed",
      "done",
      "canceled",
    ]) {
      expect(ORDER_STATE_LABELS[state], state).toBeTruthy();
    }
  });

  it("labels every run state it names", () => {
    for (const state of ["queued", "claimed", "running", "stopping", "finished", "lost", "canceled"]) {
      expect(RUN_STATE_LABELS[state], state).toBeTruthy();
    }
  });
});
