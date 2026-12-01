// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import {
  EMPTY_DRAFT,
  HUMAN_PROGRESS_PERMISSION,
  HUMAN_PROGRESS_QUERY_KEY,
  HumanProgressForm,
  MANUAL_MODE,
  MAX_PROGRESS_BLOCKERS,
  MAX_PROGRESS_BLOCKER_LENGTH,
  MAX_PROGRESS_NEXT_STEP_LENGTH,
  MAX_PROGRESS_SUMMARY_LENGTH,
  MODE_LABELS,
  RECORDABLE_STATES,
  classifyProgressFailure,
  createHumanProgressTransport,
  describeHistory,
  draftIsEmpty,
  formatBlockers,
  formatRecordedAt,
  mintProgressKey,
  normalizeProgressEntry,
  parseBlockers,
  progressAvailability,
  recordedNotice,
  validateDraft,
  type HumanProgressResponse,
  type HumanProgressTransport,
  type ProgressEntry,
  type ProgressableOrder,
} from "@rotaryphone/web/work-orders/human-progress-form";
import { ApiRequestError } from "@rotaryphone/web/http";

afterEach(() => {
  cleanup();
});

function order(overrides: Partial<ProgressableOrder> = {}): ProgressableOrder {
  return {
    id: "wo-1",
    mode: MANUAL_MODE,
    state: "running",
    version: 5,
    ...overrides,
  };
}

function entry(overrides: Partial<ProgressEntry> = {}): ProgressEntry {
  return {
    id: "entry-1",
    workOrderId: "wo-1",
    seq: 1,
    summary: "搭好了脚手架",
    blockers: [],
    nextStep: null,
    recordedBy: "alice",
    recordedAt: "2026-11-30T02:00:00.000Z",
    orderVersion: 5,
    ...overrides,
  };
}

function response(overrides: Partial<HumanProgressResponse> = {}): HumanProgressResponse {
  return {
    entry: entry(),
    duplicate: false,
    replayed: false,
    ...overrides,
  };
}

type RecordedRequest = {
  summary: string;
  blockers: readonly string[];
  nextStep?: string;
  expectedVersion: number;
  commandKey: string;
};

function recorder(next: () => Promise<HumanProgressResponse>): HumanProgressTransport & {
  calls: RecordedRequest[];
} {
  const calls: RecordedRequest[] = [];
  const fn = (async (request) => {
    calls.push(request);
    return next();
  }) as HumanProgressTransport & { calls: RecordedRequest[] };
  fn.calls = calls;
  return fn;
}

function failure(code: string, message = "服务拒绝", kind = "conflict" as never, status = 409): ApiRequestError {
  return new ApiRequestError({
    code: code as never,
    status,
    kind,
    message,
    retryable: false,
  });
}

async function fillIn(summary: string): Promise<void> {
  const user = userEvent.setup();
  await user.type(screen.getByTestId("human-progress-summary"), summary);
}

describe("RP-U34 vocabulary", () => {
  it("records against a running order only", () => {
    expect([...RECORDABLE_STATES]).toEqual(["running"]);
  });

  it("matches the column value the server stores for a person-worked order", () => {
    expect(MANUAL_MODE).toBe("manual");
    expect(MODE_LABELS[MANUAL_MODE]).toBe("人工执行");
    expect(MODE_LABELS.agent).toBe("自动执行");
  });

  it("mirrors the server's limits", () => {
    // These are the numbers RP-W11 enforces; drifting here means the counter
    // promises something the server rejects.
    expect(MAX_PROGRESS_SUMMARY_LENGTH).toBe(4000);
    expect(MAX_PROGRESS_NEXT_STEP_LENGTH).toBe(2000);
    expect(MAX_PROGRESS_BLOCKERS).toBe(10);
    expect(MAX_PROGRESS_BLOCKER_LENGTH).toBe(200);
  });

  it("asks for the same capability the server checks", () => {
    expect(HUMAN_PROGRESS_PERMISSION).toBe("workOrder.human");
    expect([...HUMAN_PROGRESS_QUERY_KEY]).toEqual(["work-orders", "detail"]);
  });
});

