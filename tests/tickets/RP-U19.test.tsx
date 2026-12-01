// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import {
  ACTIVE_RUN_STATES,
  DISPATCHABLE_STATES,
  DISPATCH_PERMISSION,
  DISPATCH_QUERY_KEY,
  DispatchAction,
  MAX_DISPATCH_NOTE_LENGTH,
  QUEUED_RUN_STATE,
  RUN_STATE_LABELS,
  classifyDispatchFailure,
  createDispatchTransport,
  dispatchAvailability,
  dispatchPath,
  dispatchedNotice,
  formatEnqueuedAt,
  mintDispatchKey,
  shortHash,
  summarizeDispatch,
  type DispatchOrderFacts,
  type DispatchResponse,
  type DispatchTransport,
} from "@rotaryphone/web/work-orders/dispatch-action";
import { ApiRequestError } from "@rotaryphone/web/http";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";

afterEach(() => {
  cleanup();
});

function facts(overrides: Partial<DispatchOrderFacts> = {}): DispatchOrderFacts {
  return {
    order: { id: "wo-1", key: "WO-001", state: "ready", version: 3, generation: 1 },
    package: {
      packageId: "pkg-1",
      kind: "delivery",
      revision: 2,
      sha256: "a".repeat(64),
      frozenRevisions: [],
    },
    baseline: {
      repositoryId: "repo-1",
      repositoryName: "rotaryphone",
      ref: "main",
      sha: "c1".repeat(20),
    },
    instance: {
      instanceId: "inst-1",
      name: "runner-a",
      kind: "codex",
      configVersion: 4,
      model: "gpt-5-codex",
    },
    dependencies: { total: 2, finished: 2 },
    ...overrides,
  };
}

function response(overrides: Partial<DispatchResponse> = {}): DispatchResponse {
  return {
    runId: "run-1",
    workOrderId: "wo-1",
    state: QUEUED_RUN_STATE,
    queueSeq: "42",
    specHash: "b".repeat(64),
    enqueuedAt: "2026-11-30T02:00:00.000Z",
    workOrderVersion: 4,
    reused: false,
    ...overrides,
  };
}

type RecordedRequest = {
  expectedVersion: number;
  generation: number;
  note?: string;
  commandKey: string;
};

/** A transport that records every call and answers with a fixed response. */
function recorder(
  next: () => Promise<DispatchResponse> = async () => response(),
): DispatchTransport & { calls: { orderId: string; request: RecordedRequest }[] } {
  const calls: { orderId: string; request: RecordedRequest }[] = [];
  const fn = (async (orderId: string, request: RecordedRequest) => {
    calls.push({ orderId, request });
    return next();
  }) as DispatchTransport & { calls: typeof calls };
  fn.calls = calls;
  return fn;
}

function apiError(
  code: "STALE_VERSION" | "CONFLICT" | "FORBIDDEN" | "DEPENDENCY_NOT_READY",
  message = "",
): ApiRequestError {
  return new ApiRequestError({
    code,
    status: code === "FORBIDDEN" ? 403 : 409,
    kind: code === "FORBIDDEN" ? "forbidden" : "conflict",
    message,
    retryable: false,
  });
}

/**
 * The three acceptance lines of RP-U19, restated so a reader can check them
 * against the tests below:
 *
 * 1. a double click comes back as the same run — `inFlight` ref plus one command
 *    key per attempt, and the server replays the receipt;
 * 2. no selected instance produces an explicit sentence, not a dead button;
 * 3. before a runner claims the run, the screen says 排队中 and never 运行中.
 */
