// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import {
  CANCELABLE_STATES,
  CANCELING_STATE,
  CANCEL_DISPOSITIONS,
  CANCEL_DISPOSITION_LABELS,
  CANCEL_PERMISSION,
  CANCEL_QUERY_KEY,
  CancelAction,
  CLOSED_STATES,
  MAX_CANCEL_REASON_LENGTH,
  ORDER_STATE_LABELS,
  cancelAvailability,
  cancelConsequence,
  canceledNotice,
  classifyCancelFailure,
  createCancelRoute,
  createCancelTransport,
  describeCancelOutcome,
  formatRequestedAt,
  reasonProblem,
  type CancelOrderFacts,
  type CancelResponse,
  type CancelTransport,
} from "@rotaryphone/web/work-orders/cancel-action";
import { ApiRequestError } from "@rotaryphone/web/http";

afterEach(() => {
  cleanup();
});

const ORDER_ID = "11111111-2222-3333-4444-555555555555";
const PROJECT_ID = "99999999-8888-4777-8666-555555555555";
const RUN_ID = "77777777-6666-4555-8444-333333333333";

function facts(overrides: Partial<CancelOrderFacts> = {}): CancelOrderFacts {
  return {
    order: { id: ORDER_ID, key: "WO-001", state: "running", version: 4, mode: "agent" },
    run: { runId: RUN_ID, state: "running", stopRequestedAt: null },
    ...overrides,
  };
}

function response(overrides: Partial<CancelResponse> = {}): CancelResponse {
  return {
    requestId: "req-0001",
    workOrderId: ORDER_ID,
    disposition: "stop-requested",
    runId: RUN_ID,
    runState: "stopping",
    workOrderState: "canceling",
    workOrderVersion: 5,
    leaseReleased: false,
    attempts: 1,
    alreadyRequested: false,
    replayed: false,
    requestedAt: "2026-11-30T12:00:00.000Z",
    ...overrides,
  };
}

function apiError(code: string, status: number, kind: string, message = "服务端说的"): ApiRequestError {
  return new ApiRequestError({
    code: code as never,
    status,
    kind: kind as never,
    message,
    retryable: status >= 500,
  });
}

// --------------------------------------------------------------------------
// The three landing places
// --------------------------------------------------------------------------

describe("the three landing places", () => {
  it("names them the way the server does", () => {
    expect(CANCEL_DISPOSITIONS).toEqual([
      "canceled-unclaimed",
      "stop-requested",
      "canceled-without-run",
    ]);
  });

  it("gives each its own sentence, so nobody reads 'waiting' as 'cancelled'", () => {
    const labels = CANCEL_DISPOSITIONS.map((state) => CANCEL_DISPOSITION_LABELS[state]);
    expect(new Set(labels).size).toBe(3);
    expect(CANCEL_DISPOSITION_LABELS["stop-requested"]).toContain("等待");
  });

  it("treats only stop-requested as waiting on hardware", () => {
    expect(describeCancelOutcome(response({ disposition: "stop-requested" })).waiting).toBe(true);
    expect(describeCancelOutcome(response({ disposition: "canceled-unclaimed" })).waiting).toBe(false);
    expect(describeCancelOutcome(response({ disposition: "canceled-without-run" })).waiting).toBe(false);
  });

  it("calls the two non-waiting outcomes finished", () => {
    expect(describeCancelOutcome(response({ disposition: "canceled-unclaimed" })).finished).toBe(true);
    expect(describeCancelOutcome(response({ disposition: "canceled-without-run" })).finished).toBe(true);
    expect(describeCancelOutcome(response({ disposition: "stop-requested" })).finished).toBe(false);
  });

  it("counts repeats from the attempt number, never below zero", () => {
    expect(describeCancelOutcome(response({ attempts: 1 })).repeats).toBe(0);
    expect(describeCancelOutcome(response({ attempts: 3 })).repeats).toBe(2);
    expect(describeCancelOutcome(response({ attempts: 0 })).repeats).toBe(0);
  });
});

