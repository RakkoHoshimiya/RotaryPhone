// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import {
  DECISION_LABELS,
  DECISION_OUTCOMES,
  DECISION_TARGETS,
  DeliveryReview,
  MAX_REVIEW_REASON_LENGTH,
  NO_BLOCKERS_TEXT,
  NO_FINDINGS_TEXT,
  NO_REVIEWS_TEXT,
  PASS_NEEDS_CLEAN_TEXT,
  READER_ONLY_TEXT,
  REASON_REQUIRED,
  REVIEW_BLOCKERS,
  REVIEW_BLOCKER_ACTIONS,
  REVIEW_BLOCKER_LABELS,
  REVIEW_DECISIONS,
  REVIEW_FINDINGS,
  REVIEW_FINDING_LABELS,
  REVIEW_PERMISSION,
  SIGN_ELSEWHERE_TEXT,
  blockerRow,
  classifyReviewFailure,
  createReviewSubmitter,
  decisionGate,
  findingRow,
  formatDecidedAt,
  shortHash,
  shortSha,
  type DeliveryReviewRecord,
  type ReviewCandidate,
  type ReviewSubmitInput,
  type ReviewSubmitResult,
} from "@rotaryphone/web/work-orders/review-actions";
import { ApiRequestError } from "@rotaryphone/web/http";

/**
 * 交付审核面板的用例。
 *
 * 这一页只防一类错：**审的不是这个东西**。所以用例按「三样东西各自过期」
 * 分组，再加上「读者不该看见动作」和「重复点击只写一条」。
 */

afterEach(() => {
  cleanup();
});

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const EVIDENCE = "c".repeat(64);

/* ------------------------------------------------------------------ */
/* 夹具                                                                */
/* ------------------------------------------------------------------ */

function candidate(overrides: Partial<ReviewCandidate> = {}): ReviewCandidate {
  return {
    closureId: "closure-1",
    candidateSha: SHA_A,
    evidenceHash: EVIDENCE,
    version: 4,
    workOrderType: "development",
    blockers: [],
    findings: [],
    ...overrides,
  };
}

function record(overrides: Partial<DeliveryReviewRecord> = {}): DeliveryReviewRecord {
  return {
    id: "review-1",
    decision: "return",
    orderVersion: 3,
    resultingVersion: 4,
    candidateSha: SHA_A,
    evidenceHash: EVIDENCE,
    reason: "测试没覆盖 AC-002",
    reviewer: "carol",
    decidedAt: "2026-12-02T01:00:00.000Z",
    blockers: [],
    findings: [],
    ...overrides,
  };
}

function result(overrides: Partial<ReviewSubmitResult> = {}): ReviewSubmitResult {
  return {
    reviewId: "review-2",
    decision: "pass",
    workOrderState: "done",
    workOrderVersion: 5,
    replayed: false,
    ...overrides,
  };
}

interface Harness {
  candidate?: ReviewCandidate;
  reviews?: readonly DeliveryReviewRecord[];
  canReview?: boolean;
  failWith?: unknown;
  result?: ReviewSubmitResult;
  onSubmit?: (input: ReviewSubmitInput) => Promise<ReviewSubmitResult>;
}

function renderPanel(harness: Harness = {}): { submitted: ReviewSubmitInput[]; changed: unknown[] } {
  const submitted: ReviewSubmitInput[] = [];
  const changed: unknown[] = [];
  const value = harness.result ?? result();
  const candidateValue = harness.candidate ?? candidate();
  render(
    <DeliveryReview
      candidate={candidateValue}
      {...(harness.reviews === undefined ? {} : { reviews: harness.reviews })}
      canReview={harness.canReview ?? true}
      onSubmit={
        harness.onSubmit ??
        (async (input) => {
          submitted.push(input);
          if (harness.failWith !== undefined) throw harness.failWith;
          return value;
        })
      }
      onChanged={(outcome) => changed.push(outcome)}
    />,
  );
  return { submitted, changed };
}

function apiError(init: {
  status: number;
  kind?: string;
  code?: string;
  message?: string;
  details?: unknown;
}): ApiRequestError {
  return new ApiRequestError({
    code: (init.code ?? "INTERNAL") as never,
    status: init.status,
    kind: (init.kind ?? "server") as never,
    message: init.message ?? "boom",
    details: init.details,
    retryable: init.status >= 500,
  });
}

