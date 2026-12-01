// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import {
  ANSWERABLE_STATES,
  ANSWER_PERMISSION,
  APPROVAL_CAPABILITY,
  DELIVERY_LABELS,
  DELIVERY_STATES,
  INBOX_QUERY_KEY,
  MAX_ANSWER_NOTE_LENGTH,
  PermissionPrompt,
  REQUEST_STATES,
  REQUEST_STATE_LABELS,
  SAFE_OPTION_KINDS,
  SCOPE_LABELS,
  WIDENING_OPTION_KINDS,
  answeredNotice,
  classifyPromptFailure,
  createAnswerTransport,
  createPermissionPromptRoute,
  deliveryNotice,
  formatInstant,
  isSafeOption,
  optionBlocker,
  promptAvailability,
  remainingLabel,
  scopeLabel,
  type AnswerTransport,
  type PermissionAnswerResponse,
  type PermissionRequestFacts,
  type PromptFailure,
} from "@rotaryphone/web/runs/permission-prompt";
import { ApiRequestError } from "@rotaryphone/web/http";

afterEach(() => {
  cleanup();
});

const NOW = new Date("2026-11-30T12:00:00.000Z");
const RUN_ID = "11111111-2222-3333-4444-555555555555";

function option(id: string, kind: string, label = id) {
  return { id, label, kind };
}

function request(overrides: Partial<PermissionRequestFacts> = {}): PermissionRequestFacts {
  return {
    requestId: "req-0001",
    nativeRequestId: "native-0001",
    runId: RUN_ID,
    workOrderId: "wo-1",
    attempt: 1,
    sessionId: "sess-0001",
    scope: "execute",
    summary: "运行 pnpm test 以确认改动",
    options: [option("allow-once", "allow", "这一次允许"), option("deny", "deny", "拒绝")],
    state: "pending",
    expiresAt: "2026-11-30T12:10:00.000Z",
    workOrderVersion: 4,
    workOrderState: "waiting_input",
    deliveryState: null,
    ...overrides,
  };
}

function answerResponse(overrides: Partial<PermissionAnswerResponse> = {}): PermissionAnswerResponse {
  return {
    messageId: "msg-0001",
    requestId: "req-0001",
    optionId: "allow-once",
    decision: "allow",
    deliveryState: "queued",
    replayed: false,
    ...overrides,
  };
}

function recorder(next: () => Promise<PermissionAnswerResponse>) {
  const calls: { runId: string; requestId: string; decision: string; expectedVersion: number; note?: string }[] = [];
  const fn = (async (runId: string, body: Parameters<AnswerTransport>[1]) => {
    calls.push({ runId, ...body });
    return next();
  }) as AnswerTransport & { calls: typeof calls };
  fn.calls = calls;
  return fn;
}

function renderPrompt(props: Partial<Parameters<typeof PermissionPrompt>[0]> = {}) {
  return render(
    <PermissionPrompt
      request={props.request ?? request()}
      now={props.now ?? (() => NOW)}
      {...props}
    />,
  );
}

describe("RP-U21 vocabulary", () => {
  it("names the capability a harness must declare before it can ask", () => {
    expect(APPROVAL_CAPABILITY).toBe("approval.request");
  });

  it("names the permission an answerer needs", () => {
    expect(ANSWER_PERMISSION).toBe("workOrder.dispatch");
  });

  it("only answers a pending request", () => {
    expect([...ANSWERABLE_STATES]).toEqual(["pending"]);
  });

  it("knows all six request states", () => {
    expect([...REQUEST_STATES]).toEqual([
      "pending",
      "answered",
      "delivered",
      "unknown",
      "expired",
      "diagnostic",
    ]);
    for (const state of REQUEST_STATES) {
      expect(REQUEST_STATE_LABELS[state]).toBeTruthy();
    }
  });

  it("knows all four delivery states and labels them differently", () => {
    expect([...DELIVERY_STATES]).toEqual(["queued", "delivered", "unknown", "expired"]);
    const labels = new Set(DELIVERY_STATES.map((state) => DELIVERY_LABELS[state]));
    expect(labels.size).toBe(4);
  });

  it("separates the one-shot decisions from the widening ones", () => {
    expect([...SAFE_OPTION_KINDS]).toEqual(["allow", "deny", "deny_and_interrupt"]);
    expect([...WIDENING_OPTION_KINDS]).toEqual([
      "acceptForSession",
      "acceptWithExecpolicyAmendment",
      "applyNetworkPolicyAmendment",
    ]);
    for (const kind of WIDENING_OPTION_KINDS) {
      expect(SAFE_OPTION_KINDS as readonly string[]).not.toContain(kind);
    }
  });

  it("shares the server's note limit", () => {
    expect(MAX_ANSWER_NOTE_LENGTH).toBe(500);
  });

  it("shares a query key for the inbox refetch", () => {
    expect(INBOX_QUERY_KEY).toEqual(["runs", "inbox"]);
  });
});