describe("RP-U19 vocabulary", () => {
  it("names the permission the server checks", () => {
    expect(DISPATCH_PERMISSION).toBe("workOrder.dispatch");
  });

  it("only dispatches from ready", () => {
    expect([...DISPATCHABLE_STATES]).toEqual(["ready"]);
  });

  it("treats queued as a live run that blocks a second dispatch", () => {
    expect([...ACTIVE_RUN_STATES]).toEqual(["queued", "claimed", "running", "stopping"]);
  });

  it("labels every run state the API can report", () => {
    for (const state of ["queued", "claimed", "running", "stopping", "finished", "lost", "canceled"]) {
      expect(RUN_STATE_LABELS[state]).toBeTruthy();
    }
    expect(RUN_STATE_LABELS[QUEUED_RUN_STATE]).toBe("排队中");
  });

  it("shares one refetch key with the order detail page", () => {
    expect([...DISPATCH_QUERY_KEY]).toEqual(["work-orders", "detail"]);
  });

  it("matches the server's note budget", () => {
    expect(MAX_DISPATCH_NOTE_LENGTH).toBe(500);
  });
});

describe("RP-U19 availability", () => {
  it("allows a ready order with a package, baseline and instance", () => {
    expect(dispatchAvailability(facts(), true)).toEqual({
      dispatchable: true,
      blockers: [],
      forbidden: false,
    });
  });

  it("refuses without the dispatch permission and says which capability is missing", () => {
    const result = dispatchAvailability(facts(), false);
    expect(result.dispatchable).toBe(false);
    expect(result.forbidden).toBe(true);
    expect(result.blockers[0]).toContain("workOrder.dispatch");
  });

  it("refuses an order that is not ready", () => {
    const result = dispatchAvailability(
      facts({ order: { id: "wo-1", state: "draft", version: 3, generation: 1 } }),
      true,
    );
    expect(result.dispatchable).toBe(false);
    expect(result.blockers.join(" ")).toContain("只有已发布");
  });

  it("explains an order that is already in the queue differently from a draft", () => {
    const result = dispatchAvailability(
      facts({ order: { id: "wo-1", state: "queued", version: 4, generation: 1 } }),
      true,
    );
    expect(result.blockers.join(" ")).toContain("已经在队列里");
    expect(result.blockers.join(" ")).not.toContain("只有已发布");
  });

  it("refuses when an active run already exists and names it", () => {
    const result = dispatchAvailability(
      facts({ activeRun: { runId: "run-9", state: "running" } }),
      true,
    );
    expect(result.dispatchable).toBe(false);
    expect(result.blockers.join(" ")).toContain("run-9");
    expect(result.blockers.join(" ")).toContain("同一工单同时只允许一条");
  });

  it("refuses when no package was ever published", () => {
    const result = dispatchAvailability(facts({ package: null }), true);
    expect(result.dispatchable).toBe(false);
    expect(result.blockers.join(" ")).toContain("还没有发布过的任务包文本");
  });

  it("refuses a frozen package revision and asks for a new one", () => {
    const result = dispatchAvailability(
      facts({
        package: {
          packageId: "pkg-1",
          kind: "delivery",
          revision: 2,
          sha256: "a".repeat(64),
          frozenRevisions: [1, 2],
        },
      }),
      true,
    );
    expect(result.dispatchable).toBe(false);
    expect(result.blockers.join(" ")).toContain("第 2 版已被冻结");
    expect(result.blockers.join(" ")).toContain("发布一个新修订");
  });

  it("does not block on a frozen revision that is not the one being dispatched", () => {
    const result = dispatchAvailability(
      facts({
        package: {
          packageId: "pkg-1",
          kind: "delivery",
          revision: 3,
          sha256: "a".repeat(64),
          frozenRevisions: [1, 2],
        },
      }),
      true,
    );
    expect(result.dispatchable).toBe(true);
  });

  it("says plainly that no instance was selected", () => {
    const result = dispatchAvailability(facts({ instance: null }), true);
    expect(result.dispatchable).toBe(false);
    expect(result.blockers).toEqual([
      "这张工单还没有选定执行实例；派工需要一个确定落在哪台机器上的实例。",
    ]);
  });

  it("refuses without a repository baseline", () => {
    const result = dispatchAvailability(facts({ baseline: null }), true);
    expect(result.dispatchable).toBe(false);
    expect(result.blockers.join(" ")).toContain("仓库基线");
  });

  it("counts the dependencies that are still open", () => {
    const result = dispatchAvailability(facts({ dependencies: { total: 3, finished: 1 } }), true);
    expect(result.dispatchable).toBe(false);
    expect(result.blockers.join(" ")).toContain("还有 2 个前置工单没有完成");
  });

  it("collects every blocker at once instead of one at a time", () => {
    const result = dispatchAvailability(
      facts({ package: null, baseline: null, instance: null }),
      false,
    );
    expect(result.blockers).toHaveLength(4);
  });
});

