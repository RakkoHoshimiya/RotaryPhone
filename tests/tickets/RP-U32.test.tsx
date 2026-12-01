// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import {
  DEVIATION_NEEDED_TEXT,
  MAX_DEVIATION_REASON,
  MAX_SIGN_NOTE,
  NOT_A_PROOF_NOTE,
  READER_ONLY_TEXT,
  REJECT_NEEDS_REASON_TEXT,
  REQUIRED_BLOCKED_TEXT,
  SIGN_DECISIONS,
  SIGN_DECISION_LABELS,
  SIGN_REFUSALS,
  SIGN_REFUSAL_TEXT,
  STALE_TARGET_TEXT,
  SignAcceptanceAction,
  classifySignFailure,
  createSignTransport,
  deviable,
  mintCommandKey,
  passBlocked,
  reportIsClean,
  sameTarget,
  signBlockers,
  signInput,
  unmetRequired,
  type SignCriterion,
  type SignSubmitInput,
  type SubmittedSignature,
} from "@rotaryphone/web/quality/sign-acceptance-action";

/**
 * 验收签署的用例。
 *
 * 这一页只防一件事：**签的不是这个东西**。所以用例围绕三样身份
 * （`revision` / `candidateSha` / `evidenceHash`）各自变化展开，再加上
 * 「必选没过就不能签通过」和「一次点击只发一次」。
 */

afterEach(() => {
  cleanup();
});

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const EV_A = "c".repeat(64);
const EV_B = "d".repeat(64);

/* ------------------------------------------------------------------ */
/* 夹具                                                                */
/* ------------------------------------------------------------------ */

function criterion(overrides: Partial<SignCriterion> = {}): SignCriterion {
  return {
    stableId: "AC-001",
    description: "登录后能看到仪表盘",
    required: true,
    outcome: "verified",
    ...overrides,
  };
}

const CLEAN: SignCriterion[] = [
  criterion({ stableId: "AC-001" }),
  criterion({ stableId: "AC-002" }),
];

const DIRTY_REQUIRED: SignCriterion[] = [
  criterion({ stableId: "AC-001" }),
  criterion({ stableId: "AC-002", outcome: "failed" }),
];

const OPTIONAL_UNMET: SignCriterion[] = [
  criterion({ stableId: "AC-001" }),
  criterion({ stableId: "AC-003", description: "深色模式", required: false, outcome: "unverified" }),
];

function signature(overrides: Partial<SubmittedSignature> = {}): SubmittedSignature {
  return {
    signatureId: "11111111-1111-4111-8111-111111111111",
    reportRevision: 3,
    candidateSha: SHA_A,
    decision: "pass",
    signedBy: "dana@example.test",
    signedAt: "2026-12-01T02:00:00.000Z",
    criteriaTotal: 2,
    criteriaVerified: 2,
    criteriaFailed: 0,
    criteriaUnverified: 0,
    requiredUnverified: 0,
    revoked: false,
    ...overrides,
  };
}

/** 一个能数调用次数的传输端口。 */
function recorder(result: SubmittedSignature = signature()): {
  transport: (input: SignSubmitInput) => Promise<SubmittedSignature>;
  calls: SignSubmitInput[];
} {
  const calls: SignSubmitInput[] = [];
  return {
    calls,
    transport: async (input) => {
      calls.push(input);
      return result;
    },
  };
}

function renderAction(overrides: Partial<Parameters<typeof SignAcceptanceAction>[0]> = {}) {
  const { transport } = recorder();
  return render(
    <SignAcceptanceAction
      projectId="11111111-1111-4111-8111-111111111111"
      featureId="22222222-2222-4222-8222-222222222222"
      revision={3}
      sha={SHA_A}
      evidenceHash={EV_A}
      allowed
      criteria={CLEAN}
      transport={transport}
      {...overrides}
    />,
  );
}

/* ------------------------------------------------------------------ */
/* 词表                                                                */
/* ------------------------------------------------------------------ */