describe("RP-U34 availability", () => {
  it("offers the form for a running manual order to someone who may record", () => {
    expect(progressAvailability(order(), true)).toEqual({
      recordable: true,
      reason: null,
      forbidden: false,
    });
  });

  it("explains that an agent order is written by its run", () => {
    const availability = progressAvailability(order({ mode: "agent" }), true);
    expect(availability.recordable).toBe(false);
    expect(availability.reason).toContain("运行回写");
    expect(availability.forbidden).toBe(false);
  });

  it("points at the start button for a manual order that has not started", () => {
    const availability = progressAvailability(order({ state: "ready" }), true);
    expect(availability.recordable).toBe(false);
    expect(availability.reason).toContain("先点");
    expect(availability.reason).toContain("开始");
  });

  it("names the current state for any other state", () => {
    const availability = progressAvailability(order({ state: "review" }), true);
    expect(availability.recordable).toBe(false);
    expect(availability.reason).toContain("review");
  });

  it("separates a permission refusal from a state refusal", () => {
    const availability = progressAvailability(order(), false);
    expect(availability.recordable).toBe(false);
    expect(availability.forbidden).toBe(true);
    expect(availability.reason).toContain("workOrder.human");
  });

  it("puts the mode check before the permission check", () => {
    // An agent order is not recordable *by anyone*; saying "no permission" there
    // would send the reader to ask for a grant that would not help.
    const availability = progressAvailability(order({ mode: "agent" }), false);
    expect(availability.forbidden).toBe(false);
    expect(availability.reason).toContain("运行回写");
  });
});

describe("RP-U34 draft validation", () => {
  it("refuses an empty summary", () => {
    expect(validateDraft(EMPTY_DRAFT)).toEqual(["请写下这次做了什么：服务端不接受空摘要。"]);
  });

  it("treats whitespace as empty", () => {
    expect(validateDraft({ summary: "   \n\t ", blockers: [], nextStep: "" })).toHaveLength(1);
  });

  it("accepts a summary at the limit and refuses one over it", () => {
    expect(validateDraft({ summary: "x".repeat(MAX_PROGRESS_SUMMARY_LENGTH), blockers: [], nextStep: "" })).toEqual([]);
    const over = validateDraft({
      summary: "x".repeat(MAX_PROGRESS_SUMMARY_LENGTH + 1),
      blockers: [],
      nextStep: "",
    });
    expect(over).toHaveLength(1);
    expect(over[0]).toContain(`${MAX_PROGRESS_SUMMARY_LENGTH}`);
  });

  it("counts blockers and their length", () => {
    const tooMany = validateDraft({
      summary: "做了事",
      blockers: Array.from({ length: MAX_PROGRESS_BLOCKERS + 1 }, (_, index) => `b${index}`),
      nextStep: "",
    });
    expect(tooMany).toHaveLength(1);
    expect(tooMany[0]).toContain(`${MAX_PROGRESS_BLOCKERS}`);

    const tooLong = validateDraft({
      summary: "做了事",
      blockers: ["y".repeat(MAX_PROGRESS_BLOCKER_LENGTH + 1)],
      nextStep: "",
    });
    expect(tooLong).toHaveLength(1);
    expect(tooLong[0]).toContain(`${MAX_PROGRESS_BLOCKER_LENGTH}`);
  });

  it("reports every problem at once, in reading order", () => {
    const problems = validateDraft({
      summary: "x".repeat(MAX_PROGRESS_SUMMARY_LENGTH + 1),
      blockers: Array.from({ length: MAX_PROGRESS_BLOCKERS + 1 }, () => "z"),
      nextStep: "n".repeat(MAX_PROGRESS_NEXT_STEP_LENGTH + 1),
    });
    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain("摘要");
    expect(problems[1]).toContain("阻塞项");
    expect(problems[2]).toContain("下一步");
  });

  it("treats blockers as one-per-line, dropping blanks", () => {
    expect(parseBlockers("等评审\n\n  缺凭据  \n")).toEqual(["等评审", "缺凭据"]);
    expect(formatBlockers(["等评审", "缺凭据"])).toBe("等评审\n缺凭据");
  });

  it("knows an untouched draft", () => {
    expect(draftIsEmpty(EMPTY_DRAFT)).toBe(true);
    expect(draftIsEmpty({ summary: " ", blockers: [], nextStep: "  " })).toBe(true);
    expect(draftIsEmpty({ summary: "做了事", blockers: [], nextStep: "" })).toBe(false);
  });
});

