// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement } from "react";

import {
  ACTIVE_RUN_STATES,
  DISPOSITION_LABELS,
  FREEZE_QUERY_KEY,
  FreezePackageAction,
  MAX_FREEZE_REASON_LENGTH,
  RUN_STATE_LABELS,
  canSubmitFreeze,
  classifyFreezeFailure,
  createFreezeActionRoute,
  createFreezeLoader,
  createFreezeTransport,
  describeFreezeHistory,
  describeFreezeImpact,
  freezeRefusal,
  frozenNotice,
  isFrozen,
  normalizeFreezeHistory,
  normalizeFreezeSnapshot,
  validateFreezeReason,
  type FreezeSnapshot,
  type FreezeTarget,
} from "@rotaryphone/web/packages/freeze-action";
import { ApiRequestError } from "@rotaryphone/web/http";

afterEach(() => {
  cleanup();
});

function freeze(overrides: Partial<FreezeSnapshot> = {}): FreezeSnapshot {
  return {
    id: "f1111111-1111-4111-8111-111111111111",
    packageId: "p1111111-1111-4111-8111-111111111111",
    revision: 2,
    sha256: "a".repeat(64),
    reason: "方案与已批准需求冲突",
    frozenBy: "alice@example.test",
    frozenAt: "2026-11-30T02:00:00.000Z",
    states: { "wo-1": "running" },
    activeIds: ["wo-1"],
    ...overrides,
  };
}