/* ------------------------------------------------------------------ */
/* A. 词表                                                             */
/* ------------------------------------------------------------------ */

describe("RP-U26 vocabulary", () => {
  it("keeps exactly the three decisions the server accepts", () => {
    expect([...REVIEW_DECISIONS]).toEqual(["pass", "return", "block"]);
    for (const decision of REVIEW_DECISIONS) {
      expect(DECISION_LABELS[decision]).toBeTruthy();
      expect(DECISION_TARGETS[decision]).toBeTruthy();
      expect(DECISION_OUTCOMES[decision]).toBeTruthy();
    }
  });

  it("sends pass to done, return to ready and block to blocked", () => {
    expect(DECISION_TARGETS["pass"]).toBe("done");
    expect(DECISION_TARGETS["return"]).toBe("ready");
    expect(DECISION_TARGETS["block"]).toBe("blocked");
  });

  it("demands a reason for return and block but not for pass", () => {
    expect(REASON_REQUIRED["pass"]).toBe(false);
    expect(REASON_REQUIRED["return"]).toBe(true);
    expect(REASON_REQUIRED["block"]).toBe(true);
  });

  it("names every blocker the server can raise, with an action", () => {
    for (const code of REVIEW_BLOCKERS) {
      expect(REVIEW_BLOCKER_LABELS[code]).toBeTruthy();
      expect(REVIEW_BLOCKER_ACTIONS[code]).toBeTruthy();
    }
    expect(REVIEW_BLOCKERS.length).toBe(19);
  });

  it("names every finding without treating it as a blocker", () => {
    for (const code of REVIEW_FINDINGS) {
      expect(REVIEW_FINDING_LABELS[code]).toBeTruthy();
      expect(REVIEW_BLOCKERS as readonly string[]).not.toContain(code);
    }
  });

  it("requires workOrder.review to act", () => {
    expect(REVIEW_PERMISSION).toBe("workOrder.review");
  });

  it("exposes the reason cap the API enforces", () => {
    expect(MAX_REVIEW_REASON_LENGTH).toBe(2000);
  });
});

/* ------------------------------------------------------------------ */
/* B. 投影                                                             */
/* ------------------------------------------------------------------ */

describe("RP-U26 blocker rows", () => {
  it("splits a blocker into fact, action and detail", () => {
    const row = blockerRow({ code: "validation-stale", detail: "测的是 bbbbbbbb" });
    expect(row.label).toBe(REVIEW_BLOCKER_LABELS["validation-stale"]);
    expect(row.action).toBe(REVIEW_BLOCKER_ACTIONS["validation-stale"]);
    expect(row.detail).toBe("测的是 bbbbbbbb");
  });

  it("shows a blocker it does not recognise instead of dropping it", () => {
    const row = blockerRow({ code: "brand-new-blocker", detail: "" });
    expect(row.label).toContain("未识别的阻塞项");
    expect(row.label).toContain("brand-new-blocker");
    expect(row.action).toContain("维护者");
  });

  it("shows an unrecognised finding instead of dropping it", () => {
    expect(findingRow({ code: "odd", detail: "" }).label).toContain("未识别的观察项");
  });
});

describe("RP-U26 decision gate", () => {
  it("blocks a pass while any blocker stands", () => {
    const gate = decisionGate("pass", candidate({ blockers: [{ code: "open-issues", detail: "" }] }), "");
    expect(gate.allowed).toBe(false);
    expect(gate.reasons).toContain(PASS_NEEDS_CLEAN_TEXT);
  });

  it("lets a return through with a reason even when blockers stand", () => {
    const value = candidate({ blockers: [{ code: "open-issues", detail: "" }] });
    expect(decisionGate("return", value, "先修").allowed).toBe(true);
  });

  it("refuses a return or a block without a reason", () => {
    expect(decisionGate("return", candidate(), "   ").allowed).toBe(false);
    expect(decisionGate("block", candidate(), "").allowed).toBe(false);
    expect(decisionGate("block", candidate(), "等外部依赖").allowed).toBe(true);
  });

  it("refuses a reason longer than the cap", () => {
    const long = "x".repeat(MAX_REVIEW_REASON_LENGTH + 1);
    expect(decisionGate("return", candidate(), long).allowed).toBe(false);
  });

  it("leaves a clean pass uniquely allowed", () => {
    expect(decisionGate("pass", candidate(), "").allowed).toBe(true);
  });
});