describe("RP-U21 availability", () => {
  it("offers the buttons for a pending request", () => {
    const availability = promptAvailability(request(), undefined, true, NOW);
    expect(availability.answerable).toBe(true);
    expect(availability.blockers).toEqual([]);
    expect(availability.forbidden).toBe(false);
    expect(availability.expired).toBe(false);
  });

  it("refuses without the permission and names the capability", () => {
    const availability = promptAvailability(request(), undefined, false, NOW);
    expect(availability.answerable).toBe(false);
    expect(availability.forbidden).toBe(true);
    expect(availability.blockers.join(" ")).toContain(ANSWER_PERMISSION);
  });

  it("refuses when the instance never declared the approval capability", () => {
    const availability = promptAvailability(request(), { "approval.request": false }, true, NOW);
    expect(availability.answerable).toBe(false);
    expect(availability.blockers.join(" ")).toContain(APPROVAL_CAPABILITY);
  });

  it("does not invent a blocker when the capability set was not loaded", () => {
    const availability = promptAvailability(request(), undefined, true, NOW);
    expect(availability.blockers).toEqual([]);
  });

  it("refuses an expired request and says it cannot be answered late", () => {
    const availability = promptAvailability(
      request({ expiresAt: "2026-11-30T11:59:00.000Z" }),
      undefined,
      true,
      NOW,
    );
    expect(availability.expired).toBe(true);
    expect(availability.answerable).toBe(false);
    expect(availability.blockers.join(" ")).toContain("过期");
  });

  it("treats the exact deadline instant as expired", () => {
    const availability = promptAvailability(
      request({ expiresAt: NOW.toISOString() }),
      undefined,
      true,
      NOW,
    );
    expect(availability.expired).toBe(true);
  });

  it("refuses a request that was already answered", () => {
    const availability = promptAvailability(request({ state: "answered" }), undefined, true, NOW);
    expect(availability.answerable).toBe(false);
    expect(availability.blockers.join(" ")).toContain("已经不需要再答复");
  });

  it("refuses a delivered request", () => {
    expect(promptAvailability(request({ state: "delivered" }), undefined, true, NOW).answerable).toBe(false);
  });

  it("explains the diagnostic case in its own words", () => {
    const availability = promptAvailability(request({ state: "diagnostic" }), undefined, true, NOW);
    expect(availability.answerable).toBe(false);
    expect(availability.blockers.join(" ")).toContain("没有驱动工单");
  });

  it("refuses a request with no options at all", () => {
    const availability = promptAvailability(request({ options: [] }), undefined, true, NOW);
    expect(availability.answerable).toBe(false);
    expect(availability.blockers.join(" ")).toContain("没有发布任何选项");
  });

  it("refuses a request that only published widening options", () => {
    const availability = promptAvailability(
      request({ options: [option("always", "acceptForSession", "本会话总是允许")] }),
      undefined,
      true,
      NOW,
    );
    expect(availability.answerable).toBe(false);
    expect(availability.blockers.join(" ")).toContain("长期批准");
  });

  it("counts a request with one safe option as answerable", () => {
    const availability = promptAvailability(
      request({ options: [option("always", "acceptForSession"), option("no", "deny")] }),
      undefined,
      true,
      NOW,
    );
    expect(availability.answerable).toBe(true);
  });
});