// --------------------------------------------------------------------------
// What pressing cancel will do
// --------------------------------------------------------------------------

describe("what pressing cancel will do", () => {
  it("says a live run has to be stopped, and that it is not instant", () => {
    const consequence = cancelConsequence(facts());
    expect(consequence.waitsForMachine).toBe(true);
    expect(consequence.headline).toContain("正在进行");
    expect(consequence.detail).toContain("退出证明");
  });

  it("says a queued run is just dropped from the queue", () => {
    const consequence = cancelConsequence(
      facts({ run: { runId: RUN_ID, state: "queued", stopRequestedAt: null } }),
    );
    expect(consequence.waitsForMachine).toBe(false);
    expect(consequence.headline).toContain("排队");
  });

  it("says an order with no run simply closes", () => {
    const consequence = cancelConsequence(facts({ run: null }));
    expect(consequence.waitsForMachine).toBe(false);
    expect(consequence.headline).toContain("没有执行中的运行");
  });

  it("warns a manual order that evidence survives the cancel", () => {
    const consequence = cancelConsequence(
      facts({ order: { id: ORDER_ID, state: "running", version: 1, mode: "manual" }, run: null }),
    );
    expect(consequence.detail).toContain("证据");
  });
});

// --------------------------------------------------------------------------
// Who may press it
// --------------------------------------------------------------------------

describe("who may press it", () => {
  it("stops a caller without workOrder.dispatch", () => {
    const availability = cancelAvailability(facts(), false);
    expect(availability.cancelable).toBe(false);
    expect(availability.forbidden).toBe(true);
    expect(availability.blockers.join(" ")).toContain(CANCEL_PERMISSION);
  });

  it("refuses a finished order, with a sentence that says which", () => {
    const done = cancelAvailability(
      facts({ order: { id: ORDER_ID, state: "done", version: 9 }, run: null }),
      true,
    );
    expect(done.cancelable).toBe(false);
    expect(done.blockers.join(" ")).toContain("已经完成");

    const canceled = cancelAvailability(
      facts({ order: { id: ORDER_ID, state: "canceled", version: 9 }, run: null }),
      true,
    );
    expect(canceled.cancelable).toBe(false);
    expect(canceled.blockers.join(" ")).toContain("已经取消");
  });

  it("refuses the states that have nothing to cancel and says which one", () => {
    for (const state of ["review"]) {
      const availability = cancelAvailability(
        facts({ order: { id: ORDER_ID, state, version: 3 }, run: null }),
        true,
      );
      expect(availability.cancelable).toBe(false);
      expect(availability.blockers.join(" ")).toContain(ORDER_STATE_LABELS[state] ?? state);
    }
  });

  it("lets every cancelable state through", () => {
    for (const state of CANCELABLE_STATES) {
      const availability = cancelAvailability(
        facts({
          order: { id: ORDER_ID, state, version: 3 },
          run: state === "running" ? { runId: RUN_ID, state: "running" } : null,
        }),
        true,
      );
      expect(availability.cancelable, `state ${state}`).toBe(true);
    }
  });

  it("still allows a press while already cancelling, and says it only records a repeat", () => {
    const availability = cancelAvailability(
      facts({
        order: { id: ORDER_ID, state: CANCELING_STATE, version: 6 },
        run: { runId: RUN_ID, state: "stopping", stopRequestedAt: "2026-11-30T12:00:00.000Z" },
      }),
      true,
    );
    expect(availability.cancelable).toBe(true);
    expect(availability.alreadyAsked).toBe(true);
    expect(availability.blockers.join(" ")).toContain("不会产生第二条");
  });

  it("flags alreadyAsked from the run too, not only from the order", () => {
    const availability = cancelAvailability(
      facts({ run: { runId: RUN_ID, state: "stopping", stopRequestedAt: "2026-11-30T12:00:00.000Z" } }),
      true,
    );
    expect(availability.alreadyAsked).toBe(true);
    expect(availability.cancelable).toBe(true);
  });

  it("keeps CLOSED_STATES disjoint from CANCELABLE_STATES", () => {
    for (const state of CLOSED_STATES) {
      expect((CANCELABLE_STATES as readonly string[]).includes(state)).toBe(false);
    }
  });
});

