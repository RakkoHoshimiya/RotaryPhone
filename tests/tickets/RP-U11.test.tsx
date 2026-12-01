// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement, type ReactNode } from "react";

import {
  ACTION_LABELS,
  actionsFor,
  classifyReviewFailure,
  createReviewActionsRoute,
  MAX_REASON_LENGTH,
  REVIEW_ACTIONS,
  REVIEW_QUERY_KEYS,
  ReviewActions,
  STATUS_LABELS,
  validateReviewReason,
  type ReviewAction,
  type ReviewRequest,
  type ReviewRunner,
  type ReviewTarget,
} from "@rotaryphone/web/documents/review-actions";
import { ApiRequestError } from "@rotaryphone/web/http";

afterEach(() => {
  cleanup();
});

function target(overrides: Partial<ReviewTarget> = {}): ReviewTarget {
  return {
    documentId: "doc-1",
    revision: 3,
    sha256: "a".repeat(64),
    status: "in_review",
    approvedRev: null,
    ...overrides,
  };
}

function harness(options: {
  target?: ReviewTarget;
  allowed?: readonly ReviewAction[];
  canReview?: boolean;
  runner?: ReviewRunner;
} = {}) {
  const calls: ReviewRequest[] = [];
  const invalidated: unknown[][] = [];
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const spy = queryClient.invalidateQueries.bind(queryClient);
  queryClient.invalidateQueries = ((args?: { queryKey?: readonly unknown[] }) => {
    if (args?.queryKey) invalidated.push([...args.queryKey]);
    return spy(args as never);
  }) as typeof queryClient.invalidateQueries;

  const outcome = {
    documentId: "doc-1",
    revision: 3,
    status: "approved" as const,
    approvedRev: 3,
  };

  const runner: ReviewRunner =
    options.runner ??
    (async (request) => {
      calls.push(request);
      return outcome;
    });

  const reviewed: unknown[] = [];
  const reloads: number[] = [];

  const element = createElement(
    QueryClientProvider,
    { client: queryClient },
    createElement(ReviewActions, {
      target: options.target ?? target(),
      allowedActions: options.allowed ?? ["approve", "reject"],
      review: runner,
      ...(options.canReview === undefined ? {} : { canReview: options.canReview }),
      onReviewed: (result) => reviewed.push(result),
      onReload: () => reloads.push(1),
      queryClient,
    }) as ReactNode,
  );

  return { render: () => render(element), calls, invalidated, reviewed, reloads, queryClient };
}

describe("RP-U11 who may act", () => {
  it("gives a reader no actions at all", async () => {
    const view = harness({ allowed: [], canReview: false });
    view.render();

    expect(screen.getByTestId("review-actions")).toBeInTheDocument();
    expect(screen.getByTestId("review-readonly").textContent).toContain("只能阅读");
    expect(screen.queryByTestId("review-action-approve")).toBeNull();
    expect(screen.queryByTestId("review-action-reject")).toBeNull();
    expect(screen.queryByTestId("review-action-submit")).toBeNull();
    // Not even the reason box: there is nothing to submit it with.
    expect(screen.queryByLabelText("理由")).toBeNull();
  });

  it("renders a disabled-free action row only for what the server allowed", async () => {
    const view = harness({ allowed: ["approve"] });
    view.render();

    expect(screen.getByTestId("review-action-approve")).toBeInTheDocument();
    expect(screen.queryByTestId("review-action-reject")).toBeNull();
    expect(screen.getByTestId("review-action-approve")).not.toBeDisabled();
  });

  it("ignores allowed actions when the viewer is known to be a reader", async () => {
    const view = harness({ allowed: ["approve", "reject"], canReview: false });
    view.render();

    expect(screen.queryByTestId("review-action-approve")).toBeNull();
    expect(screen.getByTestId("review-readonly")).toBeInTheDocument();
  });

  it("derives the same list the server would", () => {
    expect(actionsFor("draft", true)).toEqual(["submit"]);
    expect(actionsFor("in_review", true)).toEqual(["approve", "reject"]);
    expect(actionsFor("approved", true)).toEqual([]);
    expect(actionsFor(null, true)).toEqual(["submit"]);
    expect(actionsFor("in_review", false)).toEqual([]);
  });

  it("shows an already approved revision as done rather than offering it again", async () => {
    const view = harness({ target: target({ status: "approved", approvedRev: 3 }), allowed: [] });
    view.render();

    expect(screen.getByTestId("review-readonly").textContent).toContain("已经批准");
    expect(screen.getByTestId("review-meta").textContent).toContain(STATUS_LABELS.approved);
  });
});