describe("RP-U26 formatting", () => {
  it("shortens shas and hashes", () => {
    expect(shortSha(SHA_A)).toBe("aaaaaaaaaaaa");
    expect(shortSha(null)).toBe("—");
    expect(shortHash(EVIDENCE)).toBe("cccccccc");
    expect(shortHash(undefined)).toBe("—");
  });

  it("prints a decided-at time or a dash", () => {
    expect(formatDecidedAt("2026-12-02T01:00:00.000Z")).toMatch(/^2026-12-02 \d{2}:\d{2}$/);
    expect(formatDecidedAt("nope")).toBe("—");
  });
});

describe("RP-U26 failure classification", () => {
  it("treats a stale version as 'read it again', never as 'retry'", () => {
    const failure = classifyReviewFailure(apiError({ status: 409, kind: "conflict", code: "STALE_VERSION" }));
    expect(failure.kind).toBe("stale");
    expect(failure.reloadRequired).toBe(true);
    expect(failure.retryable).toBe(false);
  });

  it("treats a plain conflict as needing a reread too", () => {
    const failure = classifyReviewFailure(apiError({ status: 409, kind: "conflict", code: "CONFLICT" }));
    expect(failure.reloadRequired).toBe(true);
  });

  it("treats a network drop as retryable because the command key replays", () => {
    const failure = classifyReviewFailure(apiError({ status: 0, kind: "network", code: "NETWORK" }));
    expect(failure.kind).toBe("offline");
    expect(failure.retryable).toBe(true);
    expect(failure.reloadRequired).toBe(false);
    expect(failure.message).toContain("回放");
  });

  it("says the author may not review their own draft", () => {
    const failure = classifyReviewFailure(apiError({ status: 403, kind: "forbidden", code: "FORBIDDEN" }));
    expect(failure.kind).toBe("forbidden");
    expect(failure.message).toContain("作者不能批准自己的稿子");
  });

  it("keeps the server's blockers so the reader sees what stopped a pass", () => {
    const failure = classifyReviewFailure(
      apiError({
        status: 409,
        kind: "conflict",
        code: "CONFLICT",
        details: { blockers: [{ code: "validation-failed", detail: "AC-002" }] },
      }),
    );
    expect(failure.blockers).toHaveLength(1);
    expect(failure.blockers[0]!.code).toBe("validation-failed");
  });

  it("calls an unrecognised throw unknown", () => {
    expect(classifyReviewFailure(new Error("x")).kind).toBe("unknown");
  });
});

/* ------------------------------------------------------------------ */
/* C. 提交端口                                                         */
/* ------------------------------------------------------------------ */