// --------------------------------------------------------------------------
// The reason
// --------------------------------------------------------------------------

describe("the reason", () => {
  it("is required, and the sentence says why", () => {
    const problem = reasonProblem("   ");
    expect(problem).not.toBeNull();
    expect(problem).toContain("理由");
  });

  it("accepts a short reason", () => {
    expect(reasonProblem("重复了另一张工单")).toBeNull();
  });

  it("caps the length and reports both numbers", () => {
    const problem = reasonProblem("字".repeat(MAX_CANCEL_REASON_LENGTH + 5));
    expect(problem).toContain(String(MAX_CANCEL_REASON_LENGTH));
    expect(problem).toContain(String(MAX_CANCEL_REASON_LENGTH + 5));
  });

  it("does not count surrounding whitespace against the cap", () => {
    expect(reasonProblem(`  ${"字".repeat(MAX_CANCEL_REASON_LENGTH)}  `)).toBeNull();
  });
});

// --------------------------------------------------------------------------
// The notice after a request lands
// --------------------------------------------------------------------------

describe("the notice after a request lands", () => {
  it("says a repeat wrote nothing new", () => {
    const notice = canceledNotice(
      response({ alreadyRequested: true, attempts: 2, disposition: "stop-requested" }),
    );
    expect(notice).toContain("没有产生新的取消记录");
    expect(notice).toContain("第 2 次");
  });

  it("names the run that still holds the slot", () => {
    const notice = canceledNotice(response());
    expect(notice).toContain(RUN_ID);
    expect(notice).toContain("槽位");
  });

  it("does not claim a waiting cancel is finished", () => {
    const notice = canceledNotice(response({ disposition: "stop-requested" }));
    expect(notice).not.toContain("已取消。");
  });
});

// --------------------------------------------------------------------------
// Failure classification
// --------------------------------------------------------------------------

describe("failure classification", () => {
  it("tells a stale page to reload rather than retry", () => {
    const failure = classifyCancelFailure(apiError("STALE_VERSION", 409, "conflict"));
    expect(failure.kind).toBe("stale");
    expect(failure.reloadRequired).toBe(true);
    expect(failure.retryable).toBe(false);
  });

  it("treats a conflict as 'the page is out of date'", () => {
    const failure = classifyCancelFailure(apiError("CONFLICT", 409, "conflict", "工单已经取消过了"));
    expect(failure.kind).toBe("conflict");
    expect(failure.message).toContain("工单已经取消过了");
    expect(failure.reloadRequired).toBe(true);
  });

  it("keeps a network failure retryable and says 'same submission'", () => {
    const failure = classifyCancelFailure(apiError("INTERNAL", 503, "unavailable"));
    expect(failure.kind).toBe("offline");
    expect(failure.retryable).toBe(true);
    expect(failure.message).toContain("同一次提交");
  });

  it("passes a forbidden sentence through unchanged", () => {
    const failure = classifyCancelFailure(apiError("FORBIDDEN", 403, "forbidden", "你没有权限"));
    expect(failure.kind).toBe("forbidden");
    expect(failure.message).toBe("你没有权限");
  });

  it("does not invent a retry for an unknown throw", () => {
    const failure = classifyCancelFailure(new Error("boom"));
    expect(failure.kind).toBe("unknown");
    expect(failure.retryable).toBe(false);
  });
});

// --------------------------------------------------------------------------
// Time
// --------------------------------------------------------------------------