describe("RP-U19 confirmation summary", () => {
  it("shows the package revision, the commit and the instance", () => {
    const lines = summarizeDispatch(facts());
    const byLabel = Object.fromEntries(lines.map((line) => [line.label, line]));
    expect(byLabel["任务包"]?.value).toContain("第 2 版");
    expect(byLabel["执行基线"]?.value).toBe("rotaryphone@main");
    expect(byLabel["执行实例"]?.value).toContain("runner-a");
  });

  it("marks the gaps instead of rendering blank rows", () => {
    const byLabel = Object.fromEntries(
      summarizeDispatch(facts({ package: null, baseline: null, instance: null })).map((line) => [
        line.label,
        line,
      ]),
    );
    expect(byLabel["任务包"]?.value).toBe("尚未发布");
    expect(byLabel["执行基线"]?.value).toBe("尚未登记");
    expect(byLabel["执行实例"]?.value).toBe("尚未选定");
  });

  it("shows the dependency count so the reader sees what is left", () => {
    const byLabel = Object.fromEntries(
      summarizeDispatch(facts({ dependencies: { total: 4, finished: 1 } })).map((line) => [
        line.label,
        line,
      ]),
    );
    expect(byLabel["前置工单"]?.value).toBe("1 / 4 已完成");
    expect(byLabel["前置工单"]?.hint).toContain("挡住派工");
  });

  it("omits the dependency row when the page did not load it", () => {
    const labels = summarizeDispatch(facts({ dependencies: undefined })).map((line) => line.label);
    expect(labels).not.toContain("前置工单");
  });

  it("shortens a hash without inventing one", () => {
    expect(shortHash("a".repeat(64))).toBe("aaaaaaaaaaaa");
    expect(shortHash("abc")).toBe("abc");
  });
});