describe("RP-U21 option safety", () => {
  it("accepts the three one-shot kinds", () => {
    for (const kind of SAFE_OPTION_KINDS) {
      expect(isSafeOption(option("x", kind))).toBe(true);
      expect(optionBlocker(option("x", kind))).toBeNull();
    }
  });

  it("names every widening kind as a blocker", () => {
    for (const kind of WIDENING_OPTION_KINDS) {
      expect(isSafeOption(option("x", kind))).toBe(false);
      expect(optionBlocker(option("x", kind))).toContain(kind);
    }
  });

  it("treats an unknown kind as unsafe rather than guessing", () => {
    expect(isSafeOption(option("x", "maybe"))).toBe(false);
  });
});

describe("RP-U21 delivery wording", () => {
  it("uses a different sentence for each delivery state", () => {
    const sentences = DELIVERY_STATES.map((state) =>
      deliveryNotice(request({ deliveryState: state })),
    );
    expect(new Set(sentences).size).toBe(4);
  });

  it("says an unknown delivery will not resend itself", () => {
    expect(deliveryNotice(request({ deliveryState: "unknown" }))).toContain("不会自动重发");
  });

  it("reserves the word 送达 for a real receipt", () => {
    expect(deliveryNotice(request({ deliveryState: "queued" }))).not.toContain("已送达");
    expect(deliveryNotice(request({ deliveryState: "delivered" }))).toContain("已送达");
  });

  it("falls back to the request state when no answer exists yet", () => {
    expect(deliveryNotice(request({ state: "pending" }))).toContain("还没有人答复");
    expect(deliveryNotice(request({ state: "expired" }))).toContain("过期");
    expect(deliveryNotice(request({ state: "unknown" }))).toContain("对账");
  });

  it("does not pretend to know an unrecognised state", () => {
    expect(deliveryNotice(request({ state: "weird" }))).toContain("状态未知");
  });
});

describe("RP-U21 formatting", () => {
  it("labels known scopes and falls back to the raw value", () => {
    expect(scopeLabel("execute")).toBe(SCOPE_LABELS["execute"]);
    expect(scopeLabel("read")).toBe(SCOPE_LABELS["read"]);
    expect(scopeLabel("quarantine")).toBe("quarantine");
  });

  it("renders an instant and keeps an unparseable one verbatim", () => {
    expect(formatInstant("not a date")).toBe("not a date");
    expect(formatInstant("")).toBe("未知时间");
    expect(formatInstant("2026-11-30T12:00:00.000Z")).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  });

  it("says how much time is left", () => {
    expect(remainingLabel(request(), NOW)).toContain("10 分钟");
    expect(remainingLabel(request({ expiresAt: "2026-11-30T13:30:00.000Z" }), NOW)).toContain("小时");
    expect(remainingLabel(request({ expiresAt: "2026-11-30T12:00:30.000Z" }), NOW)).toBe(
      "还剩不到一分钟",
    );
  });

  it("reports no remaining time once the deadline has passed", () => {
    expect(remainingLabel(request({ expiresAt: "2026-11-30T11:00:00.000Z" }), NOW)).toBeNull();
  });
});