describe("time", () => {
  it("renders a real instant", () => {
    expect(formatRequestedAt("2026-11-30T12:00:00.000Z")).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  });

  it("shows the raw string instead of inventing a time", () => {
    expect(formatRequestedAt("not-a-time")).toBe("not-a-time");
    expect(formatRequestedAt("")).toBe("未知时间");
  });
});

// --------------------------------------------------------------------------
// The component
// --------------------------------------------------------------------------

function stubTransport(outcomes: Array<CancelResponse | Error>): {
  transport: CancelTransport;
  calls: Array<{ orderId: string; expectedVersion: number; reason: string; commandKey: string }>;
} {
  const calls: Array<{ orderId: string; expectedVersion: number; reason: string; commandKey: string }> = [];
  const transport: CancelTransport = async (orderId, request) => {
    calls.push({ orderId, ...request });
    const next = outcomes.shift();
    if (next === undefined) throw new Error("unexpected extra call");
    if (next instanceof Error) throw next;
    return next;
  };
  return { transport, calls };
}

async function fillAndSubmit(reason = "重复了另一张工单") {
  await userEvent.type(screen.getByLabelText("取消理由"), reason);
  await userEvent.click(screen.getByLabelText(/我明白这会中断当前执行/));
  await userEvent.click(screen.getByRole("button", { name: /请求停止这次执行|取消这张工单/ }));
}

