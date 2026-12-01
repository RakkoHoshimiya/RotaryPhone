// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import {
  HUMAN_START_PERMISSION,
  HUMAN_START_QUERY_KEY,
  HumanStartAction,
  MANUAL_MODE,
  MAX_START_NOTE_LENGTH,
  MODE_LABELS,
  STARTABLE_STATES,
  STARTED_STATE,
  classifyStartFailure,
  createHumanStartRoute,
  createHumanStartTransport,
  formatStartTime,
  mintStartKey,
  startAvailability,
  startedNotice,
  validateStartNote,
  type HumanStartResponse,
  type HumanStartTransport,
  type StartableOrder,
} from "@rotaryphone/web/work-orders/human-start-action";
import { ApiRequestError } from "@rotaryphone/web/http";

afterEach(() => {
  cleanup();
});

function order(overrides: Partial<StartableOrder> = {}): StartableOrder {
  return {
    id: "wo-1",
    mode: MANUAL_MODE,
    state: "ready",
    version: 3,
    ...overrides,
  };
}

function response(overrides: Partial<HumanStartResponse> = {}): HumanStartResponse {
  return {
    workOrderId: "wo-1",
    fromState: "ready",
    toState: "running",
    version: 4,
    startedAt: "2026-11-30T02:00:00.000Z",
    startedBy: "alice",
    replayed: false,
    ...overrides,
  };
}

function recorder(next: () => Promise<HumanStartResponse>): HumanStartTransport & {
  calls: { expectedVersion: number; note?: string; commandKey: string }[];
} {
  const calls: { expectedVersion: number; note?: string; commandKey: string }[] = [];
  const fn = (async (request) => {
    calls.push(request);
    return next();
  }) as HumanStartTransport & { calls: typeof calls };
  fn.calls = calls;
  return fn;
}

describe("RP-U33 vocabulary", () => {
  it("only ever offers the button from ready", () => {
    expect([...STARTABLE_STATES]).toEqual(["ready"]);
  });

  it("names the started state the server moves to", () => {
    expect(STARTED_STATE).toBe("running");
  });

  it("matches the column value the server stores for a person-worked order", () => {
    expect(MANUAL_MODE).toBe("manual");
    expect(MODE_LABELS[MANUAL_MODE]).toBe("人工执行");
    expect(MODE_LABELS["agent"]).toBe("自动执行");
  });

  it("names the capability the button needs", () => {
    expect(HUMAN_START_PERMISSION).toBe("workOrder.human");
  });

  it("shares a query key for the order detail refetch", () => {
    expect(HUMAN_START_QUERY_KEY).toEqual(["work-orders", "detail"]);
  });
});

describe("RP-U33 availability", () => {
  it("offers the button for a ready manual order", () => {
    const availability = startAvailability(order(), true);
    expect(availability.startable).toBe(true);
    expect(availability.reason).toBeNull();
  });

  it("refuses an agent order and says why", () => {
    const availability = startAvailability(order({ mode: "agent" }), true);
    expect(availability.startable).toBe(false);
    expect(availability.reason).toContain("自动执行");
    expect(availability.reason).toContain("队列");
    expect(availability.forbidden).toBe(false);
  });

  it("refuses an already-running order", () => {
    const availability = startAvailability(order({ state: "running" }), true);
    expect(availability.startable).toBe(false);
    expect(availability.reason).toContain("已经开始");
  });

  it("refuses a draft with a reason about publishing", () => {
    expect(startAvailability(order({ state: "draft" }), true).reason).toContain("草稿");
  });

  it("refuses a finished order", () => {
    expect(startAvailability(order({ state: "done" }), true).reason).toContain("已完成");
    expect(startAvailability(order({ state: "canceled" }), true).reason).toContain("已取消");
  });

  it("refuses without the permission and names the capability", () => {
    const availability = startAvailability(order(), false);
    expect(availability.startable).toBe(false);
    expect(availability.forbidden).toBe(true);
    expect(availability.reason).toContain(HUMAN_START_PERMISSION);
  });

  it("checks the mode before the permission, so an agent order is never a permission problem", () => {
    const availability = startAvailability(order({ mode: "agent" }), false);
    expect(availability.forbidden).toBe(false);
    expect(availability.reason).toContain("自动执行");
  });
});