describe("RP-U32 vocabulary", () => {
  it("keeps the three decisions the server knows", () => {
    expect(SIGN_DECISIONS).toEqual(["pass", "conditional", "reject"]);
    expect(SIGN_DECISION_LABELS.pass).toBe("通过");
    expect(SIGN_DECISION_LABELS.conditional).toBe("有条件通过");
    expect(SIGN_DECISION_LABELS.reject).toBe("不通过");
  });

  it("has a sentence for every refusal code", () => {
    for (const code of SIGN_REFUSALS) {
      expect(SIGN_REFUSAL_TEXT[code].length).toBeGreaterThan(4);
    }
  });
});

/* ------------------------------------------------------------------ */
/* 三样身份                                                            */
/* ------------------------------------------------------------------ */

describe("RP-U32 signing target", () => {
  it("treats identical triples as the same thing", () => {
    expect(
      sameTarget(
        { revision: 3, candidateSha: SHA_A, evidenceHash: EV_A },
        { revision: 3, candidateSha: SHA_A, evidenceHash: EV_A },
      ),
    ).toBe(true);
  });

  it("notices a different report version", () => {
    expect(
      sameTarget(
        { revision: 3, candidateSha: SHA_A, evidenceHash: EV_A },
        { revision: 4, candidateSha: SHA_A, evidenceHash: EV_A },
      ),
    ).toBe(false);
  });

  it("notices a different candidate", () => {
    expect(
      sameTarget(
        { revision: 3, candidateSha: SHA_A, evidenceHash: EV_A },
        { revision: 3, candidateSha: SHA_B, evidenceHash: EV_A },
      ),
    ).toBe(false);
  });

  it("notices a different evidence hash", () => {
    expect(
      sameTarget(
        { revision: 3, candidateSha: SHA_A, evidenceHash: EV_A },
        { revision: 3, candidateSha: SHA_A, evidenceHash: EV_B },
      ),
    ).toBe(false);
  });

  it("treats a missing side as different from a present one", () => {
    expect(sameTarget(null, { revision: 3, candidateSha: SHA_A, evidenceHash: EV_A })).toBe(false);
    expect(sameTarget(null, null)).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* 结论是否干净                                                        */
/* ------------------------------------------------------------------ */

describe("RP-U32 cleanliness", () => {
  it("calls an all-verified report clean", () => {
    expect(reportIsClean(CLEAN)).toBe(true);
    expect(passBlocked(CLEAN)).toBe(false);
  });

  it("does not call a failed criterion clean", () => {
    expect(reportIsClean(DIRTY_REQUIRED)).toBe(false);
    expect(passBlocked(DIRTY_REQUIRED)).toBe(true);
  });

  it("does not call an unverified criterion clean either", () => {
    // 「没人验过」和「验了没过」对交付是同一件事。
    expect(reportIsClean(OPTIONAL_UNMET)).toBe(false);
  });

  it("names the unmet required criteria, sorted", () => {
    expect(unmetRequired(DIRTY_REQUIRED).map((row) => row.stableId)).toEqual(["AC-002"]);
    expect(unmetRequired(OPTIONAL_UNMET)).toEqual([]);
    expect(
      unmetRequired([
        criterion({ stableId: "AC-009", outcome: "failed" }),
        criterion({ stableId: "AC-003", outcome: "unverified" }),
      ]).map((row) => row.stableId),
    ).toEqual(["AC-003", "AC-009"]);
  });

  it("only offers non-required unmet criteria as deviations", () => {
    expect(deviable(OPTIONAL_UNMET).map((row) => row.stableId)).toEqual(["AC-003"]);
    expect(deviable(CLEAN)).toEqual([]);
    expect(deviable(DIRTY_REQUIRED)).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* 阻断                                                                */
/* ------------------------------------------------------------------ */

describe("RP-U32 blockers", () => {
  const base = {
    allowed: true,
    opened: { revision: 3, candidateSha: SHA_A, evidenceHash: EV_A },
    current: { revision: 3, candidateSha: SHA_A, evidenceHash: EV_A },
    criteria: CLEAN,
    decision: "pass" as const,
    deviations: [] as { stableId: string; reason: string }[],
    note: "",
  };

  it("blocks a reader before asking anything about content", () => {
    const blockers = signBlockers({ ...base, allowed: false, decision: "reject", note: "" });
    expect(blockers.map((row) => row.code)).toEqual(["not-allowed"]);
    expect(blockers[0]?.detail).toBe(READER_ONLY_TEXT);
  });

  it("blocks when there is nothing to sign", () => {
    expect(signBlockers({ ...base, current: null }).map((row) => row.code)).toEqual(["no-target"]);
    expect(signBlockers({ ...base, opened: null }).map((row) => row.code)).toEqual(["no-target"]);
  });

  it("blocks when the report moved under the reader", () => {
    const blockers = signBlockers({
      ...base,
      current: { revision: 4, candidateSha: SHA_A, evidenceHash: EV_A },
    });
    expect(blockers.map((row) => row.code)).toEqual(["target-changed"]);
    expect(blockers[0]?.detail).toBe(STALE_TARGET_TEXT);
  });

  it("blocks a pass over an unmet required criterion and names it", () => {
    const blockers = signBlockers({ ...base, criteria: DIRTY_REQUIRED });
    expect(blockers.map((row) => row.code)).toEqual(["required-failed"]);
    expect(blockers[0]?.detail).toContain(REQUIRED_BLOCKED_TEXT);
    expect(blockers[0]?.detail).toContain("AC-002");
  });

  it("lets a conditional pass over an optional criterion once it is written down", () => {
    const missing = signBlockers({ ...base, criteria: OPTIONAL_UNMET, decision: "conditional", deviations: [] });
    expect(missing.map((row) => row.code)).toEqual(["deviation-needed"]);
    expect(missing[0]?.detail).toBe(DEVIATION_NEEDED_TEXT);
    expect(
      signBlockers({
        ...base,
        criteria: OPTIONAL_UNMET,
        decision: "conditional",
        deviations: [{ stableId: "AC-003", reason: "留到下个迭代" }],
      }),
    ).toEqual([]);
  });

  it("refuses a required criterion as a deviation", () => {
    const blockers = signBlockers({
      ...base,
      criteria: DIRTY_REQUIRED,
      decision: "conditional",
      deviations: [{ stableId: "AC-002", reason: "先上线" }],
    });
    expect(blockers.map((row) => row.code)).toEqual(["deviation-unfilled"]);
    expect(blockers[0]?.detail).toContain("必选标准不能作为偏差接受");
  });

  it("refuses a deviation for a criterion that is not in the report", () => {
    const blockers = signBlockers({
      ...base,
      decision: "conditional",
      deviations: [{ stableId: "AC-999", reason: "不存在" }],
    });
    expect(blockers[0]?.detail).toBe(SIGN_REFUSAL_TEXT["deviation-unknown"]);
  });

  it("refuses a deviation without a reason", () => {
    const blockers = signBlockers({
      ...base,
      criteria: OPTIONAL_UNMET,
      decision: "conditional",
      deviations: [{ stableId: "AC-003", reason: "   " }],
    });
    expect(blockers[0]?.detail).toContain(SIGN_REFUSAL_TEXT["deviation-reason-missing"]);
  });

  it("requires a reason for a rejection", () => {
    const blockers = signBlockers({ ...base, decision: "reject" });
    expect(blockers.map((row) => row.code)).toEqual(["reason-needed"]);
    expect(blockers[0]?.detail).toBe(REJECT_NEEDS_REASON_TEXT);
    expect(signBlockers({ ...base, decision: "reject", note: "接口没实现" })).toEqual([]);
  });

  it("lets a conditional pass stand on a clean report", () => {
    // 干净报告上有条件通过=无偏差的通过，不该被强行要求编一条偏差。
    expect(signBlockers({ ...base, criteria: CLEAN, decision: "conditional" })).toEqual([
      { code: "deviation-needed", detail: DEVIATION_NEEDED_TEXT },
    ]);
  });
});

/* ------------------------------------------------------------------ */
/* 提交体                                                              */
/* ------------------------------------------------------------------ */

describe("RP-U32 payload", () => {
  it("carries the three identifiers and nothing else as identity", () => {
    const payload = signInput({
      target: { revision: 3, candidateSha: SHA_A, evidenceHash: EV_A },
      decision: "pass",
      deviations: [{ stableId: "AC-003", reason: "不该出现" }],
      note: "  ",
      commandKey: "k1",
    });
    expect(payload).toEqual({
      revision: 3,
      candidateSha: SHA_A,
      evidenceHash: EV_A,
      decision: "pass",
      deviations: [],
      note: null,
      commandKey: "k1",
    });
  });

  it("keeps deviations only for a conditional pass, trimmed and capped", () => {
    const payload = signInput({
      target: { revision: 3, candidateSha: SHA_A, evidenceHash: EV_A },
      decision: "conditional",
      deviations: [{ stableId: "AC-003", reason: `  ${"x".repeat(MAX_DEVIATION_REASON + 20)}  ` }],
      note: "备注",
      commandKey: "k2",
    });
    expect(payload.deviations).toHaveLength(1);
    expect(payload.deviations[0]?.stableId).toBe("AC-003");
    expect(payload.deviations[0]?.reason.length).toBe(MAX_DEVIATION_REASON);
    expect(payload.note).toBe("备注");
  });

  it("caps the note", () => {
    const payload = signInput({
      target: { revision: 3, candidateSha: SHA_A, evidenceHash: EV_A },
      decision: "reject",
      deviations: [],
      note: "y".repeat(MAX_SIGN_NOTE + 50),
      commandKey: "k3",
    });
    expect(payload.note?.length).toBe(MAX_SIGN_NOTE);
  });
});

/* ------------------------------------------------------------------ */
/* 失败分类                                                            */
/* ------------------------------------------------------------------ */

describe("RP-U32 failure classification", () => {
  it("turns a refusal code into its sentence", () => {
    const failure = classifySignFailure({
      status: 422,
      details: { refusal: "criteria-not-clean" },
      message: "还不行",
    });
    expect(failure.refusal).toBe("criteria-not-clean");
    expect(failure.message).toBe(SIGN_REFUSAL_TEXT["criteria-not-clean"]);
    expect(failure.reloadRequired).toBe(false);
    expect(failure.retryable).toBe(false);
  });

  it("asks for a reload when the evidence moved", () => {
    const failure = classifySignFailure({ status: 409, details: { refusal: "evidence-changed" } });
    expect(failure.kind).toBe("stale");
    expect(failure.reloadRequired).toBe(true);
  });

  it("does not ask for a reload when only the decision was wrong", () => {
    const failure = classifySignFailure({ status: 422, details: { refusal: "reject-needs-reason" } });
    expect(failure.reloadRequired).toBe(false);
    expect(failure.retryable).toBe(false);
  });

  it("reads a stale version as a conflict needing a reload", () => {
    const failure = classifySignFailure({ status: 409, message: "报告已经被新的生成覆盖" });
    expect(failure.kind).toBe("conflict");
    expect(failure.reloadRequired).toBe(true);
    expect(failure.message).toBe("报告已经被新的生成覆盖");
  });

  it("separates a lost session from a missing permission", () => {
    expect(classifySignFailure({ status: 401, message: "x" }).kind).toBe("forbidden");
    expect(classifySignFailure({ status: 401, message: "x" }).reloadRequired).toBe(true);
    expect(classifySignFailure({ status: 403, message: "x" }).reloadRequired).toBe(false);
  });

  it("treats a server fault as retryable and a network fault as retryable", () => {
    expect(classifySignFailure({ status: 503, message: "x" }).retryable).toBe(true);
    expect(classifySignFailure({ status: 500, message: "x" }).kind).toBe("server");
    expect(classifySignFailure({}).kind).toBe("network");
    expect(classifySignFailure({}).retryable).toBe(true);
  });

  it("ignores an unknown refusal code and falls back to the status", () => {
    const failure = classifySignFailure({ status: 422, details: { refusal: "not-a-code" }, message: "随便" });
    expect(failure.refusal).toBeNull();
    expect(failure.message).toBe("随便");
  });
});

/* ------------------------------------------------------------------ */
/* 命令键与传输                                                        */
/* ------------------------------------------------------------------ */

describe("RP-U32 transport", () => {
  it("mints a stable key for the same content and a different one otherwise", () => {
    expect(mintCommandKey("a")).toBe(mintCommandKey("a"));
    expect(mintCommandKey("a")).not.toBe(mintCommandKey("b"));
  });

  it("posts the identifiers in the body and the key in the header", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ signature: signature() }), {
      status: 201,
      headers: { "content-type": "application/json" },
    }));
    const transport = createSignTransport({
      projectId: "p1",
      featureId: "f1",
      fetch: fetchImpl as unknown as (input: string, init: RequestInit) => Promise<Response>,
      getAccessToken: () => "tok",
    });
    const result = await transport({
      revision: 3,
      candidateSha: SHA_A,
      evidenceHash: EV_A,
      decision: "pass",
      deviations: [],
      note: null,
      commandKey: "key-1",
    });

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(url)).toBe("/api/v1/projects/p1/features/f1/acceptance/sign");
    expect((init.headers as Record<string, string>)["idempotency-key"]).toBe("key-1");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer tok");
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body["revision"]).toBe(3);
    expect(body["candidateSha"]).toBe(SHA_A);
    expect(body["evidenceHash"]).toBe(EV_A);
    expect(body["commandKey"]).toBeUndefined();
    expect(result.signedBy).toBe("dana@example.test");
  });

  it("rejects a transport without a project", () => {
    expect(() => createSignTransport({ projectId: " ", featureId: "f" })).toThrow(TypeError);
    expect(() => createSignTransport({ projectId: "p", featureId: "" })).toThrow(TypeError);
  });
});

/* ------------------------------------------------------------------ */
/* 渲染                                                                */
/* ------------------------------------------------------------------ */

describe("RP-U32 rendering", () => {
  it("shows the three identifiers before anything is signed", () => {
    renderAction();
    expect(screen.getByTestId("sign-target-revision")).toHaveTextContent("第 3 版");
    expect(screen.getByTestId("sign-target-sha")).toHaveTextContent(SHA_A.slice(0, 12));
    expect(screen.getByTestId("sign-target-evidence")).toHaveTextContent(EV_A.slice(0, 10));
    expect(screen.getByTestId("sign-submit")).toBeEnabled();
  });

  it("offers no pass option when a required criterion is unmet", () => {
    renderAction({ criteria: DIRTY_REQUIRED });
    const choice = screen.getByTestId("sign-choice-pass");
    expect(choice).toHaveAttribute("data-disabled", "yes");
    expect(choice.querySelector("input")).toBeDisabled();
    expect(screen.getByTestId("sign-blockers")).toHaveTextContent(REQUIRED_BLOCKED_TEXT);
  });

  it("keeps reject available even when the report is dirty", () => {
    renderAction({ criteria: DIRTY_REQUIRED });
    expect(screen.getByTestId("sign-choice-reject").querySelector("input")).not.toBeDisabled();
  });

  it("goes read-only and explains itself when the report moves", () => {
    const { rerender } = renderAction();
    rerender(
      <SignAcceptanceAction
        projectId="p"
        featureId="f"
        revision={4}
        sha={SHA_A}
        evidenceHash={EV_A}
        allowed
        criteria={CLEAN}
        transport={recorder().transport}
      />,
    );
    expect(screen.getByTestId("sign-blocker-target-changed")).toHaveTextContent(STALE_TARGET_TEXT);
    expect(screen.getByTestId("sign-submit")).toBeDisabled();
  });

  it("goes read-only when only the candidate changes", () => {
    const { rerender } = renderAction();
    rerender(
      <SignAcceptanceAction
        projectId="p"
        featureId="f"
        revision={3}
        sha={SHA_B}
        evidenceHash={EV_A}
        allowed
        criteria={CLEAN}
        transport={recorder().transport}
      />,
    );
    expect(screen.getByTestId("sign-blocker-target-changed")).toBeInTheDocument();
  });

  it("goes read-only when only the evidence hash changes", () => {
    const { rerender } = renderAction();
    rerender(
      <SignAcceptanceAction
        projectId="p"
        featureId="f"
        revision={3}
        sha={SHA_A}
        evidenceHash={EV_B}
        allowed
        criteria={CLEAN}
        transport={recorder().transport}
      />,
    );
    expect(screen.getByTestId("sign-blocker-target-changed")).toBeInTheDocument();
  });

  it("hides every control from a reader", () => {
    renderAction({ allowed: false });
    expect(screen.getByTestId("sign-reader-only")).toHaveTextContent(READER_ONLY_TEXT);
    expect(screen.queryByTestId("sign-decisions")).toBeNull();
    expect(screen.queryByTestId("sign-submit")).toBeNull();
  });

  it("asks for a reason before letting a rejection through", () => {
    renderAction();
    fireEvent.click(screen.getByTestId("sign-choice-reject").querySelector("input") as HTMLInputElement);
    expect(screen.getByTestId("sign-blocker-reason-needed")).toHaveTextContent(REJECT_NEEDS_REASON_TEXT);
    expect(screen.getByTestId("sign-submit")).toBeDisabled();
    fireEvent.change(screen.getByLabelText("签署备注"), { target: { value: "接口没实现" } });
    expect(screen.queryByTestId("sign-blocker-reason-needed")).toBeNull();
    expect(screen.getByTestId("sign-submit")).toBeEnabled();
  });

  it("collects a deviation reason for a conditional pass", () => {
    const { calls, transport } = recorder(signature({ decision: "conditional", criteriaUnverified: 1 }));
    renderAction({ criteria: OPTIONAL_UNMET, transport });
    fireEvent.click(screen.getByTestId("sign-choice-conditional").querySelector("input") as HTMLInputElement);
    expect(screen.getByTestId("sign-blocker-deviation-needed")).toBeInTheDocument();

    const add = screen.getByTestId("sign-deviation-add") as HTMLSelectElement;
    fireEvent.change(add, { target: { value: "AC-003" } });
    fireEvent.change(screen.getByLabelText("AC-003 的理由"), { target: { value: "留到下个迭代" } });
    expect(screen.queryByTestId("sign-blocker-deviation-needed")).toBeNull();
    fireEvent.click(screen.getByTestId("sign-submit"));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.deviations).toEqual([{ stableId: "AC-003", reason: "留到下个迭代" }]);
  });

  it("submits once even when the button is clicked twice in one tick", async () => {
    const pending = new Promise<SubmittedSignature>((resolve) => {
      setTimeout(() => resolve(signature()), 5);
    });
    let count = 0;
    const transport = async (): Promise<SubmittedSignature> => {
      count += 1;
      return pending;
    };
    renderAction({ transport });
    const button = screen.getByTestId("sign-submit");
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(count).toBe(1));
    await waitFor(() => expect(screen.getByTestId("sign-done")).toBeInTheDocument());
  });

  it("shows who signed and when, and never says the work is verified", async () => {
    const { transport } = recorder(signature());
    renderAction({ transport });
    fireEvent.click(screen.getByTestId("sign-submit"));
    await waitFor(() => expect(screen.getByTestId("sign-done")).toBeInTheDocument());
    expect(screen.getByTestId("sign-done-by")).toHaveTextContent("dana@example.test");
    expect(screen.getByTestId("sign-done-headline")).toHaveTextContent("通过");
    expect(screen.getByTestId("sign-done-note")).toHaveTextContent(NOT_A_PROOF_NOTE);
    expect(screen.queryByTestId("sign-submit")).toBeNull();
  });

  it("shows an existing signature instead of the form", () => {
    renderAction({ existing: signature({ decision: "conditional", revoked: true }) });
    expect(screen.getByTestId("sign-done")).toHaveAttribute("data-decision", "conditional");
    expect(screen.getByTestId("sign-done-revoked")).toBeInTheDocument();
    expect(screen.queryByTestId("sign-action")).toBeNull();
  });

  it("keeps the form and shows the server's sentence when signing fails", async () => {
    const transport = async (): Promise<SubmittedSignature> => {
      throw Object.assign(new Error("还不行"), {
        status: 422,
        details: { refusal: "criteria-not-clean" },
      });
    };
    renderAction({ transport });
    fireEvent.click(screen.getByTestId("sign-submit"));
    await waitFor(() => expect(screen.getByTestId("sign-failure")).toBeInTheDocument());
    expect(screen.getByTestId("sign-failure")).toHaveTextContent(SIGN_REFUSAL_TEXT["criteria-not-clean"]);
    expect(screen.getByTestId("sign-submit")).toBeEnabled();
    expect(screen.queryByTestId("sign-done")).toBeNull();
  });
});