describe("the component", () => {
  it("shows what will be stopped before anything is pressed", () => {
    const { transport } = stubTransport([]);
    render(<CancelAction facts={facts()} allowed cancel={transport} />);
    expect(screen.getByRole("note")).toHaveTextContent("正在进行");
    expect(screen.getByText(/要等机器回话/)).toBeInTheDocument();
  });

  it("keeps the button disabled until a reason is typed", async () => {
    const { transport } = stubTransport([]);
    render(<CancelAction facts={facts()} allowed cancel={transport} />);
    const button = screen.getByRole("button", { name: /请求停止这次执行/ });
    expect(button).toBeDisabled();

    await userEvent.type(screen.getByLabelText("取消理由"), "理由");
    expect(button).toBeDisabled();

    await userEvent.click(screen.getByLabelText(/我明白这会中断当前执行/));
    expect(button).toBeEnabled();
  });

  it("submits once and then shows the outcome instead of the form", async () => {
    const { transport, calls } = stubTransport([response()]);
    render(<CancelAction facts={facts()} allowed cancel={transport} />);
    await fillAndSubmit();

    await waitFor(() => expect(screen.getByRole("status")).toBeInTheDocument());
    expect(calls).toHaveLength(1);
    expect(calls[0]?.reason).toBe("重复了另一张工单");
    expect(calls[0]?.expectedVersion).toBe(4);
    expect(screen.queryByLabelText("取消理由")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("停止中");
  });

  it("does not stack a second result on a double click", async () => {
    const { transport, calls } = stubTransport([response()]);
    render(<CancelAction facts={facts()} allowed cancel={transport} />);
    await userEvent.type(screen.getByLabelText("取消理由"), "理由");
    await userEvent.click(screen.getByLabelText(/我明白这会中断当前执行/));
    const button = screen.getByRole("button", { name: /请求停止这次执行/ });
    await userEvent.dblClick(button);

    await waitFor(() => expect(screen.getByRole("status")).toBeInTheDocument());
    expect(calls).toHaveLength(1);
    expect(screen.getAllByRole("status")).toHaveLength(1);
  });

  it("keeps the command key across a retry so the server replays", async () => {
    const network = apiError("INTERNAL", 503, "unavailable");
    const { transport, calls } = stubTransport([network, response()]);
    render(<CancelAction facts={facts()} allowed cancel={transport} />);
    await fillAndSubmit();

    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    // The form stays open after a retryable failure and the acknowledgement stays
    // ticked, so the second press reuses the same command key and the server
    // answers with the first attempt's result instead of writing a second intent.
    expect(screen.getByLabelText(/我明白这会中断当前执行/)).toBeChecked();
    await userEvent.click(screen.getByRole("button", { name: /请求停止这次执行/ }));

    await waitFor(() => expect(screen.getByRole("status")).toBeInTheDocument());
    expect(calls).toHaveLength(2);
    expect(calls[0]?.commandKey).toBe(calls[1]?.commandKey);
  });

  it("asks the page to reload when the order moved underneath", async () => {
    const onReload = vi.fn();
    const { transport } = stubTransport([apiError("STALE_VERSION", 409, "conflict")]);
    render(<CancelAction facts={facts()} allowed cancel={transport} onReload={onReload} />);
    await fillAndSubmit();

    await waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("alert")).toHaveTextContent("刷新");
  });

  it("shows the repeat notice when the server says it already existed", async () => {
    const { transport } = stubTransport([
      response({ alreadyRequested: true, attempts: 2, disposition: "stop-requested" }),
    ]);
    render(<CancelAction facts={facts()} allowed cancel={transport} />);
    await fillAndSubmit();

    await waitFor(() => expect(screen.getByRole("status")).toBeInTheDocument());
    expect(screen.getByRole("status")).toHaveTextContent("没有产生新的取消记录");
  });

  it("hides the form entirely when the caller may not act", () => {
    const { transport } = stubTransport([]);
    render(<CancelAction facts={facts()} allowed={false} cancel={transport} />);
    expect(screen.getByRole("list")).toHaveTextContent(CANCEL_PERMISSION);
    expect(screen.queryByLabelText("取消理由")).not.toBeInTheDocument();
  });

  it("shows the closed sentence for a finished order, with no form", () => {
    const { transport } = stubTransport([]);
    render(
      <CancelAction
        facts={facts({ order: { id: ORDER_ID, state: "done", version: 2 }, run: null })}
        allowed
        cancel={transport}
      />,
    );
    expect(screen.queryByLabelText("取消理由")).not.toBeInTheDocument();
    expect(screen.getByText(/现在不需要也不能发出取消请求/)).toBeInTheDocument();
  });

  it("renders the slot line so a waiting cancel cannot be read as done", async () => {
    const { transport } = stubTransport([response({ leaseReleased: false })]);
    render(<CancelAction facts={facts()} allowed cancel={transport} />);
    await fillAndSubmit();

    await waitFor(() => expect(screen.getByRole("status")).toBeInTheDocument());
    expect(screen.getByText(/仍被占用，等退出证明/)).toBeInTheDocument();
  });

  it("says the slot is free when the queue entry was dropped", async () => {
    const { transport } = stubTransport([
      response({ disposition: "canceled-unclaimed", runState: null, leaseReleased: true }),
    ]);
    render(<CancelAction facts={facts()} allowed cancel={transport} />);
    await fillAndSubmit();

    await waitFor(() => expect(screen.getByRole("status")).toBeInTheDocument());
    expect(screen.getByText("已释放")).toBeInTheDocument();
  });
});

// --------------------------------------------------------------------------
// The transport
// --------------------------------------------------------------------------