describe("RP-U26 submitter", () => {
  it("posts the three identity facts and the decision", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const submit = createReviewSubmitter({
      projectId: "project-1",
      workOrderId: "wo-7",
      fetch: async (url, init) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ review: { id: "r1", decision: "pass" }, workOrderState: "done" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const outcome = await submit({
      closureId: "closure-1",
      evidenceHash: EVIDENCE,
      expectedVersion: 4,
      decision: "pass",
      candidateSha: SHA_A,
      reason: null,
      commandKey: "key-1",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/api/v1/projects/project-1/work-orders/wo-7/review");
    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    expect(body.closureId).toBe("closure-1");
    expect(body.evidenceHash).toBe(EVIDENCE);
    expect(body.expectedVersion).toBe(4);
    expect(body.candidateSha).toBe(SHA_A);
    expect((calls[0]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("key-1");
    expect(outcome.workOrderState).toBe("done");
  });

  it("turns a 409 into a stale ApiRequestError the page can classify", async () => {
    const submit = createReviewSubmitter({
      projectId: "project-1",
      workOrderId: "wo-7",
      fetch: async () =>
        new Response(JSON.stringify({ code: "STALE_VERSION", message: "工单已被修改" }), {
          status: 409,
          headers: { "content-type": "application/json" },
        }),
    });
    await expect(
      submit({
        closureId: "c",
        evidenceHash: EVIDENCE,
        expectedVersion: 1,
        decision: "pass",
        candidateSha: null,
        reason: null,
        commandKey: "k",
      }),
    ).rejects.toMatchObject({ code: "STALE_VERSION", status: 409 });
  });
});

/* ------------------------------------------------------------------ */
/* D. 渲染                                                             */
/* ------------------------------------------------------------------ */

describe("RP-U26 rendering", () => {
  it("shows the candidate, the evidence hash and the version together", () => {
    renderPanel();
    expect(screen.getByTestId("review-candidate-sha")).toHaveTextContent("aaaaaaaaaaaa");
    expect(screen.getByTestId("review-evidence")).toHaveTextContent("cccccccc");
    expect(screen.getByTestId("review-version")).toHaveTextContent("4");
  });

  it("lists every blocker with what to do about it", () => {
    renderPanel({
      candidate: candidate({
        blockers: [
          { code: "validation-missing", detail: "没有验证记录" },
          { code: "open-issues", detail: "" },
        ],
      }),
    });
    const rows = screen.getAllByTestId("review-blocker");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveAttribute("data-code", "validation-missing");
    expect(rows[0]).toHaveTextContent(REVIEW_BLOCKER_ACTIONS["validation-missing"]);
  });

  it("says the gate is clean when there is nothing blocking", () => {
    renderPanel();
    expect(screen.getByTestId("review-blockers-empty")).toHaveTextContent(NO_BLOCKERS_TEXT);
    expect(screen.getByTestId("review-findings-empty")).toHaveTextContent(NO_FINDINGS_TEXT);
  });

  it("shows findings without letting them block", () => {
    renderPanel({ candidate: candidate({ findings: [{ code: "no-code-change", detail: "设计单" }] }) });
    expect(screen.getByTestId("review-finding")).toHaveAttribute("data-code", "no-code-change");
    expect(screen.queryByTestId("review-blocker")).toBeNull();
  });

  it("does not render any action for a reader", () => {
    renderPanel({ canReview: false });
    expect(screen.getByTestId("review-reader-note")).toHaveTextContent(READER_ONLY_TEXT);
    expect(screen.queryByTestId("review-actions")).toBeNull();
    expect(screen.queryByTestId("review-submit")).toBeNull();
  });

  it("says acceptance signing happens elsewhere", () => {
    renderPanel({ canReview: false });
    expect(screen.getByTestId("review-sign-note")).toHaveTextContent(SIGN_ELSEWHERE_TEXT);
  });

  it("keeps the old decisions visible in the history", () => {
    renderPanel({ reviews: [record(), record({ id: "review-0", decision: "pass", orderVersion: 1, resultingVersion: 2, reason: null })] });
    const rows = screen.getAllByTestId("review-record");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveAttribute("data-decision", "return");
    expect(screen.getByTestId("review-record-reason")).toHaveTextContent("测试没覆盖 AC-002");
  });

  it("says there is no review yet when there is none", () => {
    renderPanel({ reviews: [] });
    expect(screen.getByTestId("review-history-empty")).toHaveTextContent(NO_REVIEWS_TEXT);
  });
});

describe("RP-U26 interaction", () => {
  it("refuses a pass while blockers stand, without calling the server", async () => {
    const { submitted } = renderPanel({
      candidate: candidate({ blockers: [{ code: "validation-failed", detail: "" }] }),
    });
    expect(screen.getByTestId("review-gate")).toHaveTextContent(PASS_NEEDS_CLEAN_TEXT);
    fireEvent.click(screen.getByTestId("review-submit"));
    await waitFor(() => expect(screen.getByTestId("review-failure")).toBeInTheDocument());
    expect(submitted).toHaveLength(0);
  });

  it("refuses a return without a reason, in the same words the API uses", () => {
    renderPanel();
    fireEvent.click(screen.getByLabelText("退回返工"));
    expect(screen.getByTestId("review-gate")).toHaveTextContent("退回必须写理由");
  });

  it("submits a return with its reason and reports the new state", async () => {
    const { submitted, changed } = renderPanel({ result: result({ decision: "return", workOrderState: "ready", workOrderVersion: 4 }) });
    fireEvent.click(screen.getByLabelText("退回返工"));
    fireEvent.change(screen.getByTestId("review-reason"), { target: { value: "补 AC-002 的测试" } });
    fireEvent.click(screen.getByTestId("review-submit"));
    await waitFor(() => expect(screen.getByTestId("review-success")).toBeInTheDocument());
    expect(submitted).toHaveLength(1);
    expect(submitted[0]!.decision).toBe("return");
    expect(submitted[0]!.reason).toBe("补 AC-002 的测试");
    expect(submitted[0]!.expectedVersion).toBe(4);
    expect(changed).toHaveLength(1);
    expect(screen.getByTestId("review-success")).toHaveTextContent("ready");
  });

  it("sends the candidate sha so a test order is reviewed against the right commit", async () => {
    const { submitted } = renderPanel({ candidate: candidate({ workOrderType: "test", candidateSha: SHA_B }) });
    fireEvent.click(screen.getByTestId("review-submit"));
    await waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted[0]!.candidateSha).toBe(SHA_B);
  });

  it("mints one command key per attempt and reuses it across a network retry", async () => {
    let attempt = 0;
    const keys: string[] = [];
    renderPanel({
      onSubmit: async (input) => {
        attempt += 1;
        keys.push(input.commandKey);
        if (attempt === 1) throw apiError({ status: 0, kind: "network", code: "NETWORK" });
        return result();
      },
    });
    fireEvent.click(screen.getByTestId("review-submit"));
    await waitFor(() => expect(screen.getByTestId("review-failure")).toHaveAttribute("data-kind", "offline"));
    fireEvent.click(screen.getByTestId("review-submit"));
    await waitFor(() => expect(screen.getByTestId("review-success")).toBeInTheDocument());
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
  });

  it("mints a new command key after a stale refusal, because that was a different decision", async () => {
    let attempt = 0;
    const keys: string[] = [];
    renderPanel({
      onSubmit: async (input) => {
        attempt += 1;
        keys.push(input.commandKey);
        if (attempt === 1) throw apiError({ status: 409, kind: "conflict", code: "STALE_VERSION" });
        return result();
      },
    });
    fireEvent.click(screen.getByTestId("review-submit"));
    await waitFor(() => expect(screen.getByTestId("review-failure")).toHaveAttribute("data-kind", "stale"));
    expect(screen.getByTestId("review-failure-reload")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("review-submit"));
    await waitFor(() => expect(screen.getByTestId("review-success")).toBeInTheDocument());
    expect(keys[1]).not.toBe(keys[0]);
  });

  it("shows the server's blockers when a pass comes back refused", async () => {
    renderPanel({
      failWith: apiError({
        status: 409,
        kind: "conflict",
        code: "CONFLICT",
        details: { blockers: [{ code: "evidence-unverified", detail: "" }] },
      }),
    });
    fireEvent.click(screen.getByTestId("review-submit"));
    await waitFor(() => expect(screen.getByTestId("review-failure-blockers")).toBeInTheDocument());
    expect(screen.getByTestId("review-failure-blockers")).toHaveTextContent(
      REVIEW_BLOCKER_LABELS["evidence-unverified"],
    );
  });

  it("does not submit twice when the button is clicked twice in one tick", async () => {
    let release: (() => void) | null = null;
    const submitted: ReviewSubmitInput[] = [];
    renderPanel({
      onSubmit: async (input) => {
        submitted.push(input);
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return result();
      },
    });
    const button = screen.getByTestId("review-submit");
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(submitted).toHaveLength(1));
    release!();
    await waitFor(() => expect(screen.getByTestId("review-success")).toBeInTheDocument());
    expect(submitted).toHaveLength(1);
  });

  it("says when a submission was only a replay", async () => {
    renderPanel({ result: result({ replayed: true }) });
    fireEvent.click(screen.getByTestId("review-submit"));
    await waitFor(() => expect(screen.getByTestId("review-success")).toHaveTextContent("回放"));
  });
});

describe("RP-U26 no accidental signing", () => {
  it("never sends a signature from this panel", async () => {
    const input = vi.fn();
    const { submitted } = renderPanel();
    fireEvent.click(screen.getByTestId("review-submit"));
    await waitFor(() => expect(submitted).toHaveLength(1));
    const keys = Object.keys(submitted[0]!);
    expect(keys).not.toContain("signature");
    expect(keys.sort()).toEqual(
      ["candidateSha", "closureId", "commandKey", "decision", "evidenceHash", "expectedVersion", "reason"].sort(),
    );
    expect(input).not.toHaveBeenCalled();
  });
});