function target(overrides: Partial<FreezeTarget> = {}): FreezeTarget {
  return {
    packageId: "p1111111-1111-4111-8111-111111111111",
    revision: 2,
    sha256: "b".repeat(64),
    expectedVersion: 5,
    allowed: true,
    freeze: null,
    activeIds: [],
    states: {},
    orderLabels: { "wo-1": "WO-001" },
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function renderAction(props: Partial<React.ComponentProps<typeof FreezePackageAction>> = {}) {
  const frozen: unknown[] = [];
  const element = createElement(FreezePackageAction, {
    packageId: "p1111111-1111-4111-8111-111111111111",
    revision: 2,
    allowed: true,
    expectedVersion: 5,
    transport: createFreezeTransport({
      projectId: "proj-1",
      basePrefix: "/api/v1",
      fetch: async () =>
        jsonResponse({ freeze: freeze(), activeIds: ["wo-1"], reused: false, alreadyFrozen: false }),
    }),
    onFrozen: (response) => frozen.push(response),
    ...props,
  });
  render(element);
  return { frozen };
}

describe("RP-U30 vocabulary", () => {
  it("names the in-flight states the server records", () => {
    expect([...ACTIVE_RUN_STATES]).toEqual(["queued", "running", "waiting_input", "canceling"]);
  });

  it("has exactly one disposition for in-flight work", () => {
    expect(Object.keys(DISPOSITION_LABELS)).toEqual(["continues"]);
    expect(DISPOSITION_LABELS["continues"]).toContain("继续运行");
  });

  it("labels the run states an operator can see", () => {
    for (const state of ACTIVE_RUN_STATES) {
      expect(typeof RUN_STATE_LABELS[state]).toBe("string");
    }
    expect(RUN_STATE_LABELS["running"]).toBe("运行中");
  });

  it("shares one query key so a freeze refetches the package view", () => {
    expect(FREEZE_QUERY_KEY).toEqual(["packages", "freezes"]);
  });
});

describe("RP-U30 impact", () => {
  it("says what stops and what keeps going", () => {
    const impact = describeFreezeImpact(target({ activeIds: ["wo-1"], states: { "wo-1": "running" } }));
    const words = impact.statements.join(" ");
    expect(words).toContain("不再发放给新的运行");
    expect(words).toContain("不会被停止");
    expect(words).toContain("历史版本");
    expect(words).toContain("新的修订");
  });

  it("never renders an in-flight run as terminated", () => {
    const impact = describeFreezeImpact(
      target({ activeIds: ["wo-1", "wo-2"], states: { "wo-1": "running", "wo-2": "queued" } }),
    );
    expect(impact.activeRuns).toHaveLength(2);
    for (const run of impact.activeRuns) {
      expect(run.disposition).toBe("continues");
      expect(run.state).not.toBe("canceled");
      expect(run.state).not.toBe("done");
      expect(run.dispositionLabel).not.toContain("已停止");
    }
  });

  it("abbreviates the hash so the operator can match it", () => {
    const impact = describeFreezeImpact(target({ sha256: "c".repeat(64) }));
    expect(impact.sha256Short).toBe("c".repeat(12));
  });

  it("prefers the hash on the published revision over a guessed one", () => {
    const impact = describeFreezeImpact(
      target({ sha256: null, freeze: freeze({ sha256: "d".repeat(64) }) }),
    );
    expect(impact.sha256Short).toBe("d".repeat(12));
  });

  it("asks for acknowledgement only when something is in flight", () => {
    expect(describeFreezeImpact(target()).requiresAcknowledgement).toBe(false);
    expect(
      describeFreezeImpact(target({ activeIds: ["wo-1"], states: { "wo-1": "queued" } }))
        .requiresAcknowledgement,
    ).toBe(true);
  });
});

describe("RP-U30 freezing cannot be repeated", () => {
  it("refuses to submit when the revision is already frozen", () => {
    const frozenTarget = target({ freeze: freeze(), activeIds: ["wo-1"] });
    expect(isFrozen(frozenTarget)).toBe(true);
    expect(canSubmitFreeze(frozenTarget, "再冻一次", true)).toBe(false);
    expect(freezeRefusal(frozenTarget, "再冻一次", true)).toContain("不能重复冻结");
  });

  it("shows the existing freeze instead of a form", async () => {
    renderAction({ freeze: freeze() });
    const notice = await screen.findByTestId("freeze-notice");
    expect(notice.textContent).toContain("已冻结");
    expect(notice.textContent).toContain("方案与已批准需求冲突");
    expect(screen.queryByTestId("freeze-submit")).toBeNull();
    expect(screen.queryByTestId("freeze-reason")).toBeNull();
  });

  it("does not permit a second submit after the first lands", async () => {
    const user = userEvent.setup();
    const calls: string[] = [];
    renderAction({
      transport: createFreezeTransport({
        projectId: "proj-1",
        basePrefix: "/api/v1",
        fetch: async () => {
          calls.push("freeze");
          return jsonResponse({ freeze: freeze(), activeIds: [], reused: false, alreadyFrozen: false });
        },
      }),
    });
    await user.type(screen.getByTestId("freeze-reason"), "方案冲突");
    await user.click(screen.getByTestId("freeze-submit"));

    await screen.findByTestId("freeze-notice");
    // Once frozen, the form is gone: there is no button left to double-click.
    expect(screen.queryByTestId("freeze-submit")).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it("reports a server-side conflict as already frozen, not as a retry", async () => {
    const user = userEvent.setup();
    renderAction({
      transport: createFreezeTransport({
        projectId: "proj-1",
        fetch: async () =>
          jsonResponse(
            { code: "CONFLICT", message: "该修订已冻结，理由不同：方案冲突" },
            409,
          ),
      }),
    });
    await user.type(screen.getByTestId("freeze-reason"), "另一个理由");
    await user.click(screen.getByTestId("freeze-submit"));

    const error = await screen.findByTestId("freeze-error");
    expect(error.textContent).toContain("已冻结");
    expect(error.textContent).toContain("方案冲突");
  });
});

describe("RP-U30 nothing is stopped", () => {
  it("lists in-flight orders with a continues disposition", async () => {
    renderAction({
      activeIds: ["wo-1", "wo-2"],
      states: { "wo-1": "running", "wo-2": "queued" },
      orderLabels: { "wo-1": "WO-001", "wo-2": "WO-002" },
    });
    const table = await screen.findByTestId("freeze-runs");
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain("WO-001");
    expect(rows[0]?.textContent).toContain("运行中");
    expect(rows[0]?.textContent).toContain("继续运行");
    expect(rows[1]?.textContent).toContain("已入队");
    for (const row of rows) {
      expect(row.textContent).not.toContain("已停止");
      expect(row.textContent).not.toContain("已取消");
    }
  });

  it("demands an acknowledgement before an in-flight freeze", async () => {
    renderAction({ activeIds: ["wo-1"], states: { "wo-1": "running" } });
    const submit = await screen.findByTestId("freeze-submit");
    expect(submit).toBeDisabled();
    // The refusal names the in-flight orders, so a disabled button is never a mystery.
    const refusal = screen.getByTestId("freeze-refusal").textContent ?? "";
    expect(refusal).toContain("在运行或排队");
    expect(refusal).toContain("不会被停止");
  });

  it("enables the submit only after the reason and the acknowledgement", async () => {
    const user = userEvent.setup();
    renderAction({ activeIds: ["wo-1"], states: { "wo-1": "running" } });
    await screen.findByTestId("freeze-submit");
    await user.type(screen.getByTestId("freeze-reason"), "需要修订");
    expect(screen.getByTestId("freeze-submit")).toBeDisabled();
    await user.click(screen.getByTestId("freeze-ack"));
    expect(screen.getByTestId("freeze-submit")).toBeEnabled();
  });

  it("says plainly that nothing was in flight when there is nothing", async () => {
    renderAction({ activeIds: [] });
    expect((await screen.findByTestId("freeze-no-runs")).textContent).toContain("没有排队或运行中");
  });

  it("keeps a landed freeze's in-flight list visible afterwards", async () => {
    const user = userEvent.setup();
    renderAction({
      activeIds: [],
      transport: createFreezeTransport({
        projectId: "proj-1",
        fetch: async () =>
          jsonResponse({
            freeze: freeze(),
            activeIds: ["wo-1"],
            reused: false,
            alreadyFrozen: false,
          }),
      }),
    });
    await user.type(screen.getByTestId("freeze-reason"), "方案冲突");
    await user.click(screen.getByTestId("freeze-submit"));
    const notice = await screen.findByTestId("freeze-notice");
    expect(notice.textContent).toContain("1 个工单在途");
    expect(notice.textContent).toContain("没有被停止");
  });
});

describe("RP-U30 history stays reachable", () => {
  it("orders the freeze history newest first", () => {
    const rows = describeFreezeHistory([
      { id: "a", revision: 1, sha256: "a".repeat(64), reason: "旧", frozenBy: "alice", frozenAt: "t1", activeIds: [] },
      { id: "b", revision: 3, sha256: "b".repeat(64), reason: "新", frozenBy: "bob", frozenAt: "t2", activeIds: ["wo-1"] },
    ]);
    expect(rows.map((row) => row.revision)).toEqual([3, 1]);
    expect(rows[0]?.revLabel).toBe("第 3 版");
    expect(rows[0]?.activeCount).toBe(1);
  });

  it("keeps the history mounted after freezing", async () => {
    const user = userEvent.setup();
    renderAction({
      history: [
        { id: "a", revision: 1, sha256: "a".repeat(64), reason: "更早的冻结", frozenBy: "alice", frozenAt: "t1", activeIds: [] },
      ],
      transport: createFreezeTransport({
        projectId: "proj-1",
        fetch: async () =>
          jsonResponse({ freeze: freeze(), activeIds: [], reused: false, alreadyFrozen: false }),
      }),
    });
    await user.type(screen.getByTestId("freeze-reason"), "方案冲突");
    await user.click(screen.getByTestId("freeze-submit"));
    await screen.findByTestId("freeze-notice");

    const history = screen.getByTestId("freeze-history");
    expect(within(history).getByText(/更早的冻结/)).toBeInTheDocument();
  });

  it("tells a reader that the earlier revisions are still there", async () => {
    renderAction({ history: [] });
    expect((await screen.findByTestId("freeze-history-empty")).textContent).toContain(
      "历史版本依然可以查看",
    );
  });

  it("normalises history from a bare array or a wrapped page", () => {
    const snapshot = { id: "a", revision: 1, sha256: "a".repeat(64), reason: "r", frozenBy: "x", frozenAt: "t", states: {}, activeIds: [] };
    expect(normalizeFreezeHistory([snapshot])).toHaveLength(1);
    expect(normalizeFreezeHistory({ freezes: [snapshot] })).toHaveLength(1);
    expect(normalizeFreezeHistory({ items: [snapshot] })).toHaveLength(0);
  });
});

describe("RP-U30 permission and validation", () => {
  it("refuses when the caller is not allowed to freeze", async () => {
    renderAction({ allowed: false });
    const submit = await screen.findByTestId("freeze-submit");
    expect(submit).toBeDisabled();
    expect(screen.getByTestId("freeze-refusal").textContent).toContain("workOrder.dispatch");
  });

  it("never self-grants permission from the presence of a transport", () => {
    const denied = target({ allowed: false });
    expect(canSubmitFreeze(denied, "理由", false)).toBe(false);
  });

  it("demands a reason", () => {
    expect(validateFreezeReason("   ")).not.toBeNull();
    expect(validateFreezeReason("方案冲突")).toBeNull();
  });

  it("refuses a reason longer than the server's limit", () => {
    const long = "理".repeat(MAX_FREEZE_REASON_LENGTH + 1);
    expect(validateFreezeReason(long)).toContain(String(MAX_FREEZE_REASON_LENGTH));
    expect(canSubmitFreeze(target(), long, false)).toBe(false);
  });

  it("shows the reason length as it is typed", async () => {
    const user = userEvent.setup();
    renderAction();
    await user.type(screen.getByTestId("freeze-reason"), "短理由");
    expect((await screen.findByTestId("freeze-count")).textContent).toContain("3 / 500");
  });

  it("reports a stale package as a refresh, not a retry", () => {
    const failure = classifyFreezeFailure(
      new ApiRequestError({
        code: "STALE_VERSION",
        status: 409,
        kind: "conflict",
        message: "任务包已被修改（当前版本 9），请刷新后重试",
        retryable: true,
      }),
    );
    expect(failure.stale).toBe(true);
    expect(failure.retryable).toBe(false);
    expect(failure.message).toContain("刷新");
  });

  it("keeps a forbidden message verbatim", () => {
    const failure = classifyFreezeFailure(
      new ApiRequestError({
        code: "FORBIDDEN",
        status: 403,
        kind: "forbidden",
        message: "当前项目角色无权执行该操作",
        retryable: false,
      }),
    );
    expect(failure.kind).toBe("forbidden");
    expect(failure.message).toBe("当前项目角色无权执行该操作");
  });

  it("treats a network failure as retryable", () => {
    const failure = classifyFreezeFailure(
      new ApiRequestError({ code: "NETWORK", status: 0, kind: "network", message: "offline", retryable: true }),
    );
    expect(failure.kind).toBe("offline");
    expect(failure.retryable).toBe(true);
  });
});

describe("RP-U30 transport", () => {
  it("posts the revision's freeze path with the expected version", async () => {
    const seen: { url: string; method: string; body: Record<string, unknown> }[] = [];
    const freezeTransport = createFreezeTransport({
      projectId: "proj-1",
      basePrefix: "/api/v1",
      fetch: async (url, init) => {
        seen.push({
          url: String(url),
          method: String(init?.method),
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        });
        return jsonResponse({ freeze: freeze(), activeIds: [], reused: false, alreadyFrozen: false });
      },
    });

    const response = await freezeTransport.freeze("pkg-1", 2, {
      reason: "方案冲突",
      expectedVersion: 7,
      commandKey: "k-1",
    });

    expect(seen[0]?.url).toBe("/api/v1/projects/proj-1/packages/pkg-1/revisions/2/freeze");
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.body).toMatchObject({ reason: "方案冲突", expectedVersion: 7, commandKey: "k-1" });
    expect(response.freeze.revision).toBe(2);
    expect(response.alreadyFrozen).toBe(false);
  });

  it("surfaces the server code on a failed freeze", async () => {
    const freezeTransport = createFreezeTransport({
      projectId: "proj-1",
      fetch: async () => jsonResponse({ code: "CONFLICT", message: "已冻结" }, 409),
    });
    await expect(
      freezeTransport.freeze("pkg-1", 1, { reason: "r", expectedVersion: 1, commandKey: "k" }),
    ).rejects.toMatchObject({ code: "CONFLICT", status: 409 });
  });

  it("refuses a freeze response without a record", async () => {
    const freezeTransport = createFreezeTransport({
      projectId: "proj-1",
      fetch: async () => jsonResponse({}, 200),
    });
    await expect(
      freezeTransport.freeze("pkg-1", 1, { reason: "r", expectedVersion: 1, commandKey: "k" }),
    ).rejects.toBeInstanceOf(TypeError);
  });

  it("loads the freeze history for one package", async () => {
    const seen: string[] = [];
    const loader = createFreezeLoader({
      projectId: "proj-1",
      packageId: "pkg-1",
      basePrefix: "/api/v1",
      fetch: async (url) => {
        seen.push(String(url));
        return jsonResponse([
          { id: "a", revision: 2, sha256: "a".repeat(64), reason: "r", frozenBy: "x", frozenAt: "t", states: {}, activeIds: [] },
        ]);
      },
    });
    const result = await loader.load();
    expect(seen).toEqual(["/api/v1/projects/proj-1/packages/pkg-1/freezes"]);
    expect(result.history).toHaveLength(1);
    expect(result.freeze?.revision).toBe(2);
  });

  it("answers null when the package was never frozen", async () => {
    const loader = createFreezeLoader({
      projectId: "proj-1",
      packageId: "pkg-1",
      fetch: async () => jsonResponse([]),
    });
    const result = await loader.load();
    expect(result.freeze).toBeNull();
    expect(result.history).toEqual([]);
  });
});

describe("RP-U30 normalising", () => {
  it("drops a freeze without an id or revision", () => {
    expect(normalizeFreezeSnapshot({ revision: 2 })).toBeNull();
    expect(normalizeFreezeSnapshot({ id: "x", revision: 0 })).toBeNull();
  });

  it("keeps only string states", () => {
    const snapshot = normalizeFreezeSnapshot({
      id: "a",
      revision: 1,
      sha256: "a".repeat(64),
      reason: "r",
      frozenBy: "x",
      frozenAt: "t",
      states: { "wo-1": "running", "wo-2": 5 },
      activeIds: ["wo-1", 7],
    });
    expect(snapshot?.states).toEqual({ "wo-1": "running" });
    expect(snapshot?.activeIds).toEqual(["wo-1"]);
  });

  it("writes a notice that mentions the count and the non-stop", () => {
    expect(frozenNotice(freeze({ activeIds: [] }))).toContain("没有在途工单");
    const busy = frozenNotice(freeze({ activeIds: ["a", "b"] }));
    expect(busy).toContain("2 个工单在途");
    expect(busy).toContain("没有被停止");
  });

  it("builds a route that names the revision in the URL", () => {
    const route = createFreezeActionRoute({
      packageId: "pkg-1",
      revision: 2,
      allowed: false,
      expectedVersion: 1,
    });
    expect(route.path).toBe("/packages/:packageId/revisions/:revision/freeze");
    expect(route.label).toBe("冻结任务包");
  });
});