describe("RP-U11 the reason rule", () => {
  it("refuses a rejection with no reason and sends nothing", async () => {
    const user = userEvent.setup();
    const view = harness();
    view.render();

    await user.click(screen.getByTestId("review-action-reject"));

    expect(screen.getByTestId("review-reason-error").textContent).toContain("退回必须写明理由");
    expect(view.calls).toHaveLength(0);
  });

  it("treats a whitespace-only reason as no reason", () => {
    expect(validateReviewReason("reject", "   \n  ")).toContain("退回必须写明理由");
    expect(validateReviewReason("reject", "范围写错了")).toBeNull();
    expect(validateReviewReason("approve", "")).toBeNull();
    expect(validateReviewReason("submit", "")).toBeNull();
  });

  it("refuses an over-long reason before sending it", () => {
    expect(validateReviewReason("reject", "x".repeat(MAX_REASON_LENGTH + 1))).toContain("最多");
  });

  it("sends the trimmed reason with the rejection", async () => {
    const user = userEvent.setup();
    const view = harness();
    view.render();

    await user.type(screen.getByLabelText("理由"), "  缺少回滚方案  ");
    await user.click(screen.getByTestId("review-action-reject"));

    await waitFor(() => expect(view.calls).toHaveLength(1));
    expect(view.calls[0]).toMatchObject({
      action: "reject",
      reason: "缺少回滚方案",
      documentId: "doc-1",
      revision: 3,
      expectedVersion: 3,
    });
  });

  it("omits the reason entirely when approving with an empty box", async () => {
    const user = userEvent.setup();
    const view = harness();
    view.render();

    await user.click(screen.getByTestId("review-action-approve"));

    await waitFor(() => expect(view.calls).toHaveLength(1));
    expect(view.calls[0]).not.toHaveProperty("reason");
    expect(view.calls[0]?.action).toBe("approve");
  });
});

describe("RP-U11 pinning and refresh", () => {
  it("pins the revision and the hash that were read", async () => {
    const user = userEvent.setup();
    const view = harness({ target: target({ revision: 7, sha256: "b".repeat(64) }) });
    view.render();

    await user.click(screen.getByTestId("review-action-approve"));

    await waitFor(() => expect(view.calls).toHaveLength(1));
    expect(view.calls[0]).toMatchObject({ expectedVersion: 7, expectedSha: "b".repeat(64) });
  });

  it("leaves the hash out when the read view does not know it", async () => {
    const user = userEvent.setup();
    const view = harness({ target: target({ sha256: null }) });
    view.render();

    await user.click(screen.getByTestId("review-action-approve"));

    await waitFor(() => expect(view.calls).toHaveLength(1));
    expect(view.calls[0]).not.toHaveProperty("expectedSha");
  });

  it("refreshes the read view after a decision", async () => {
    const user = userEvent.setup();
    const view = harness();
    view.render();

    await user.click(screen.getByTestId("review-action-approve"));

    await waitFor(() => expect(view.reviewed).toHaveLength(1));
    expect((view.reviewed[0] as { status: string }).status).toBe("approved");
    expect(view.invalidated).toEqual(REVIEW_QUERY_KEYS.map((key) => [...key]));
    expect((screen.getByLabelText("理由") as HTMLTextAreaElement).value).toBe("");
  });

  it("reuses the command key after a failure so a retry replays", async () => {
    const user = userEvent.setup();
    const keys: string[] = [];
    let attempts = 0;
    const view = harness({
      runner: async (request) => {
        keys.push(request.commandKey);
        attempts += 1;
        if (attempts === 1) {
          throw new ApiRequestError({
            code: "HARNESS_UNAVAILABLE",
            status: 503,
            kind: "unavailable",
            message: "服务暂时不可用",
            retryable: true,
          });
        }
        return { documentId: "doc-1", revision: 3, status: "approved", approvedRev: 3 };
      },
    });
    view.render();

    await user.click(screen.getByTestId("review-action-approve"));
    await waitFor(() => expect(screen.getByTestId("review-failure")).toBeInTheDocument());
    await user.click(screen.getByTestId("review-action-approve"));
    await waitFor(() => expect(keys).toHaveLength(2));

    expect(keys[0]).toBe(keys[1]);
  });
});