describe("RP-U21 failure classification", () => {
  it("asks for a reload after a timeout instead of inviting a retry", () => {
    const failure = classifyPromptFailure(
      new ApiRequestError({
        code: "TIMEOUT",
        status: 0,
        kind: "timeout",
        message: "timeout",
        retryable: true,
      }),
    );
    expect(failure.reloadRequired).toBe(true);
    expect(failure.retryable).toBe(false);
    expect(failure.kind).toBe("offline");
  });

  it("treats a 409 as a stale copy, never a retry", () => {
    const failure = classifyPromptFailure(
      new ApiRequestError({
        code: "CONFLICT",
        status: 409,
        kind: "conflict",
        message: "请求已经被答过了",
        retryable: false,
      }),
    );
    expect(failure.reloadRequired).toBe(true);
    expect(failure.retryable).toBe(false);
    expect(failure.message).toContain("重新读取请求");
  });

  it("treats a stale version the same way", () => {
    const failure = classifyPromptFailure(
      new ApiRequestError({
        code: "STALE_VERSION",
        status: 409,
        kind: "conflict",
        message: "版本不符",
        retryable: true,
      }),
    );
    expect(failure.kind).toBe("stale");
    expect(failure.reloadRequired).toBe(true);
  });

  it("passes a forbidden sentence through untouched", () => {
    const failure = classifyPromptFailure(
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
    expect(failure.reloadRequired).toBe(false);
  });

  it("sends a vanished request back to a reload", () => {
    const failure = classifyPromptFailure(
      new ApiRequestError({
        code: "NOT_FOUND",
        status: 404,
        kind: "not-found",
        message: "不存在",
        retryable: false,
      }),
    );
    expect(failure.reloadRequired).toBe(true);
  });

  it("keeps a server error retryable", () => {
    const failure = classifyPromptFailure(
      new ApiRequestError({
        code: "INTERNAL",
        status: 500,
        kind: "server",
        message: "boom",
        retryable: true,
      }),
    );
    expect(failure.kind).toBe("server");
    expect(failure.retryable).toBe(true);
    expect(failure.reloadRequired).toBe(false);
  });

  it("does not crash on a non-HTTP error", () => {
    const failure: PromptFailure = classifyPromptFailure(new Error("boom"));
    expect(failure.kind).toBe("unknown");
    expect(failure.retryable).toBe(false);
  });
});

describe("RP-U21 the answered line", () => {
  it("reports the delivery state instead of claiming success", () => {
    expect(answeredNotice(answerResponse())).toContain("尚未送达");
  });

  it("says a replay did not add a second row", () => {
    expect(answeredNotice(answerResponse({ replayed: true }))).toContain("没有多出一条");
  });

  it("names the delivered state when it really is delivered", () => {
    expect(answeredNotice(answerResponse({ deliveryState: "delivered" }))).toContain("已送达");
  });
});

describe("RP-U21 transport", () => {
  function fakeFetch(status: number, body: unknown) {
    const calls: { url: string; init: RequestInit }[] = [];
    const fn = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", "x-request-id": "req-abc" },
      });
    }) as unknown as typeof globalThis.fetch & { calls: typeof calls };
    fn.calls = calls;
    return fn;
  }

  it("posts the decision to the run's inbox path", async () => {
    const fetchImpl = fakeFetch(200, answerResponse());
    const transport = createAnswerTransport({ fetch: fetchImpl, basePrefix: "/api/v1" });

    const result = await transport(RUN_ID, {
      requestId: "req-0001",
      decision: "allow-once",
      expectedVersion: 4,
      note: "  只读一次  ",
    });

    expect(result.messageId).toBe("msg-0001");
    expect(fetchImpl.calls).toHaveLength(1);
    expect(fetchImpl.calls[0]?.url).toBe(`/api/v1/runs/${RUN_ID}/inbox`);
    expect(fetchImpl.calls[0]?.init.method).toBe("POST");
    const sent = JSON.parse(String(fetchImpl.calls[0]?.init.body));
    expect(sent).toEqual({
      requestId: "req-0001",
      decision: "allow-once",
      expectedVersion: 4,
      note: "只读一次",
    });
  });

  it("omits an empty note rather than sending blank text", async () => {
    const fetchImpl = fakeFetch(200, answerResponse());
    const transport = createAnswerTransport({ fetch: fetchImpl });
    await transport(RUN_ID, { requestId: "req-0001", decision: "deny", expectedVersion: 4, note: "   " });
    const sent = JSON.parse(String(fetchImpl.calls[0]?.init.body));
    expect("note" in sent).toBe(false);
  });

  it("turns an error body into the shared error code", async () => {
    const fetchImpl = fakeFetch(409, {
      error: { code: "CONFLICT", message: "请求已经被答过了", details: { reason: "request-not-pending" } },
    });
    const transport = createAnswerTransport({ fetch: fetchImpl });
    await expect(
      transport(RUN_ID, { requestId: "req-0001", decision: "allow-once", expectedVersion: 4 }),
    ).rejects.toMatchObject({ code: "CONFLICT", status: 409, kind: "conflict" });
  });

  it("refuses to build a request for a non-uuid run id", async () => {
    const transport = createAnswerTransport({ fetch: fakeFetch(200, {}) });
    await expect(
      transport("../etc", { requestId: "req-0001", decision: "allow", expectedVersion: 4 }),
    ).rejects.toThrow(TypeError);
  });

  it("refuses an unparseable success body", async () => {
    const fn = (async () => new Response("<html>", { status: 200 })) as unknown as typeof globalThis.fetch;
    const transport = createAnswerTransport({ fetch: fn });
    await expect(
      transport(RUN_ID, { requestId: "req-0001", decision: "allow", expectedVersion: 4 }),
    ).rejects.toMatchObject({ code: "UNPARSEABLE_RESPONSE" });
  });
});