describe("the transport", () => {
  function fakeFetch(
    body: unknown,
    init: { status?: number; requestId?: string } = {},
  ): { fetch: typeof globalThis.fetch; seen: Array<{ url: string; init?: RequestInit }> } {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, requestInit?: RequestInit) => {
      seen.push({ url: String(input), init: requestInit });
      const status = init.status ?? 200;
      return new Response(JSON.stringify(body), {
        status,
        headers: {
          "content-type": "application/json",
          ...(init.requestId === undefined ? {} : { "x-request-id": init.requestId }),
        },
      });
    }) as typeof globalThis.fetch;
    return { fetch: fetchImpl, seen };
  }

  it("posts to the project-scoped cancel route with the version and key", async () => {
    const { fetch, seen } = fakeFetch({ result: response() });
    const transport = createCancelTransport({ projectId: PROJECT_ID, fetch });
    const result = await transport(ORDER_ID, {
      expectedVersion: 4,
      reason: "理由",
      commandKey: "key-1",
    });

    expect(seen[0]?.url).toContain(`/projects/${PROJECT_ID}/work-orders/${ORDER_ID}/cancel`);
    expect(seen[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(seen[0]?.init?.body))).toEqual({
      expectedVersion: 4,
      reason: "理由",
      commandKey: "key-1",
    });
    expect(result.requestId).toBe("req-0001");
    expect(result.workOrderVersion).toBe(5);
  });

  it("accepts the server's `version` field as well as `workOrderVersion`", async () => {
    const { fetch } = fakeFetch({
      result: { ...response(), version: 7, workOrderVersion: undefined },
    });
    const transport = createCancelTransport({ projectId: PROJECT_ID, fetch });
    const result = await transport(ORDER_ID, { expectedVersion: 4, reason: "理由", commandKey: "k" });
    expect(result.workOrderVersion).toBe(7);
  });

  it("falls back to a waiting disposition for an unknown value", async () => {
    const { fetch } = fakeFetch({ result: { ...response(), disposition: "something-new" } });
    const transport = createCancelTransport({ projectId: PROJECT_ID, fetch });
    const result = await transport(ORDER_ID, { expectedVersion: 4, reason: "理由", commandKey: "k" });
    // Waiting is the safe guess: it never claims the work has stopped.
    expect(result.disposition).toBe("stop-requested");
    expect(describeCancelOutcome(result).waiting).toBe(true);
  });

  it("turns an error body into an ApiRequestError with the request id", async () => {
    const { fetch } = fakeFetch(
      { code: "CONFLICT", message: "工单已经取消过了" },
      { status: 409, requestId: "req-hdr" },
    );
    const transport = createCancelTransport({ projectId: PROJECT_ID, fetch });
    await expect(
      transport(ORDER_ID, { expectedVersion: 4, reason: "理由", commandKey: "k" }),
    ).rejects.toMatchObject({ code: "CONFLICT", status: 409, message: "工单已经取消过了" });
  });

  it("refuses a response without a request id, because the outcome is unknowable", async () => {
    const { fetch } = fakeFetch({ result: { ...response(), requestId: "" } });
    const transport = createCancelTransport({ projectId: PROJECT_ID, fetch });
    await expect(
      transport(ORDER_ID, { expectedVersion: 4, reason: "理由", commandKey: "k" }),
    ).rejects.toMatchObject({ status: 500 });
  });

  it("needs a real project uuid up front", () => {
    expect(() => createCancelTransport({ projectId: "nope" })).toThrow(TypeError);
    expect(() => createCancelTransport({ projectId: PROJECT_ID })).not.toThrow();
  });
});

// --------------------------------------------------------------------------
// The route
// --------------------------------------------------------------------------

describe("the route", () => {
  it("mounts at a path that names the order", () => {
    const route = createCancelRoute({ facts: facts(), allowed: true });
    expect(route.path).toBe("/work-orders/:workOrderId/cancel");
    expect(route.label).toBe("取消工单");
    expect(route.order).toBe(8);
  });

  it("can be remounted elsewhere", () => {
    const route = createCancelRoute({ facts: facts(), allowed: true, path: "/x/:id", label: "取消" });
    expect(route.path).toBe("/x/:id");
    expect(route.label).toBe("取消");
  });

  it("exposes the refetch key the page uses after a cancel", () => {
    expect(CANCEL_QUERY_KEY).toEqual(["work-orders", "detail"]);
  });
});

// --------------------------------------------------------------------------
// Vocabulary guards
// --------------------------------------------------------------------------

describe("vocabulary guards", () => {
  it("labels every order state it names", () => {
    for (const state of ["draft", "ready", "queued", "running", "waiting_input", "canceling", "review", "blocked", "failed", "done", "canceled"]) {
      expect(ORDER_STATE_LABELS[state], state).toBeTruthy();
    }
  });
});