describe("RP-U19 transport", () => {
  it("targets the project-scoped dispatch endpoint with the expected body", async () => {
    const urls: string[] = [];
    const bodies: unknown[] = [];
    const transport = createDispatchTransport({
      projectId: PROJECT_ID,
      fetch: (async (input: string, init: RequestInit) => {
        urls.push(input);
        bodies.push(JSON.parse(String(init.body)));
        return {
          ok: true,
          status: 202,
          headers: new Headers({ "x-request-id": "req-1" }),
          text: async () => JSON.stringify({ result: response() }),
        };
      }) as never,
    });

    const result = await transport("wo-1", {
      expectedVersion: 3,
      generation: 1,
      commandKey: "k-1",
      note: "  先跑一遍  ",
    });

    expect(urls).toEqual([`/api/v1/projects/${PROJECT_ID}/work-orders/wo-1/dispatch`]);
    expect(bodies[0]).toEqual({
      expectedVersion: 3,
      generation: 1,
      commandKey: "k-1",
      note: "先跑一遍",
    });
    expect(result.runId).toBe("run-1");
    expect(result.state).toBe(QUEUED_RUN_STATE);
  });

  it("omits an empty note rather than sending a blank field", async () => {
    const bodies: Record<string, unknown>[] = [];
    const transport = createDispatchTransport({
      projectId: PROJECT_ID,
      fetch: (async (_input: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
        return {
          ok: true,
          status: 202,
          headers: new Headers(),
          text: async () => JSON.stringify({ result: response() }),
        };
      }) as never,
    });

    await transport("wo-1", { expectedVersion: 1, generation: 1, commandKey: "k", note: "   " });
    expect(bodies[0]).not.toHaveProperty("note");
  });

  it("reads a response whether or not it is wrapped in result", async () => {
    const transport = createDispatchTransport({
      projectId: PROJECT_ID,
      fetch: (async () => ({
        ok: true,
        status: 202,
        headers: new Headers(),
        text: async () => JSON.stringify(response({ runId: "run-flat" })),
      })) as never,
    });
    const result = await transport("wo-1", { expectedVersion: 1, generation: 1, commandKey: "k" });
    expect(result.runId).toBe("run-flat");
  });

  it("carries the reused flag through a replay", async () => {
    const transport = createDispatchTransport({
      projectId: PROJECT_ID,
      fetch: (async () => ({
        ok: true,
        status: 202,
        headers: new Headers(),
        text: async () => JSON.stringify({ result: response({ reused: true }) }),
      })) as never,
    });
    const result = await transport("wo-1", { expectedVersion: 1, generation: 1, commandKey: "k" });
    expect(result.reused).toBe(true);
  });

  it("turns a rejection into an ApiRequestError with the server's sentence", async () => {
    const transport = createDispatchTransport({
      projectId: PROJECT_ID,
      fetch: (async () => ({
        ok: false,
        status: 409,
        headers: new Headers({ "x-request-id": "req-9" }),
        text: async () =>
          JSON.stringify({
            code: "CONFLICT",
            message: "这张工单已经有一条活动运行",
            details: { code: "ACTIVE_RUN_EXISTS", runId: "run-9" },
          }),
      })) as never,
    });

    await expect(
      transport("wo-1", { expectedVersion: 1, generation: 1, commandKey: "k" }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      status: 409,
      message: "这张工单已经有一条活动运行",
      requestId: "req-9",
      details: { code: "ACTIVE_RUN_EXISTS", runId: "run-9" },
    });
  });

  it("refuses to pretend an unreadable success queued anything", async () => {
    const transport = createDispatchTransport({
      projectId: PROJECT_ID,
      fetch: (async () => ({
        ok: true,
        status: 202,
        headers: new Headers(),
        text: async () => JSON.stringify({ something: "else" }),
      })) as never,
    });
    await expect(
      transport("wo-1", { expectedVersion: 1, generation: 1, commandKey: "k" }),
    ).rejects.toMatchObject({ code: "INTERNAL", status: 500 });
  });

  it("requires a project uuid and an order id", async () => {
    expect(() => createDispatchTransport({ projectId: "not-a-uuid" })).toThrow(TypeError);
    const transport = createDispatchTransport({
      projectId: PROJECT_ID,
      fetch: (async () => ({
        ok: true,
        status: 202,
        headers: new Headers(),
        text: async () => JSON.stringify({ result: response() }),
      })) as never,
    });
    await expect(
      transport("  ", { expectedVersion: 1, generation: 1, commandKey: "k" }),
    ).rejects.toThrow(TypeError);
  });

  it("sends no bearer token when none is configured", async () => {
    let headers: Record<string, string> = {};
    const transport = createDispatchTransport({
      projectId: PROJECT_ID,
      fetch: (async (_input: string, init: RequestInit) => {
        headers = init.headers as Record<string, string>;
        return {
          ok: true,
          status: 202,
          headers: new Headers(),
          text: async () => JSON.stringify({ result: response() }),
        };
      }) as never,
    });
    await transport("wo-1", { expectedVersion: 1, generation: 1, commandKey: "k" });
    expect(headers.authorization).toBeUndefined();
  });

  it("sends the bearer token the callback returns", async () => {
    let headers: Record<string, string> = {};
    const transport = createDispatchTransport({
      projectId: PROJECT_ID,
      getAccessToken: () => "tok-1",
      fetch: (async (_input: string, init: RequestInit) => {
        headers = init.headers as Record<string, string>;
        return {
          ok: true,
          status: 202,
          headers: new Headers(),
          text: async () => JSON.stringify({ result: response() }),
        };
      }) as never,
    });
    await transport("wo-1", { expectedVersion: 1, generation: 1, commandKey: "k" });
    expect(headers.authorization).toBe("Bearer tok-1");
  });

  it("mints distinct command keys", () => {
    expect(mintDispatchKey()).not.toBe(mintDispatchKey());
  });
});