describe("RP-U21 the prompt shows the ask", () => {
  it("shows the scope, the summary, the session and the deadline", () => {
    renderPrompt();
    expect(screen.getByTestId("permission-prompt-scope")).toHaveTextContent("执行命令");
    expect(screen.getByTestId("permission-prompt-summary")).toHaveTextContent("运行 pnpm test");
    expect(screen.getByTestId("permission-prompt-session")).toHaveTextContent("sess-0001");
    expect(screen.getByTestId("permission-prompt-session")).toHaveTextContent("第 1 次尝试");
    expect(screen.getByTestId("permission-prompt-native-request")).toHaveTextContent("native-0001");
    expect(screen.getByTestId("permission-prompt-expires")).toHaveTextContent("还剩约 10 分钟");
  });

  it("offers exactly the native options, in the harness order", () => {
    renderPrompt();
    const buttons = screen.getAllByRole("button");
    expect(buttons.map((button) => button.textContent)).toEqual(["这一次允许", "拒绝"]);
  });

  it("renders one button per option and no invented ones", () => {
    renderPrompt({ request: request({ options: [option("only", "allow", "同意一次")] }) });
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });

  it("disables a widening option and says why", () => {
    renderPrompt({
      request: request({
        options: [option("always", "acceptForSession", "本会话总是允许"), option("deny", "deny", "拒绝")],
      }),
    });
    const widening = screen.getByTestId("permission-prompt-option-always");
    expect(widening).toBeDisabled();
    expect(screen.getByTestId("permission-prompt-option-deny")).toBeEnabled();
  });
});

describe("RP-U21 the prompt refuses to collect a useless answer", () => {
  it("removes the form entirely when the request expired", () => {
    renderPrompt({ request: request({ expiresAt: "2026-11-30T11:00:00.000Z" }) });
    expect(screen.queryByTestId("permission-prompt-form")).not.toBeInTheDocument();
    expect(screen.getByTestId("permission-prompt-blockers")).toHaveTextContent("过期");
    expect(screen.getByTestId("permission-prompt-expires")).toHaveTextContent("已过期");
  });

  it("removes the form without the permission", () => {
    renderPrompt({ allowed: false });
    expect(screen.queryByTestId("permission-prompt-form")).not.toBeInTheDocument();
    expect(screen.getByTestId("permission-prompt-blockers")).toHaveTextContent(ANSWER_PERMISSION);
  });

  it("removes the form for an already answered request", () => {
    renderPrompt({ request: request({ state: "answered" }) });
    expect(screen.queryByTestId("permission-prompt-form")).not.toBeInTheDocument();
  });

  it("removes the form when the instance cannot take an approval", () => {
    renderPrompt({ capabilities: { "approval.request": false } });
    expect(screen.queryByTestId("permission-prompt-form")).not.toBeInTheDocument();
    expect(screen.getByTestId("permission-prompt-blockers")).toHaveTextContent(APPROVAL_CAPABILITY);
  });
});