describe("RP-U34 transport", () => {
  it("posts to the project-scoped human-progress path", async () => {
    const urls: string[] = [];
    const bodies: unknown[] = [];
    const transport = createHumanProgressTransport({
      projectId: "11111111-1111-4111-8111-111111111111",
      workOrderId: "wo-1",
      fetch: (async (input: string, init: RequestInit) => {
        urls.push(input);
        bodies.push(JSON.parse(String(init.body)));
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () =>
            JSON.stringify({
              result: {
                entry: {
                  id: "entry-1",
                  workOrderId: "wo-1",
                  seq: 3,
                  summary: "做了事",
                  blockers: ["等评审"],
                  nextStep: "写测试",
                  recordedBy: "alice",
                  recordedAt: "2026-11-30T02:00:00.000Z",
                  orderVersion: 5,
                },
                duplicate: false,
                replayed: false,
              },
            }),
        } as unknown as Response;
      }) as never,
    });

    const result = await transport({
      summary: "  做了事  ",
      blockers: ["等评审"],
      nextStep: "  ",
      expectedVersion: 5,
      commandKey: "key-1",
    });

    expect(urls[0]).toBe(
      "/api/v1/projects/11111111-1111-4111-8111-111111111111/work-orders/wo-1/human-progress",
    );
    expect(bodies[0]).toEqual({
      summary: "做了事",
      blockers: ["等评审"],
      expectedVersion: 5,
      commandKey: "key-1",
    });
    expect(result.entry.seq).toBe(3);
    expect(result.entry.blockers).toEqual(["等评审"]);
  });

  it("sends nextStep when it is given", async () => {
    const bodies: unknown[] = [];
    const transport = createHumanProgressTransport({
      projectId: "11111111-1111-4111-8111-111111111111",
      workOrderId: "wo-1",
      fetch: (async (_input: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () =>
            JSON.stringify({ entry: { id: "e", seq: 1, summary: "s", blockers: [] } }),
        } as unknown as Response;
      }) as never,
    });
    await transport({
      summary: "做了事",
      blockers: [],
      nextStep: "写测试",
      expectedVersion: 5,
      commandKey: "k",
    });
    expect((bodies[0] as { nextStep?: string }).nextStep).toBe("写测试");
  });

  it("needs a project uuid and an order id", () => {
    expect(() =>
      createHumanProgressTransport({ projectId: "not-a-uuid", workOrderId: "wo-1" }),
    ).toThrow(TypeError);
    expect(() =>
      createHumanProgressTransport({
        projectId: "11111111-1111-4111-8111-111111111111",
        workOrderId: "  ",
      }),
    ).toThrow(TypeError);
  });

  it("turns a rejection into an ApiRequestError with the server's message", async () => {
    const transport = createHumanProgressTransport({
      projectId: "11111111-1111-4111-8111-111111111111",
      workOrderId: "wo-1",
      fetch: (async () => ({
        ok: false,
        status: 409,
        headers: new Headers({ "x-request-id": "req-9" }),
        text: async () =>
          JSON.stringify({ code: "STALE_VERSION", message: "工单已被修改（当前版本 7）", details: { currentVersion: 7 } }),
      })) as never,
    });

    await expect(
      transport({ summary: "s", blockers: [], expectedVersion: 5, commandKey: "k" }),
    ).rejects.toMatchObject({
      code: "STALE_VERSION",
      status: 409,
      message: "工单已被修改（当前版本 7）",
      requestId: "req-9",
      details: { currentVersion: 7 },
    });
  });

  it("refuses to pretend an unreadable body was a success", async () => {
    const transport = createHumanProgressTransport({
      projectId: "11111111-1111-4111-8111-111111111111",
      workOrderId: "wo-1",
      fetch: (async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify({ something: "else" }),
      })) as never,
    });
    await expect(
      transport({ summary: "s", blockers: [], expectedVersion: 5, commandKey: "k" }),
    ).rejects.toMatchObject({ code: "INTERNAL", status: 500 });
  });

  it("normalises an entry and drops a body without an id", () => {
    expect(normalizeProgressEntry({ id: "e1", seq: 2, summary: "s", blockers: ["a", 3] })).toMatchObject({
      id: "e1",
      seq: 2,
      blockers: ["a"],
      nextStep: null,
    });
    expect(normalizeProgressEntry({ seq: 2 })).toBeNull();
    expect(normalizeProgressEntry(null)).toBeNull();
  });

  it("mints distinct keys", () => {
    expect(mintProgressKey()).not.toBe(mintProgressKey());
  });
});