describe("RP-U19 failure classification", () => {
  it("treats a stale version as a reload, not a retry", () => {
    const failureInfo = classifyDispatchFailure(apiError("STALE_VERSION", "工单已被修改（当前版本 7）"));
    expect(failureInfo.kind).toBe("stale");
    expect(failureInfo.reloadRequired).toBe(true);
    expect(failureInfo.retryable).toBe(false);
    expect(failureInfo.message).toContain("刷新");
  });

  it("says the outcome is unknown after a dropped connection, and that a retry is safe", () => {
    const offline = classifyDispatchFailure(
      new ApiRequestError({ code: "NETWORK", status: 0, kind: "network", message: "", retryable: true }),
    );
    expect(offline.kind).toBe("offline");
    expect(offline.message).toContain("不确定");
    expect(offline.message).toContain("不会多出一条");
    expect(offline.retryable).toBe(true);
  });

  it("does not call a timeout a plain failure", () => {
    const timeout = classifyDispatchFailure(
      new ApiRequestError({ code: "TIMEOUT", status: 0, kind: "timeout", message: "", retryable: true }),
    );
    expect(timeout.kind).toBe("offline");
    expect(timeout.message).toContain("不确定");
  });

  it("passes a conflict through with the server's sentence", () => {
    const conflict = classifyDispatchFailure(apiError("CONFLICT", "这张工单已经有一条活动运行"));
    expect(conflict.kind).toBe("conflict");
    expect(conflict.message).toContain("活动运行");
    expect(conflict.reloadRequired).toBe(true);
  });

  it("passes an unmet dependency through as a condition, not a bug", () => {
    const blocked = classifyDispatchFailure(
      apiError("DEPENDENCY_NOT_READY", "前置工单 WO-002 尚未完成"),
    );
    expect(blocked.kind).toBe("conflict");
    expect(blocked.message).toContain("WO-002");
    expect(blocked.message).toContain("派工条件还没满足");
  });

  it("passes a permission refusal through verbatim", () => {
    const forbidden = classifyDispatchFailure(apiError("FORBIDDEN", "当前项目角色无权执行该操作"));
    expect(forbidden.message).toBe("当前项目角色无权执行该操作");
    expect(forbidden.reloadRequired).toBe(false);
    expect(forbidden.kind).toBe("forbidden");
  });

  it("retries a server error without asking for a reload", () => {
    const server = classifyDispatchFailure(
      new ApiRequestError({ code: "INTERNAL", status: 500, kind: "server", message: "", retryable: true }),
    );
    expect(server.kind).toBe("server");
    expect(server.retryable).toBe(true);
    expect(server.reloadRequired).toBe(false);
  });

  it("falls back to a plain sentence for anything else", () => {
    expect(classifyDispatchFailure(new Error("boom")).kind).toBe("unknown");
    expect(classifyDispatchFailure("boom").message).toContain("派工失败");
  });
});

describe("RP-U19 notices", () => {
  it("says the run is queued and that nothing runs until a claim", () => {
    const notice = dispatchedNotice(response());
    expect(notice).toContain("run-1");
    expect(notice).toContain("排队中");
    expect(notice).toContain("Runner 领取之前不会有任何执行");
  });

  it("says a replay produced no second run", () => {
    const notice = dispatchedNotice(response({ reused: true }));
    expect(notice).toContain("重复回放");
    expect(notice).toContain("没有产生第二条运行");
    expect(notice).toContain("run-1");
  });

  it("renders the queue position rather than a bare id", () => {
    expect(dispatchedNotice(response({ queueSeq: "7" }))).toContain("队列位置 7");
  });

  it("renders a time, and never invents one", () => {
    expect(formatEnqueuedAt("2026-11-30T02:00:00.000Z")).toMatch(/^2026-11-30 \d{2}:\d{2}$/);
    expect(formatEnqueuedAt("not-a-time")).toBe("not-a-time");
    expect(formatEnqueuedAt("")).toBe("未知时间");
  });

  it("builds the order-scoped path", () => {
    expect(dispatchPath("wo-1")).toBe("/work-orders/wo-1/dispatch");
  });
});