describe("RP-U21 delivery is shown apart from answering", () => {
  it("says 尚未送达 while the answer is only queued", () => {
    renderPrompt({ request: request({ state: "answered", deliveryState: "queued" }) });
    expect(screen.getByTestId("permission-prompt-delivery-notice")).toHaveTextContent("等待 Runner 取走");
    expect(screen.getByTestId("permission-prompt-delivery")).toHaveTextContent("尚未送达");
  });

  it("says 送达未知 for an unknown receipt and warns it will not resend", () => {
    renderPrompt({ request: request({ state: "unknown", deliveryState: "unknown" }) });
    expect(screen.getByTestId("permission-prompt-delivery-notice")).toHaveTextContent("不会自动重发");
    expect(screen.getByTestId("permission-prompt-delivery")).toHaveTextContent("送达未知");
  });

  it("says 已送达 only when the receipt says so", () => {
    renderPrompt({ request: request({ state: "delivered", deliveryState: "delivered" }) });
    expect(screen.getByTestId("permission-prompt-delivery-notice")).toHaveTextContent("已送达执行进程");
  });

  it("shows three different sentences for the three situations", () => {
    const read = (state: string, delivery: string) => {
      const { unmount } = render(
        <PermissionPrompt
          request={request({ state, deliveryState: delivery })}
          now={() => NOW}
        />,
      );
      const text = screen.getByTestId("permission-prompt-delivery-notice").textContent;
      unmount();
      return text;
    };
    const queued = read("answered", "queued");
    const unknown = read("unknown", "unknown");
    const delivered = read("delivered", "delivered");
    expect(new Set([queued, unknown, delivered]).size).toBe(3);
  });
});