describe("RP-U11 stale revisions and failures", () => {
  it("stops and asks to reload when the document moved on", async () => {
    const user = userEvent.setup();
    const view = harness({
      runner: async () => {
        throw new ApiRequestError({
          code: "STALE_VERSION",
          status: 409,
          kind: "conflict",
          message: "文档已更新",
          details: { currentRev: 5 },
          retryable: false,
        });
      },
    });
    view.render();

    await user.click(screen.getByTestId("review-action-approve"));

    await waitFor(() => expect(screen.getByTestId("review-failure")).toBeInTheDocument());
    expect(screen.getByTestId("review-failure").textContent).toContain("已更新到第 5 版");
    expect(screen.getByTestId("review-action-approve")).toBeDisabled();
    expect(screen.getByTestId("review-action-reject")).toBeDisabled();

    await user.click(screen.getByTestId("review-reload"));
    expect(view.reloads).toHaveLength(1);
    expect(screen.queryByTestId("review-failure")).toBeNull();
  });

  it("names the server revision in the stale message and never re-reads by itself", async () => {
    const failure = classifyReviewFailure(
      new ApiRequestError({
        code: "STALE_VERSION",
        status: 409,
        kind: "conflict",
        message: "x",
        details: { currentVersion: 9 },
        retryable: false,
      }),
    );
    expect(failure.stale).toBe(true);
    expect(failure.remoteRev).toBe(9);
    expect(failure.message).toContain("第 9 版");
  });

  it("explains a forbidden action instead of pretending it worked", async () => {
    const user = userEvent.setup();
    const view = harness({
      runner: async () => {
        throw new ApiRequestError({
          code: "FORBIDDEN",
          status: 403,
          kind: "forbidden",
          message: "nope",
          retryable: false,
        });
      },
    });
    view.render();

    await user.click(screen.getByTestId("review-action-approve"));
    await waitFor(() => expect(screen.getByTestId("review-failure").textContent).toContain("不能做这个评审动作"));
  });

  it("routes a server-side reason complaint back to the reason box", () => {
    const failure = classifyReviewFailure(
      new ApiRequestError({
        code: "VALIDATION_FAILED",
        status: 422,
        kind: "invalid",
        message: "退回必须写明理由",
        details: { field: "reason" },
        retryable: false,
      }),
    );
    expect(failure.field).toBe("reason");
  });

  it("says a missing approved revision is a sequencing problem", () => {
    const failure = classifyReviewFailure(
      new ApiRequestError({
        code: "DEPENDENCY_NOT_READY",
        status: 409,
        kind: "conflict",
        message: "x",
        retryable: false,
      }),
    );
    expect(failure.message).toContain("先保存一版再送审");
  });
});

describe("RP-U11 route and vocabulary", () => {
  it("registers a route", () => {
    const route = createReviewActionsRoute({
      target: target(),
      allowedActions: ["approve"],
      review: async () => ({ documentId: "doc-1", revision: 3, status: "approved", approvedRev: 3 }),
    });
    expect(route.path).toBe("/documents/:documentId/review");
    expect(route.label).toBe("评审");
    expect(route.element).toBeTruthy();
  });

  it("keeps the action vocabulary aligned with the API", () => {
    expect([...REVIEW_ACTIONS]).toEqual(["submit", "approve", "reject"]);
    expect(ACTION_LABELS.reject).toBe("退回");
    expect(Object.keys(STATUS_LABELS)).toEqual(["draft", "in_review", "approved"]);
  });
});