describe("RP-U33 note", () => {
  it("accepts an empty note", () => {
    expect(validateStartNote("")).toBeNull();
    expect(validateStartNote("   ")).toBeNull();
  });

  it("refuses a note over the server's limit", () => {
    expect(validateStartNote("字".repeat(MAX_START_NOTE_LENGTH + 1))).toContain(
      String(MAX_START_NOTE_LENGTH),
    );
  });

  it("counts trimmed characters", () => {
    expect(validateStartNote(" x ")).toBeNull();
  });
});

describe("RP-U33 the click starts once", () => {
  it("submits the version the page read", async () => {
    const user = userEvent.setup();
    const transport = recorder(async () => response());
    render(<HumanStartAction workOrder={order({ version: 7 })} canStart start={transport} />);

    await user.click(screen.getByTestId("human-start-submit"));

    await screen.findByTestId("human-start-running");
    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0]?.expectedVersion).toBe(7);
    expect(typeof transport.calls[0]?.commandKey).toBe("string");
    expect(transport.calls[0]?.commandKey.length).toBeGreaterThan(8);
  });

  it("sends one request when the button is double-clicked", async () => {
    const user = userEvent.setup();
    // A holder, not a bare `let`: TypeScript narrows a closure-assigned variable to
    // `never` at the call site and the release would stop type-checking.
    const gate: { release: ((value: HumanStartResponse) => void) | null } = { release: null };
    const pending = new Promise<HumanStartResponse>((resolve) => {
      gate.release = resolve;
    });
    const transport = recorder(async () => pending);
    render(<HumanStartAction workOrder={order()} canStart start={transport} />);

    const button = screen.getByTestId("human-start-submit");
    await user.click(button);
    await user.click(button);
    await user.click(button);
    gate.release?.(response());

    await screen.findByTestId("human-start-running");
    expect(transport.calls).toHaveLength(1);
  });

  it("reuses one command key when a failed attempt is retried", async () => {
    const user = userEvent.setup();
    let attempt = 0;
    const transport = recorder(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new ApiRequestError({
          code: "INTERNAL",
          status: 500,
          kind: "server",
          message: "服务暂时不可用",
          retryable: true,
        });
      }
      return response();
    });
    render(<HumanStartAction workOrder={order()} canStart start={transport} />);

    await user.click(screen.getByTestId("human-start-submit"));
    await screen.findByTestId("human-start-failure");
    await user.click(screen.getByTestId("human-start-submit"));
    await screen.findByTestId("human-start-running");

    expect(transport.calls).toHaveLength(2);
    expect(transport.calls[0]?.commandKey).toBe(transport.calls[1]?.commandKey);
  });

  it("shows running and takes the button away after a start", async () => {
    const user = userEvent.setup();
    const transport = recorder(async () => response());
    let changed: HumanStartResponse | null = null;
    render(
      <HumanStartAction
        workOrder={order()}
        canStart
        start={transport}
        onChanged={(result) => {
          changed = result;
        }}
      />,
    );

    await user.click(screen.getByTestId("human-start-submit"));

    const running = await screen.findByTestId("human-start-running");
    expect(running.textContent).toContain("运行中");
    expect(screen.queryByTestId("human-start-submit")).toBeNull();
    expect(changed).not.toBeNull();
    expect((changed as HumanStartResponse | null)?.toState).toBe("running");
  });

  it("shows the server's start time rather than the local clock", async () => {
    const user = userEvent.setup();
    const transport = recorder(async () => response({ startedAt: "2026-01-02T03:04:05.000Z" }));
    render(<HumanStartAction workOrder={order()} canStart start={transport} />);

    await user.click(screen.getByTestId("human-start-submit"));

    const shown = await screen.findByTestId("human-start-started-at");
    expect(shown.textContent).toBe(formatStartTime("2026-01-02T03:04:05.000Z"));
  });

  it("passes the trimmed note when one is written", async () => {
    const user = userEvent.setup();
    const transport = recorder(async () => response());
    render(<HumanStartAction workOrder={order()} canStart start={transport} />);

    await user.type(screen.getByTestId("human-start-note"), "  今天下午开始  ");
    await user.click(screen.getByTestId("human-start-submit"));

    await screen.findByTestId("human-start-running");
    expect(transport.calls[0]?.note).toBe("今天下午开始");
  });

  it("omits the note entirely when it is blank", async () => {
    const user = userEvent.setup();
    const transport = recorder(async () => response());
    render(<HumanStartAction workOrder={order()} canStart start={transport} />);

    await user.click(screen.getByTestId("human-start-submit"));
    await screen.findByTestId("human-start-running");

    expect(transport.calls[0]).not.toHaveProperty("note");
  });
});