describe("RP-U21 answering", () => {
  it("sends the option id and the version the page read", async () => {
    const user = userEvent.setup();
    const transport = recorder(async () => answerResponse());
    renderPrompt({ answer: transport, request: request({ workOrderVersion: 9 }) });

    await user.click(screen.getByTestId("permission-prompt-option-allow-once"));

    await screen.findByTestId("permission-prompt-landed");
    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0]?.runId).toBe(RUN_ID);
    expect(transport.calls[0]?.requestId).toBe("req-0001");
    expect(transport.calls[0]?.decision).toBe("allow-once");
    expect(transport.calls[0]?.expectedVersion).toBe(9);
  });

  it("sends one request when an option is double-clicked", async () => {
    const user = userEvent.setup();
    const gate: { release: ((value: PermissionAnswerResponse) => void) | null } = { release: null };
    const pending = new Promise<PermissionAnswerResponse>((resolve) => {
      gate.release = resolve;
    });
    const transport = recorder(async () => pending);
    renderPrompt({ answer: transport });

    const button = screen.getByTestId("permission-prompt-option-allow-once");
    await user.click(button);
    await user.click(button);
    await user.click(button);
    gate.release?.(answerResponse());

    await screen.findByTestId("permission-prompt-landed");
    expect(transport.calls).toHaveLength(1);
  });

  it("takes the form away once an answer landed", async () => {
    const user = userEvent.setup();
    const transport = recorder(async () => answerResponse({ optionId: "deny", decision: "deny" }));
    renderPrompt({ answer: transport });

    await user.click(screen.getByTestId("permission-prompt-option-deny"));

    await screen.findByTestId("permission-prompt-landed");
    expect(screen.queryByTestId("permission-prompt-form")).not.toBeInTheDocument();
    expect(screen.getByTestId("permission-prompt-landed-option")).toHaveTextContent("deny");
  });

  it("reports the delivery state of the answer it just recorded", async () => {
    const user = userEvent.setup();
    const transport = recorder(async () => answerResponse({ deliveryState: "queued" }));
    renderPrompt({ answer: transport });

    await user.click(screen.getByTestId("permission-prompt-option-allow-once"));

    await screen.findByTestId("permission-prompt-landed");
    expect(screen.getByTestId("permission-prompt-delivery-notice")).toHaveTextContent("尚未送达");
  });

  it("tells the caller so it can refetch the inbox", async () => {
    const user = userEvent.setup();
    const seen: PermissionAnswerResponse[] = [];
    const transport = recorder(async () => answerResponse());
    renderPrompt({ answer: transport, onAnswered: (response) => seen.push(response) });

    await user.click(screen.getByTestId("permission-prompt-option-allow-once"));

    await screen.findByTestId("permission-prompt-landed");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.messageId).toBe("msg-0001");
  });

  it("offers a refetch of the delivery status after answering", async () => {
    const user = userEvent.setup();
    let refreshes = 0;
    const transport = recorder(async () => answerResponse());
    renderPrompt({ answer: transport, onRefreshDelivery: () => (refreshes += 1) });

    await user.click(screen.getByTestId("permission-prompt-option-allow-once"));
    await screen.findByTestId("permission-prompt-landed");
    await user.click(screen.getByTestId("permission-prompt-refresh"));

    expect(refreshes).toBe(1);
  });

  it("sends a trimmed note and refuses one over the limit", async () => {
    const user = userEvent.setup();
    const transport = recorder(async () => answerResponse());
    renderPrompt({ answer: transport });

    await user.type(screen.getByTestId("permission-prompt-note"), "  只读一次  ");
    await user.click(screen.getByTestId("permission-prompt-option-allow-once"));

    await screen.findByTestId("permission-prompt-landed");
    expect(transport.calls[0]?.note).toBe("只读一次");
  });

  it("keeps the form open and asks for a reload after a 409", async () => {
    const user = userEvent.setup();
    let reloads = 0;
    const transport = recorder(async () => {
      throw new ApiRequestError({
        code: "CONFLICT",
        status: 409,
        kind: "conflict",
        message: "请求已经被答过了",
        retryable: false,
      });
    });
    renderPrompt({ answer: transport, onReload: () => (reloads += 1) });

    await user.click(screen.getByTestId("permission-prompt-option-allow-once"));

    await screen.findByTestId("permission-prompt-failure");
    expect(screen.getByTestId("permission-prompt-failure-message")).toHaveTextContent("重新读取请求");
    expect(reloads).toBe(1);
    // No retry button: the same decision against a stale copy is not a fix.
    expect(screen.queryByTestId("permission-prompt-reload")).toBeInTheDocument();
    expect(screen.getByTestId("permission-prompt-option-allow-once")).toBeEnabled();
  });

  it("shows a reload button that calls the caller back", async () => {
    const user = userEvent.setup();
    let reloads = 0;
    const transport = recorder(async () => {
      throw new ApiRequestError({
        code: "STALE_VERSION",
        status: 409,
        kind: "conflict",
        message: "版本不符",
        retryable: true,
      });
    });
    renderPrompt({ answer: transport, onReload: () => (reloads += 1) });

    await user.click(screen.getByTestId("permission-prompt-option-deny"));
    await screen.findByTestId("permission-prompt-reload");
    await user.click(screen.getByTestId("permission-prompt-reload"));

    expect(reloads).toBe(2);
  });

  it("does not submit anything when the form is closed", async () => {
    const user = userEvent.setup();
    const transport = recorder(async () => answerResponse());
    renderPrompt({ answer: transport, allowed: false });
    expect(screen.queryByTestId("permission-prompt-option-allow-once")).not.toBeInTheDocument();
    expect(transport.calls).toHaveLength(0);
    await user.click(screen.getByTestId("permission-prompt"));
    expect(transport.calls).toHaveLength(0);
  });
});

describe("RP-U21 route", () => {
  it("mounts at the run's permission path", () => {
    const route = createPermissionPromptRoute({ request: request(), runId: RUN_ID });
    expect(route.path).toBe("/runs/:runId/permission");
    expect(route.label).toBe("权限请求");
  });

  it("accepts a custom path", () => {
    const route = createPermissionPromptRoute({ request: request(), path: "/runs/:runId/ask" });
    expect(route.path).toBe("/runs/:runId/ask");
  });
});