describe("RP-U34 failure classification", () => {
  it("keeps the draft and asks for a reload on a stale version", () => {
    const failureInfo = classifyProgressFailure(failure("STALE_VERSION"));
    expect(failureInfo.kind).toBe("stale");
    expect(failureInfo.reloadRequired).toBe(true);
    expect(failureInfo.retryable).toBe(false);
    expect(failureInfo.message).toContain("草稿已保留");
  });

  it("says the outcome is unknown after a dropped connection", () => {
    const offline = classifyProgressFailure(
      new ApiRequestError({ code: "NETWORK", status: 0, kind: "network", message: "", retryable: true }),
    );
    expect(offline.kind).toBe("offline");
    expect(offline.message).toContain("不确定");
    expect(offline.message).toContain("不会记两条");
    expect(offline.retryable).toBe(true);
  });

  it("does not call a timeout a plain success or a plain failure", () => {
    const timeout = classifyProgressFailure(
      new ApiRequestError({ code: "TIMEOUT", status: 0, kind: "timeout", message: "", retryable: true }),
    );
    expect(timeout.kind).toBe("offline");
    expect(timeout.message).toContain("不确定");
  });

  it("passes a conflict through with the server's sentence", () => {
    const conflict = classifyProgressFailure(failure("CONFLICT", "工单当前是 review，不能记录进度"));
    expect(conflict.kind).toBe("conflict");
    expect(conflict.message).toContain("review");
    expect(conflict.reloadRequired).toBe(true);
  });

  it("passes a permission refusal through verbatim", () => {
    const forbidden = classifyProgressFailure(
      new ApiRequestError({ code: "FORBIDDEN", status: 403, kind: "forbidden", message: "你没有该权限", retryable: false }),
    );
    expect(forbidden.message).toBe("你没有该权限");
    expect(forbidden.reloadRequired).toBe(false);
  });

  it("retries a server error without touching the draft", () => {
    const server = classifyProgressFailure(
      new ApiRequestError({ code: "INTERNAL", status: 500, kind: "server", message: "", retryable: true }),
    );
    expect(server.retryable).toBe(true);
    expect(server.reloadRequired).toBe(false);
    expect(server.message).toContain("草稿已保留");
  });

  it("falls back to a plain sentence for anything else", () => {
    expect(classifyProgressFailure(new Error("boom")).kind).toBe("unknown");
    expect(classifyProgressFailure("boom").message).toContain("失败");
  });
});

describe("RP-U34 notices and history", () => {
  it("says plainly when the server already had the entry", () => {
    expect(recordedNotice(response({ duplicate: true }))).toContain("没有写入第二条");
    expect(recordedNotice(response({ replayed: true }))).toContain("没有写入第二条");
    expect(recordedNotice(response({ entry: entry({ seq: 4 }) }))).toContain("第 4 条");
  });

  it("renders a time, and never invents one", () => {
    expect(formatRecordedAt("2026-11-30T02:00:00.000Z")).toMatch(/^2026-11-30 \d{2}:\d{2}$/);
    expect(formatRecordedAt("not-a-time")).toBe("not-a-time");
    expect(formatRecordedAt("")).toBe("未知时间");
  });

  it("shows history newest first without dropping anything", () => {
    const described = describeHistory([entry({ id: "a", seq: 1 }), entry({ id: "c", seq: 3 }), entry({ id: "b", seq: 2 })]);
    expect(described.map((item) => item.seq)).toEqual([3, 2, 1]);
  });
});