describe("RP-U33 nobody else can start it", () => {
  it("renders no usable button for a read-only caller", async () => {
    render(<HumanStartAction workOrder={order()} canStart={false} start={recorder(async () => response())} />);
    expect(await screen.findByTestId("human-start-submit")).toBeDisabled();
    expect(screen.getByTestId("human-start-refusal").textContent).toContain("workOrder.human");
  });

  it("renders no usable button for an agent order", async () => {
    render(
      <HumanStartAction
        workOrder={order({ mode: "agent" })}
        canStart
        start={recorder(async () => response())}
      />,
    );
    expect(await screen.findByTestId("human-start-submit")).toBeDisabled();
    expect(screen.getByTestId("human-start-refusal").textContent).toContain("自动执行");
  });

  it("will not self-grant the permission from the presence of a transport", () => {
    const availability = startAvailability(order(), false);
    expect(availability.startable).toBe(false);
  });

  it("does not call the server when the button is disabled", async () => {
    const user = userEvent.setup();
    const transport = recorder(async () => response());
    render(<HumanStartAction workOrder={order({ mode: "agent" })} canStart start={transport} />);

    await user.click(screen.getByTestId("human-start-submit"));

    expect(transport.calls).toHaveLength(0);
  });
});

describe("RP-U33 conflicts reload instead of retrying", () => {
  it("turns a stale version into a reload request", async () => {
    const user = userEvent.setup();
    const transport = recorder(async () => {
      throw new ApiRequestError({
        code: "STALE_VERSION",
        status: 409,
        kind: "conflict",
        message: "工单已被修改（当前版本 5），请刷新后重试",
        retryable: true,
      });
    });
    let reloads = 0;
    render(
      <HumanStartAction
        workOrder={order()}
        canStart
        start={transport}
        onReload={() => {
          reloads += 1;
        }}
      />,
    );

    await user.click(screen.getByTestId("human-start-submit"));

    const failure = await screen.findByTestId("human-start-failure");
    expect(failure.textContent).toContain("刷新");
    await waitFor(() => expect(reloads).toBe(1));
  });

  it("treats a 409 conflict as somebody else starting it", () => {
    const failure = classifyStartFailure(
      new ApiRequestError({
        code: "CONFLICT",
        status: 409,
        kind: "conflict",
        message: "工单当前处于 running，不能从这个入口开始",
        retryable: false,
      }),
    );
    expect(failure.reloadRequired).toBe(true);
    expect(failure.retryable).toBe(false);
    expect(failure.message).toContain("不能从这个入口开始");
  });

  it("explains an unfinished dependency without asking for a reload", () => {
    const failure = classifyStartFailure(
      new ApiRequestError({
        code: "DEPENDENCY_NOT_READY",
        status: 409,
        kind: "conflict",
        message: "还有 2 个前置工单没有完成",
        retryable: false,
      }),
    );
    expect(failure.reloadRequired).toBe(false);
    expect(failure.message).toContain("前置工单");
  });

  it("keeps a forbidden message verbatim", () => {
    const failure = classifyStartFailure(
      new ApiRequestError({
        code: "FORBIDDEN",
        status: 403,
        kind: "forbidden",
        message: "人工开工只能由本人发起，受托服务不能代签",
        retryable: false,
      }),
    );
    expect(failure.kind).toBe("forbidden");
    expect(failure.message).toBe("人工开工只能由本人发起，受托服务不能代签");
  });

  it("asks for a reload after an ambiguous network failure", () => {
    const failure = classifyStartFailure(
      new ApiRequestError({ code: "NETWORK", status: 0, kind: "network", message: "offline", retryable: true }),
    );
    expect(failure.kind).toBe("offline");
    expect(failure.reloadRequired).toBe(true);
  });

  it("offers a retry for a server error", () => {
    const failure = classifyStartFailure(
      new ApiRequestError({ code: "INTERNAL", status: 500, kind: "server", message: "boom", retryable: true }),
    );
    expect(failure.reloadRequired).toBe(false);
    expect(failure.retryable).toBe(true);
  });

  it("renders a reload button when the page can reload", async () => {
    const user = userEvent.setup();
    const transport = recorder(async () => {
      throw new ApiRequestError({
        code: "STALE_VERSION",
        status: 409,
        kind: "conflict",
        message: "工单已被修改",
        retryable: true,
      });
    });
    render(<HumanStartAction workOrder={order()} canStart start={transport} onReload={() => {}} />);
    await user.click(screen.getByTestId("human-start-submit"));
    expect(await screen.findByTestId("human-start-reload")).toBeInTheDocument();
  });
});