describe("RP-U19 the dispatch action", () => {
  it("will not submit until the reader confirms the frozen facts", async () => {
    const user = userEvent.setup();
    const transport = recorder();
    render(<DispatchAction facts={facts()} allowed dispatch={transport} />);

    const submit = screen.getByTestId("dispatch-action-submit");
    expect(submit).toBeDisabled();
    await user.click(screen.getByTestId("dispatch-action-acknowledge"));
    expect(submit).toBeEnabled();
    expect(transport.calls).toHaveLength(0);
  });

  it("shows the package revision, commit and instance before the button is live", () => {
    render(<DispatchAction facts={facts()} allowed dispatch={recorder()} />);
    expect(screen.getByTestId("dispatch-action-summary-任务包")).toHaveTextContent("第 2 版");
    expect(screen.getByTestId("dispatch-action-summary-执行基线")).toHaveTextContent("rotaryphone@main");
    expect(screen.getByTestId("dispatch-action-summary-执行实例")).toHaveTextContent("runner-a");
  });

  it("dispatches once with the version and generation it was rendered with", async () => {
    const user = userEvent.setup();
    const transport = recorder();
    const changed: DispatchResponse[] = [];
    render(
      <DispatchAction
        facts={facts()}
        allowed
        dispatch={transport}
        onChanged={(result) => changed.push(result)}
      />,
    );

    await user.click(screen.getByTestId("dispatch-action-acknowledge"));
    await user.click(screen.getByTestId("dispatch-action-submit"));

    await waitFor(() => expect(transport.calls).toHaveLength(1));
    expect(transport.calls[0]?.orderId).toBe("wo-1");
    expect(transport.calls[0]?.request.expectedVersion).toBe(3);
    expect(transport.calls[0]?.request.generation).toBe(1);
    expect(changed).toHaveLength(1);
  });

  it("sends a double click through as one dispatch and shows the same run", async () => {
    const user = userEvent.setup();
    const transport = recorder(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return response();
    });
    render(<DispatchAction facts={facts()} allowed dispatch={transport} />);

    await user.click(screen.getByTestId("dispatch-action-acknowledge"));
    const submit = screen.getByTestId("dispatch-action-submit");
    await user.click(submit);
    await user.click(submit);

    await waitFor(() => expect(screen.getByTestId("dispatch-action-run-id")).toBeInTheDocument());
    expect(transport.calls).toHaveLength(1);
    expect(screen.getByTestId("dispatch-action-run-id")).toHaveTextContent("run-1");
  });

  it("keeps the button gone after the run lands", async () => {
    const user = userEvent.setup();
    render(<DispatchAction facts={facts()} allowed dispatch={recorder()} />);

    await user.click(screen.getByTestId("dispatch-action-acknowledge"));
    await user.click(screen.getByTestId("dispatch-action-submit"));

    await waitFor(() => expect(screen.getByTestId("dispatch-action-run")).toBeInTheDocument());
    expect(screen.queryByTestId("dispatch-action-submit")).not.toBeInTheDocument();
  });

  it("reuses the same command key after a dropped connection", async () => {
    const user = userEvent.setup();
    let attempt = 0;
    const keys: string[] = [];
    const transport = (async (_orderId: string, request: RecordedRequest) => {
      keys.push(request.commandKey);
      attempt += 1;
      if (attempt === 1) {
        throw new ApiRequestError({
          code: "NETWORK",
          status: 0,
          kind: "network",
          message: "",
          retryable: true,
        });
      }
      return response();
    }) as DispatchTransport;
    render(<DispatchAction facts={facts()} allowed dispatch={transport} />);

    await user.click(screen.getByTestId("dispatch-action-acknowledge"));
    await user.click(screen.getByTestId("dispatch-action-submit"));
    await waitFor(() => expect(screen.getByTestId("dispatch-action-failure")).toBeInTheDocument());
    expect(screen.getByTestId("dispatch-action-failure-message")).toHaveTextContent("不确定");

    await user.click(screen.getByTestId("dispatch-action-submit"));
    await waitFor(() => expect(screen.getByTestId("dispatch-action-run-id")).toBeInTheDocument());
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it("mints a new command key once the previous dispatch succeeded", async () => {
    const user = userEvent.setup();
    const keys: string[] = [];
    const transport = (async (_orderId: string, request: RecordedRequest) => {
      keys.push(request.commandKey);
      return response({ runId: `run-${keys.length}` });
    }) as DispatchTransport;

    const first = render(<DispatchAction facts={facts()} allowed dispatch={transport} />);
    await user.click(screen.getByTestId("dispatch-action-acknowledge"));
    await user.click(screen.getByTestId("dispatch-action-submit"));
    await waitFor(() => expect(screen.getByTestId("dispatch-action-run-id")).toHaveTextContent("run-1"));
    first.unmount();

    render(<DispatchAction facts={facts()} allowed dispatch={transport} />);
    await user.click(screen.getByTestId("dispatch-action-acknowledge"));
    await user.click(screen.getByTestId("dispatch-action-submit"));
    await waitFor(() => expect(screen.getByTestId("dispatch-action-run-id")).toHaveTextContent("run-2"));

    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("names the missing instance instead of showing a dead button", () => {
    render(<DispatchAction facts={facts({ instance: null })} allowed dispatch={recorder()} />);
    expect(screen.getByTestId("dispatch-action-blocked")).toHaveTextContent("还没有选定执行实例");
    expect(screen.queryByTestId("dispatch-action-submit")).not.toBeInTheDocument();
  });

  it("names a frozen package as the blocker", () => {
    render(
      <DispatchAction
        facts={facts({
          package: {
            packageId: "pkg-1",
            kind: "delivery",
            revision: 2,
            sha256: "a".repeat(64),
            frozenRevisions: [2],
          },
        })}
        allowed
        dispatch={recorder()}
      />,
    );
    expect(screen.getByTestId("dispatch-action-blocked")).toHaveTextContent("第 2 版已被冻结");
  });

  it("names the missing permission and still lets the reader see the conditions", () => {
    render(<DispatchAction facts={facts()} allowed={false} dispatch={recorder()} />);
    expect(screen.getByTestId("dispatch-action-blocked")).toHaveTextContent("workOrder.dispatch");
    expect(screen.getByTestId("dispatch-action-summary-执行实例")).toHaveTextContent("runner-a");
  });

  it("shows an existing run as queued and never as running", () => {
    render(
      <DispatchAction
        facts={facts({ activeRun: { runId: "run-9", state: "queued" } })}
        allowed
        dispatch={recorder()}
      />,
    );
    expect(screen.getByTestId("dispatch-action-run-state")).toHaveTextContent("排队中");
    expect(screen.getByTestId("dispatch-action-run-state")).not.toHaveTextContent("运行中");
    expect(screen.getByTestId("dispatch-action-queued")).toHaveTextContent("等待 Runner 领取");
  });

  it("does not describe a claimed run as still waiting for a claim", () => {
    render(
      <DispatchAction
        facts={facts({ activeRun: { runId: "run-9", state: "claimed" } })}
        allowed
        dispatch={recorder()}
      />,
    );
    expect(screen.getByTestId("dispatch-action-run-state")).toHaveTextContent("已被领取");
    expect(screen.queryByTestId("dispatch-action-queued")).not.toBeInTheDocument();
  });

  it("shows the queue position and the replay sentence after a replay", async () => {
    const user = userEvent.setup();
    render(
      <DispatchAction facts={facts()} allowed dispatch={recorder(async () => response({ reused: true }))} />,
    );

    await user.click(screen.getByTestId("dispatch-action-acknowledge"));
    await user.click(screen.getByTestId("dispatch-action-submit"));

    await waitFor(() =>
      expect(screen.getByTestId("dispatch-action-run-notice")).toHaveTextContent("没有产生第二条运行"),
    );
    expect(screen.getByTestId("dispatch-action-enqueued-at")).toHaveTextContent(/^2026-11-30/);
  });

  it("offers a reload on a stale version and keeps the note", async () => {
    const user = userEvent.setup();
    let reloads = 0;
    const transport = (async () => {
      throw apiError("STALE_VERSION", "工单已被修改（当前版本 7）");
    }) as DispatchTransport;
    render(
      <DispatchAction facts={facts()} allowed dispatch={transport} onReload={() => (reloads += 1)} />,
    );

    await user.type(screen.getByTestId("dispatch-action-note"), "先跑一遍");
    await user.click(screen.getByTestId("dispatch-action-acknowledge"));
    await user.click(screen.getByTestId("dispatch-action-submit"));

    await waitFor(() => expect(screen.getByTestId("dispatch-action-failure")).toBeInTheDocument());
    expect(screen.getByTestId("dispatch-action-failure-message")).toHaveTextContent("刷新");
    expect(screen.getByTestId("dispatch-action-note")).toHaveValue("先跑一遍");
    // A stale version already asks for a re-read when the failure is classified;
    // the explicit button is the second chance for the reader who ignored it.
    expect(reloads).toBe(1);
    await user.click(screen.getByTestId("dispatch-action-reload"));
    expect(reloads).toBe(2);
  });

  it("refuses a note longer than the server accepts", async () => {
    const user = userEvent.setup();
    const transport = recorder();
    render(<DispatchAction facts={facts()} allowed dispatch={transport} />);

    await user.click(screen.getByTestId("dispatch-action-acknowledge"));
    const note = screen.getByTestId("dispatch-action-note") as HTMLInputElement;
    // user.type on 501 characters is slow; fire one change event instead.
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(note, "x".repeat(MAX_DISPATCH_NOTE_LENGTH + 1));
    note.dispatchEvent(new Event("input", { bubbles: true }));

    await waitFor(() => expect(screen.getByTestId("dispatch-action-note-error")).toBeInTheDocument());
    expect(screen.getByTestId("dispatch-action-submit")).toBeDisabled();
    expect(transport.calls).toHaveLength(0);
  });

  it("keeps the button off when no transport was supplied", () => {
    render(<DispatchAction facts={facts()} allowed />);
    expect(screen.getByTestId("dispatch-action-no-transport")).toHaveTextContent("没有可用的派工通道");
    expect(screen.getByTestId("dispatch-action-submit")).toBeDisabled();
  });

  it("builds a transport from the project id when none is passed", async () => {
    const user = userEvent.setup();
    const urls: string[] = [];
    render(
      <DispatchAction
        facts={facts()}
        allowed
        projectId={PROJECT_ID}
        fetch={
          (async (input: string) => {
            urls.push(input);
            return {
              ok: true,
              status: 202,
              headers: new Headers(),
              text: async () => JSON.stringify({ result: response() }),
            };
          }) as never
        }
      />,
    );

    await user.click(screen.getByTestId("dispatch-action-acknowledge"));
    await user.click(screen.getByTestId("dispatch-action-submit"));

    await waitFor(() => expect(screen.getByTestId("dispatch-action-run-id")).toBeInTheDocument());
    expect(urls[0]).toContain(`/projects/${PROJECT_ID}/work-orders/wo-1/dispatch`);
  });

  it("says the queue position in the landed notice", async () => {
    const user = userEvent.setup();
    render(<DispatchAction facts={facts()} allowed dispatch={recorder(async () => response({ queueSeq: "9" }))} />);

    await user.click(screen.getByTestId("dispatch-action-acknowledge"));
    await user.click(screen.getByTestId("dispatch-action-submit"));

    await waitFor(() =>
      expect(screen.getByTestId("dispatch-action-run-notice")).toHaveTextContent("队列位置 9"),
    );
  });
});