describe("RP-U34 the form", () => {
  it("records a draft and clears the boxes only after the server agrees", async () => {
    const record = recorder(async () => response({ entry: entry({ seq: 1 }) }));
    render(
      <HumanProgressForm workOrder={order()} canRecord record={record} />,
    );

    await fillIn("搭好了脚手架");
    await userEvent.setup().click(screen.getByTestId("human-progress-submit"));

    await waitFor(() => expect(screen.getByTestId("human-progress-accepted")).toBeInTheDocument());
    expect(screen.getByTestId("human-progress-accepted")).toHaveTextContent("第 1 条");
    expect(record.calls).toHaveLength(1);
    expect(record.calls[0]).toMatchObject({
      summary: "搭好了脚手架",
      blockers: [],
      expectedVersion: 5,
    });
    expect(screen.getByTestId("human-progress-summary")).toHaveValue("");
  });

  it("keeps the draft when the version went stale", async () => {
    const record = recorder(async () => {
      throw failure("STALE_VERSION", "工单已被修改（当前版本 7）");
    });
    let reloads = 0;
    render(
      <HumanProgressForm
        workOrder={order()}
        canRecord
        record={record}
        onReload={() => {
          reloads += 1;
        }}
      />,
    );

    await fillIn("写了三段话");
    await userEvent.setup().click(screen.getByTestId("human-progress-submit"));

    await waitFor(() => expect(screen.getByTestId("human-progress-failure")).toBeInTheDocument());
    expect(screen.getByTestId("human-progress-summary")).toHaveValue("写了三段话");
    expect(screen.getByTestId("human-progress-failure-message")).toHaveTextContent("草稿已保留");
    expect(reloads).toBe(1);
  });

  it("replays the same key after an identical retry, so history gains one entry", async () => {
    let attempt = 0;
    const record = recorder(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new ApiRequestError({
          code: "NETWORK",
          status: 0,
          kind: "network",
          message: "断网",
          retryable: true,
        });
      }
      return response({ entry: entry({ seq: 1 }), replayed: true });
    });
    render(<HumanProgressForm workOrder={order()} canRecord record={record} />);

    await fillIn("断网前写的内容");
    const user = userEvent.setup();
    await user.click(screen.getByTestId("human-progress-submit"));
    await waitFor(() => expect(screen.getByTestId("human-progress-failure")).toBeInTheDocument());

    await user.click(screen.getByTestId("human-progress-submit"));
    await waitFor(() => expect(screen.getByTestId("human-progress-accepted")).toBeInTheDocument());

    expect(record.calls).toHaveLength(2);
    // Same text, same key: the server sees one command, not two.
    expect(record.calls[0]?.commandKey).toBe(record.calls[1]?.commandKey);
    expect(screen.getByTestId("human-progress-accepted")).toHaveTextContent("没有写入第二条");
  });

  it("mints a new key once the text changes, because it is a different statement", async () => {
    let attempt = 0;
    const record = recorder(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new ApiRequestError({
          code: "NETWORK",
          status: 0,
          kind: "network",
          message: "断网",
          retryable: true,
        });
      }
      return response({ entry: entry({ seq: 2 }) });
    });
    render(<HumanProgressForm workOrder={order()} canRecord record={record} />);

    const user = userEvent.setup();
    await fillIn("第一版");
    await user.click(screen.getByTestId("human-progress-submit"));
    await waitFor(() => expect(screen.getByTestId("human-progress-failure")).toBeInTheDocument());

    await user.type(screen.getByTestId("human-progress-summary"), " 补充");
    await user.click(screen.getByTestId("human-progress-submit"));
    await waitFor(() => expect(screen.getByTestId("human-progress-accepted")).toBeInTheDocument());

    expect(record.calls).toHaveLength(2);
    expect(record.calls[0]?.commandKey).not.toBe(record.calls[1]?.commandKey);
  });

  it("does not submit an empty draft", async () => {
    const record = recorder(async () => response());
    render(<HumanProgressForm workOrder={order()} canRecord record={record} />);

    expect(screen.getByTestId("human-progress-submit")).toBeDisabled();
    expect(screen.getByTestId("human-progress-problems")).toHaveTextContent("空摘要");
    expect(record.calls).toHaveLength(0);
  });

  it("sends blockers one per line and the next step", async () => {
    const record = recorder(async () => response());
    render(<HumanProgressForm workOrder={order()} canRecord record={record} />);

    const user = userEvent.setup();
    await user.type(screen.getByTestId("human-progress-summary"), "做了事");
    await user.type(screen.getByTestId("human-progress-blockers"), "等评审{enter}缺凭据");
    await user.type(screen.getByTestId("human-progress-next-step"), "写测试");
    await user.click(screen.getByTestId("human-progress-submit"));

    await waitFor(() => expect(record.calls).toHaveLength(1));
    expect(record.calls[0]?.blockers).toEqual(["等评审", "缺凭据"]);
    expect(record.calls[0]?.nextStep).toBe("写测试");
  });

  it("refuses a double click before the first response lands", async () => {
    let release: (value: HumanProgressResponse) => void = () => undefined;
    const gate = new Promise<HumanProgressResponse>((resolve) => {
      release = resolve;
    });
    const record = recorder(() => gate);
    render(<HumanProgressForm workOrder={order()} canRecord record={record} />);

    await fillIn("一次就好");
    const user = userEvent.setup();
    const button = screen.getByTestId("human-progress-submit");
    await user.click(button);
    await user.click(button);
    release(response());

    await waitFor(() => expect(screen.getByTestId("human-progress-accepted")).toBeInTheDocument());
    expect(record.calls).toHaveLength(1);
  });

  it("shows history to a reader who may not record", () => {
    render(
      <HumanProgressForm
        workOrder={order()}
        canRecord={false}
        entries={[entry({ seq: 1, summary: "第一条" }), entry({ id: "entry-2", seq: 2, summary: "第二条", blockers: ["等评审"], nextStep: "写测试" })]}
      />,
    );

    expect(screen.queryByTestId("human-progress-form")).toBeNull();
    expect(screen.getByTestId("human-progress-refusal")).toHaveTextContent("workOrder.human");
    expect(screen.getAllByTestId("human-progress-entry")).toHaveLength(2);
    // Newest first.
    expect(screen.getAllByTestId("human-progress-entry")[0]).toHaveTextContent("第二条");
    expect(screen.getByTestId("human-progress-history")).toHaveTextContent("阻塞：等评审");
    expect(screen.getByTestId("human-progress-history")).toHaveTextContent("下一步：写测试");
  });

  it("explains that an agent order has no manual form", () => {
    render(
      <HumanProgressForm
        workOrder={order({ mode: "agent" })}
        canRecord
        entries={[entry({ summary: "运行回写的记录" })]}
      />,
    );
    expect(screen.queryByTestId("human-progress-form")).toBeNull();
    expect(screen.getByTestId("human-progress-refusal")).toHaveTextContent("运行回写");
    expect(screen.getByTestId("human-progress-history")).toHaveTextContent("运行回写的记录");
  });

  it("tells the reader when there is nothing recorded yet", () => {
    render(<HumanProgressForm workOrder={order()} canRecord={false} entries={[]} />);
    expect(screen.getByTestId("human-progress-empty")).toHaveTextContent("还没有人工进度记录");
  });

  it("offers the reload button only when the page must re-read", async () => {
    const record = recorder(async () => {
      throw failure("CONFLICT", "工单当前是 review");
    });
    render(<HumanProgressForm workOrder={order()} canRecord record={record} />);

    await fillIn("做了事");
    await userEvent.setup().click(screen.getByTestId("human-progress-submit"));
    await waitFor(() => expect(screen.getByTestId("human-progress-reload")).toBeInTheDocument());
    expect(screen.getByTestId("human-progress-failure-message")).toHaveTextContent("review");
  });

  it("says so when no transport could be built", () => {
    render(<HumanProgressForm workOrder={order()} canRecord />);
    expect(screen.getByTestId("human-progress-no-transport")).toHaveTextContent("没有可用的提交通道");
  });
});