describe("RP-U33 transport", () => {
  it("posts to the project-scoped human-start path", async () => {
    const seen: { url: string; method: string; body: Record<string, unknown> }[] = [];
    const start = createHumanStartTransport({
      projectId: "11111111-1111-4111-8111-111111111111",
      workOrderId: "wo-1",
      basePrefix: "/api/v1",
      fetch: async (url, init) => {
        seen.push({
          url: String(url),
          method: String(init?.method),
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        });
        return new Response(JSON.stringify(response()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const result = await start({ expectedVersion: 3, commandKey: "k-1", note: "开始" });

    expect(seen[0]?.url).toBe(
      "/api/v1/projects/11111111-1111-4111-8111-111111111111/work-orders/wo-1/human-start",
    );
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.body).toEqual({ expectedVersion: 3, commandKey: "k-1", note: "开始" });
    expect(result.toState).toBe("running");
  });

  it("accepts a response wrapped in a result envelope", async () => {
    const start = createHumanStartTransport({
      projectId: "11111111-1111-4111-8111-111111111111",
      workOrderId: "wo-1",
      fetch: async () =>
        new Response(JSON.stringify({ result: response({ replayed: true }) }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    const result = await start({ expectedVersion: 3, commandKey: "k-1" });
    expect(result.replayed).toBe(true);
  });

  it("surfaces the server code on a refusal", async () => {
    const start = createHumanStartTransport({
      projectId: "11111111-1111-4111-8111-111111111111",
      workOrderId: "wo-1",
      fetch: async () => new Response(JSON.stringify({ code: "CONFLICT", message: "不能开始" }), { status: 409 }),
    });
    await expect(start({ expectedVersion: 3, commandKey: "k-1" })).rejects.toMatchObject({
      code: "CONFLICT",
      status: 409,
    });
  });

  it("refuses a project id that is not a uuid", () => {
    expect(() =>
      createHumanStartTransport({ projectId: "proj-1", workOrderId: "wo-1" }),
    ).toThrow(TypeError);
  });

  it("refuses an empty work order id", () => {
    expect(() =>
      createHumanStartTransport({
        projectId: "11111111-1111-4111-8111-111111111111",
        workOrderId: "  ",
      }),
    ).toThrow(TypeError);
  });
});

describe("RP-U33 notices and formatting", () => {
  it("says a replay did not start anything twice", () => {
    const notice = startedNotice(response({ replayed: true, startedBy: "alice" }));
    expect(notice).toContain("重复回放");
    expect(notice).toContain("alice");
  });

  it("says who started it and when", () => {
    const notice = startedNotice(response({ startedAt: "2026-11-30T02:00:00.000Z" }));
    expect(notice).toContain("运行中");
    expect(notice).toContain("2026-11");
  });

  it("falls back to the raw value instead of inventing a time", () => {
    expect(formatStartTime("not-a-date")).toBe("not-a-date");
    expect(formatStartTime("")).toBe("未知时间");
  });

  it("mints a fresh key per call", () => {
    expect(mintStartKey()).not.toBe(mintStartKey());
  });

  it("builds a route with a stable path", () => {
    const route = createHumanStartRoute({ workOrder: order(), canStart: true, start: recorder(async () => response()) });
    expect(route.path).toBe("/work-orders/:workOrderId/start");
    expect(route.label).toBe("开始工单");
  });
});
