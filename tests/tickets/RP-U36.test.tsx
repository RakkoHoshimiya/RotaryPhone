// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import {
  EVIDENCE_REQUIRED_TEXT,
  INTEGRATION_PERMISSION,
  INTEGRATION_PHASES,
  INTEGRATION_REFUSALS,
  INTEGRATION_REFUSAL_TEXT,
  INTEGRATION_STATES,
  INTEGRATION_STATE_LABELS,
  IntegrationAction,
  NO_DELIVERY_TEXT,
  NO_INTENTS_TEXT,
  NOT_A_PROOF_TEXT,
  PHASE_ACTIONS,
  PHASE_HEADLINES,
  READER_ONLY_TEXT,
  RESOLVE_DECISIONS,
  RESOLVE_DECISION_LABELS,
  RESOLVE_REASON_REQUIRED,
  asIntent,
  classifyIntegrationFailure,
  commandKeyFor,
  createIntegrationTransport,
  formatStamp,
  intentPhase,
  isConfirmed,
  isExpired,
  isOpen,
  pickCurrentIntent,
  requestGate,
  resolveCommandKeyFor,
  resolveGate,
  shortHash,
  shortSha,
  type IntegrationCandidate,
  type IntegrationIntentRecord,
  type IntegrationRequestInput,
  type IntegrationRequestResult,
  type IntegrationTarget,
  type ResolveInput,
  type ResolveResult,
} from "@rotaryphone/web/quality/integrate-action";
import { ApiRequestError, type FailureKind } from "@rotaryphone/web/http";

/**
 * 集成操作的用例。
 *
 * 这一页只防两件事：把「已申请」当「已落上」，以及把「不知道」当「失败」重来。
 * 所以用例按「相位说得清」「证据不能凭空给」「重复不排队」分组。
 */

afterEach(() => {
  cleanup();
});

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const EVIDENCE = "c".repeat(64);
const NOW = Date.parse("2026-12-02T04:00:00.000Z");

const TARGET: IntegrationTarget = {
  repositoryId: "11111111-1111-4111-8111-111111111111",
  repositoryName: "rotaryphone",
  ref: "refs/heads/main",
};

const CANDIDATE: IntegrationCandidate = {
  candidateSha: SHA_B,
  approvalId: "approval-1",
  approvalVersion: 2,
  evidenceHash: EVIDENCE,
  validationId: "validation-1",
  validationStatus: "passed",
};

function intent(overrides: Partial<IntegrationIntentRecord> = {}): IntegrationIntentRecord {
  return {
    intentId: "intent-1",
    repositoryId: TARGET.repositoryId,
    ref: TARGET.ref,
    oldSha: SHA_A,
    newSha: SHA_B,
    approvalId: "approval-1",
    approvalVersion: 2,
    workOrderId: null,
    evidence: [],
    owner: "unclaimed",
    deadline: new Date(NOW + 600_000).toISOString(),
    state: "pending",
    attempt: 0,
    observedSha: null,
    detail: null,
    requestedAt: "2026-12-02T03:59:00.000Z",
    settledAt: null,
    ...overrides,
  };
}

function requestResult(overrides: Partial<IntegrationRequestResult> = {}): IntegrationRequestResult {
  return { intent: intent(), location: "/api/v1/integrations/x", replayed: false, ...overrides };
}

function resolveResult(overrides: Partial<ResolveResult> = {}): ResolveResult {
  return {
    intent: intent({ state: "applied", observedSha: SHA_B, settledAt: "2026-12-02T04:01:00.000Z" }),
    retestRequired: false,
    replayed: false,
    ...overrides,
  };
}

function apiError(init: {
  status: number;
  kind?: FailureKind;
  code?: string;
  message?: string;
  details?: unknown;
}): ApiRequestError {
  return new ApiRequestError({
    code: (init.code ?? "INTERNAL") as never,
    status: init.status,
    kind: init.kind ?? "server",
    message: init.message ?? "boom",
    details: init.details,
    retryable: init.status >= 500,
  });
}

interface Harness {
  canRequest?: boolean;
  intents?: readonly IntegrationIntentRecord[];
  expectedTargetSha?: string;
  candidate?: IntegrationCandidate;
  onSubmit?: (input: IntegrationRequestInput) => Promise<IntegrationRequestResult>;
  onResolve?: (intentId: string, input: ResolveInput) => Promise<ResolveResult>;
  onRequested?: (outcome: IntegrationRequestResult) => void;
  onResolved?: (outcome: ResolveResult) => void;
  now?: () => number;
}

function renderPanel(harness: Harness = {}): {
  requests: IntegrationRequestInput[];
  resolves: { intentId: string; input: ResolveInput }[];
} {
  const requests: IntegrationRequestInput[] = [];
  const resolves: { intentId: string; input: ResolveInput }[] = [];
  render(
    <IntegrationAction
      projectId="project-1"
      featureId="feature-1"
      target={TARGET}
      candidate={harness.candidate ?? CANDIDATE}
      expectedTargetSha={harness.expectedTargetSha ?? SHA_A}
      canRequest={harness.canRequest ?? true}
      {...(harness.intents === undefined ? {} : { intents: harness.intents })}
      onSubmit={
        harness.onSubmit ??
        (async (input) => {
          requests.push(input);
          return requestResult();
        })
      }
      onResolve={
        harness.onResolve ??
        (async (intentId, input) => {
          resolves.push({ intentId, input });
          return resolveResult();
        })
      }
      {...(harness.onRequested === undefined ? {} : { onRequested: harness.onRequested })}
      {...(harness.onResolved === undefined ? {} : { onResolved: harness.onResolved })}
      now={harness.now ?? (() => NOW)}
    />,
  );
  return { requests, resolves };
}

/* ------------------------------------------------------------------ */
/* A. 词表                                                             */
/* ------------------------------------------------------------------ */

describe("RP-U36 vocabulary", () => {
  it("keeps the five server states in order, with a label each", () => {
    expect([...INTEGRATION_STATES]).toEqual(["pending", "applied", "unknown", "conflict", "aborted"]);
    for (const state of INTEGRATION_STATES) {
      expect(INTEGRATION_STATE_LABELS[state]).toBeTruthy();
    }
  });

  it("gives every phase both a headline and a next step", () => {
    expect(INTEGRATION_PHASES).toHaveLength(8);
    for (const phase of INTEGRATION_PHASES) {
      expect(PHASE_HEADLINES[phase]).toBeTruthy();
      expect(PHASE_ACTIONS[phase]).toBeTruthy();
    }
  });

  it("names all 24 refusals with a sentence, none empty", () => {
    expect(INTEGRATION_REFUSALS).toHaveLength(24);
    for (const refusal of INTEGRATION_REFUSALS) {
      expect(INTEGRATION_REFUSAL_TEXT[refusal]).toBeTruthy();
    }
  });

  it("asks for integration.request", () => {
    expect(INTEGRATION_PERMISSION).toBe("integration.request");
  });

  it("offers exactly two ways to settle a frozen intent", () => {
    expect([...RESOLVE_DECISIONS]).toEqual(["confirm", "abort"]);
    for (const decision of RESOLVE_DECISIONS) {
      expect(RESOLVE_DECISION_LABELS[decision]).toBeTruthy();
    }
  });
});

/* ------------------------------------------------------------------ */
/* B. 纯投影                                                           */
/* ------------------------------------------------------------------ */

describe("RP-U36 state helpers", () => {
  it("treats pending, unknown and conflict as unresolved", () => {
    expect(isOpen("pending")).toBe(true);
    expect(isOpen("unknown")).toBe(true);
    expect(isOpen("conflict")).toBe(true);
    expect(isOpen("applied")).toBe(false);
    expect(isOpen("aborted")).toBe(false);
  });

  it("calls only applied a confirmation", () => {
    expect(isConfirmed("applied")).toBe(true);
    for (const state of ["pending", "unknown", "conflict", "aborted"] as const) {
      expect(isConfirmed(state)).toBe(false);
    }
  });

  it("treats an unparseable deadline as expired, because someone should look", () => {
    expect(isExpired(intent({ deadline: "not-a-date" }), NOW)).toBe(true);
    expect(isExpired(intent({ deadline: new Date(NOW - 1).toISOString() }), NOW)).toBe(true);
    expect(isExpired(intent({ deadline: new Date(NOW + 1).toISOString() }), NOW)).toBe(false);
  });
});

describe("RP-U36 phase mapping", () => {
  it("splits a waiting intent from one nobody ever claimed", () => {
    expect(intentPhase(intent({ deadline: new Date(NOW + 60_000).toISOString() }), NOW)).toBe("waiting");
    expect(intentPhase(intent({ deadline: new Date(NOW - 60_000).toISOString() }), NOW)).toBe("expired");
  });

  it("maps each settled state to its own phase, never to 'failed'", () => {
    expect(intentPhase(intent({ state: "applied" }), NOW)).toBe("applied");
    expect(intentPhase(intent({ state: "unknown" }), NOW)).toBe("unknown");
    expect(intentPhase(intent({ state: "conflict" }), NOW)).toBe("needs-decision");
    expect(intentPhase(intent({ state: "aborted" }), NOW)).toBe("retest-required");
  });
});

describe("RP-U36 picking the intent to show", () => {
  it("returns null when this branch has no intent at all", () => {
    expect(pickCurrentIntent([], TARGET)).toBeNull();
    expect(pickCurrentIntent([intent({ ref: "refs/heads/other" })], TARGET)).toBeNull();
  });

  it("prefers an open intent over a newer settled one", () => {
    const open = intent({ intentId: "open", requestedAt: "2026-12-02T01:00:00.000Z", state: "unknown" });
    const settled = intent({ intentId: "settled", requestedAt: "2026-12-02T03:00:00.000Z", state: "applied" });
    expect(pickCurrentIntent([open, settled], TARGET)?.intentId).toBe("open");
  });

  it("takes the newest when all of them are settled", () => {
    const older = intent({ intentId: "older", requestedAt: "2026-12-02T01:00:00.000Z", state: "aborted" });
    const newer = intent({ intentId: "newer", requestedAt: "2026-12-02T03:00:00.000Z", state: "applied" });
    expect(pickCurrentIntent([older, newer], TARGET)?.intentId).toBe("newer");
  });

  it("breaks a same-instant tie deterministically", () => {
    const a = intent({ intentId: "aaa", requestedAt: "2026-12-02T01:00:00.000Z", state: "applied" });
    const b = intent({ intentId: "bbb", requestedAt: "2026-12-02T01:00:00.000Z", state: "aborted" });
    expect(pickCurrentIntent([a, b], TARGET)?.intentId).toBe("bbb");
    expect(pickCurrentIntent([b, a], TARGET)?.intentId).toBe("bbb");
  });
});

describe("RP-U36 request gate", () => {
  it("lets a clean request through", () => {
    const gate = requestGate({ canRequest: true, expectedTargetSha: SHA_A, candidate: CANDIDATE, now: NOW });
    expect(gate.allowed).toBe(true);
    expect(gate.reasons).toEqual([]);
  });

  it("stops a reader before anything is sent", () => {
    const gate = requestGate({ canRequest: false, expectedTargetSha: SHA_A, candidate: CANDIDATE, now: NOW });
    expect(gate.allowed).toBe(false);
    expect(gate.reasons).toContain(READER_ONLY_TEXT);
  });

  it("stops a malformed target or candidate sha", () => {
    const badTarget = requestGate({
      canRequest: true,
      expectedTargetSha: "nope",
      candidate: CANDIDATE,
      now: NOW,
    });
    expect(badTarget.allowed).toBe(false);
    const badCandidate = requestGate({
      canRequest: true,
      expectedTargetSha: SHA_A,
      candidate: { ...CANDIDATE, candidateSha: "short" },
      now: NOW,
    });
    expect(badCandidate.allowed).toBe(false);
  });

  it("demands an approval id and an evidence hash", () => {
    const gate = requestGate({
      canRequest: true,
      expectedTargetSha: SHA_A,
      candidate: { ...CANDIDATE, approvalId: "  ", evidenceHash: "short" },
      now: NOW,
    });
    expect(gate.allowed).toBe(false);
    expect(gate.reasons).toHaveLength(2);
  });

  it("refuses a second request while one is still unresolved", () => {
    const gate = requestGate({
      canRequest: true,
      expectedTargetSha: SHA_A,
      candidate: CANDIDATE,
      current: intent({ state: "pending" }),
      now: NOW,
    });
    expect(gate.allowed).toBe(false);
    expect(gate.reasons.join(" ")).toContain("先把它处理掉");
  });

  it("points at the expired branch instead of the same sentence", () => {
    const gate = requestGate({
      canRequest: true,
      expectedTargetSha: SHA_A,
      candidate: CANDIDATE,
      current: intent({ deadline: new Date(NOW - 60_000).toISOString() }),
      now: NOW,
    });
    expect(gate.allowed).toBe(false);
    expect(gate.reasons).toContain(PHASE_ACTIONS.expired);
  });

  it("allows a new request after the old one was settled", () => {
    const gate = requestGate({
      canRequest: true,
      expectedTargetSha: SHA_A,
      candidate: CANDIDATE,
      current: intent({ state: "applied" }),
      now: NOW,
    });
    expect(gate.allowed).toBe(true);
  });
});

describe("RP-U36 resolve gate", () => {
  it("refuses a confirmation without the observed value", () => {
    const gate = resolveGate({ decision: "confirm", observedSha: "", reason: "核对过", newSha: SHA_B });
    expect(gate.allowed).toBe(false);
    expect(gate.reasons).toContain(EVIDENCE_REQUIRED_TEXT);
  });

  it("refuses a confirmation whose observed value is another commit", () => {
    const gate = resolveGate({ decision: "confirm", observedSha: SHA_A, reason: "核对过", newSha: SHA_B });
    expect(gate.allowed).toBe(false);
  });

  it("accepts a confirmation that matches the candidate exactly", () => {
    const gate = resolveGate({ decision: "confirm", observedSha: SHA_B, reason: "核对过", newSha: SHA_B });
    expect(gate.allowed).toBe(true);
  });

  it("refuses a settle with no reason at all", () => {
    const gate = resolveGate({ decision: "abort", observedSha: "", reason: "   ", newSha: SHA_B });
    expect(gate.allowed).toBe(false);
    expect(gate.reasons).toContain(RESOLVE_REASON_REQUIRED);
  });

  it("lets an abort through without any observed value", () => {
    const gate = resolveGate({ decision: "abort", observedSha: "", reason: "被外部推进了", newSha: SHA_B });
    expect(gate.allowed).toBe(true);
  });
});

describe("RP-U36 formatting and keys", () => {
  it("shortens shas and hashes", () => {
    expect(shortSha(SHA_A)).toBe("aaaaaaaaaaaa");
    expect(shortSha(null)).toBe("—");
    expect(shortHash(EVIDENCE)).toBe("cccccccc");
    expect(shortHash(undefined)).toBe("—");
  });

  it("prints a stamp or a dash", () => {
    expect(formatStamp("2026-12-02T04:05:00.000Z")).toMatch(/^2026-12-02 \d{2}:\d{2}$/);
    expect(formatStamp(null)).toBe("—");
    expect(formatStamp("nope")).toBe("—");
  });

  it("derives the same command key from the same request", () => {
    const input = {
      repositoryId: TARGET.repositoryId,
      ref: TARGET.ref,
      expectedTargetSha: SHA_A,
      candidateSha: SHA_B,
      approvalId: "approval-1",
    };
    expect(commandKeyFor(input)).toBe(commandKeyFor({ ...input }));
  });

  it("derives a different key when the target or the candidate moves", () => {
    const base = {
      repositoryId: TARGET.repositoryId,
      ref: TARGET.ref,
      expectedTargetSha: SHA_A,
      candidateSha: SHA_B,
      approvalId: "approval-1",
    };
    expect(commandKeyFor({ ...base, expectedTargetSha: SHA_B })).not.toBe(commandKeyFor(base));
    expect(commandKeyFor({ ...base, candidateSha: SHA_A })).not.toBe(commandKeyFor(base));
  });

  it("derives a different resolve key for confirm and abort", () => {
    const base = { intentId: "intent-1", attempt: 0, observedSha: SHA_B, reason: "核对过" };
    expect(resolveCommandKeyFor({ ...base, decision: "confirm" })).not.toBe(
      resolveCommandKeyFor({ ...base, decision: "abort" }),
    );
  });
});

describe("RP-U36 failure classification", () => {
  it("shows the refusal sentence for a known refusal code", () => {
    const failure = classifyIntegrationFailure(
      apiError({ status: 422, kind: "invalid", details: { refusal: "validation-not-passing" } }),
    );
    expect(failure.kind).toBe("refusal");
    expect(failure.refusal).toBe("validation-not-passing");
    expect(failure.message).toBe(INTEGRATION_REFUSAL_TEXT["validation-not-passing"]);
    expect(failure.reloadRequired).toBe(false);
  });

  it("asks for a reread when the branch already has an unresolved intent", () => {
    const failure = classifyIntegrationFailure(
      apiError({ status: 409, kind: "conflict", details: { refusal: "ref-slot-taken" } }),
    );
    expect(failure.kind).toBe("stale");
    expect(failure.reloadRequired).toBe(true);
    expect(failure.retryable).toBe(false);
  });

  it("asks for a reread when the intent moved on without us", () => {
    const failure = classifyIntegrationFailure(
      apiError({ status: 409, kind: "conflict", details: { refusal: "attempt-mismatch" } }),
    );
    expect(failure.reloadRequired).toBe(true);
  });

  it("keeps a network drop retryable because the key replays", () => {
    const failure = classifyIntegrationFailure(apiError({ status: 0, kind: "network", code: "NETWORK" }));
    expect(failure.kind).toBe("offline");
    expect(failure.retryable).toBe(true);
    expect(failure.message).toContain("同一份申请");
  });

  it("maps 403, 404 and 5xx to different next steps", () => {
    expect(classifyIntegrationFailure(apiError({ status: 403, kind: "forbidden" })).kind).toBe("forbidden");
    expect(classifyIntegrationFailure(apiError({ status: 404, kind: "not-found" })).reloadRequired).toBe(true);
    expect(classifyIntegrationFailure(apiError({ status: 503, kind: "unavailable" })).retryable).toBe(true);
  });

  it("calls an unrecognised throw unknown", () => {
    expect(classifyIntegrationFailure(new Error("x")).kind).toBe("unknown");
  });
});

/* ------------------------------------------------------------------ */
/* C. 读入与传输                                                       */
/* ------------------------------------------------------------------ */

describe("RP-U36 reading an intent", () => {
  it("fills the conservative value for anything missing", () => {
    const read = asIntent({ intentId: "i", newSha: SHA_B });
    expect(read.state).toBe("unknown");
    expect(read.observedSha).toBeNull();
    expect(read.attempt).toBe(0);
    expect(read.evidence).toEqual([]);
  });

  it("rejects a payload that is not an object", () => {
    expect(() => asIntent(null)).toThrow();
    expect(() => asIntent("nope")).toThrow();
  });

  it("keeps evidence rows that have both a kind and an id, drops the rest", () => {
    const read = asIntent({
      intentId: "i",
      newSha: SHA_B,
      evidence: [
        { kind: "delivery-review", id: "r1", sha256: EVIDENCE },
        { kind: "validation", id: 7 },
        null,
      ],
    });
    expect(read.evidence).toHaveLength(1);
    expect(read.evidence[0]!.id).toBe("r1");
  });
});

describe("RP-U36 transport", () => {
  it("posts the request with the command key as the idempotency key", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const transport = createIntegrationTransport({
      projectId: "project-1",
      featureId: "feature-1",
      fetch: async (url, init) => {
        calls.push({ url: String(url), init: init ?? {} });
        return new Response(JSON.stringify({ intent: intent(), replayed: false }), {
          status: 202,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const outcome = await transport.request({
      repositoryId: TARGET.repositoryId,
      ref: TARGET.ref,
      expectedTargetSha: SHA_A,
      candidateSha: SHA_B,
      approvalId: "approval-1",
      evidence: [],
      commandKey: "key-1",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/api/v1/projects/project-1/features/feature-1/integrations");
    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    expect(body.expectedTargetSha).toBe(SHA_A);
    expect(body.candidateSha).toBe(SHA_B);
    expect((calls[0]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("key-1");
    expect(outcome.intent.state).toBe("pending");
  });

  it("posts a settle to the intent's own resolve endpoint", async () => {
    const calls: string[] = [];
    const transport = createIntegrationTransport({
      projectId: "project-1",
      featureId: "feature-1",
      fetch: async (url) => {
        calls.push(String(url));
        return new Response(JSON.stringify({ intent: intent({ state: "applied" }), retestRequired: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    await transport.resolve("intent-9", {
      expectedAttempt: 2,
      decision: "confirm",
      observedSha: SHA_B,
      evidence: [],
      reason: "核对过",
      commandKey: "k",
    });
    expect(calls[0]).toBe("/api/v1/projects/project-1/integrations/intent-9/resolve");
  });

  it("throws an ApiRequestError carrying the refusal so the page can branch on it", async () => {
    const transport = createIntegrationTransport({
      projectId: "project-1",
      featureId: "feature-1",
      fetch: async () =>
        new Response(JSON.stringify({ code: "CONFLICT", message: "占着", details: { refusal: "ref-slot-taken" } }), {
          status: 409,
          headers: { "content-type": "application/json" },
        }),
    });
    await expect(
      transport.request({
        repositoryId: TARGET.repositoryId,
        ref: TARGET.ref,
        expectedTargetSha: SHA_A,
        candidateSha: SHA_B,
        approvalId: "approval-1",
        evidence: [],
        commandKey: "k",
      }),
    ).rejects.toMatchObject({ status: 409, code: "CONFLICT" });
  });
});

/* ------------------------------------------------------------------ */
/* D. 渲染                                                             */
/* ------------------------------------------------------------------ */

describe("RP-U36 rendering", () => {
  it("starts at idle and shows what to do first", () => {
    renderPanel();
    expect(screen.getByTestId("integrate-action")).toHaveAttribute("data-phase", "idle");
    expect(screen.getByTestId("integrate-title")).toHaveTextContent(PHASE_HEADLINES.idle);
    expect(screen.getByTestId("integrate-next")).toHaveTextContent(PHASE_ACTIONS.idle);
  });

  it("shows the repository, branch, target sha, candidate and evidence together", () => {
    renderPanel();
    expect(screen.getByTestId("integrate-repository")).toHaveTextContent("rotaryphone");
    expect(screen.getByTestId("integrate-ref")).toHaveTextContent("refs/heads/main");
    expect(screen.getByTestId("integrate-target-sha")).toHaveTextContent("aaaaaaaaaaaa");
    expect(screen.getByTestId("integrate-candidate")).toHaveTextContent("bbbbbbbbbbbb");
    expect(screen.getByTestId("integrate-evidence")).toHaveTextContent("validation-1");
    expect(screen.getByTestId("integrate-evidence")).toHaveTextContent("cccccccc");
  });

  it("refuses to call the candidate a delivered sha", () => {
    renderPanel();
    expect(screen.getByTestId("integrate-delivered-empty")).toHaveTextContent(NO_DELIVERY_TEXT);
    expect(screen.queryByTestId("integrate-delivered-sha")).toBeNull();
  });

  it("says an accepted request is not a proof", () => {
    renderPanel({ intents: [intent()] });
    expect(screen.getByTestId("integrate-not-proof")).toHaveTextContent(NOT_A_PROOF_TEXT);
  });

  it("shows the delivered sha only once the intent was confirmed", () => {
    renderPanel({ intents: [intent({ state: "applied", observedSha: SHA_B })] });
    expect(screen.getByTestId("integrate-delivered-sha")).toHaveTextContent(SHA_B);
    expect(screen.queryByTestId("integrate-delivered-empty")).toBeNull();
  });

  it("says there is no integration record yet", () => {
    renderPanel();
    expect(screen.getByTestId("integrate-history-empty")).toHaveTextContent(NO_INTENTS_TEXT);
  });

  it("lists each intent with its own phase", () => {
    renderPanel({
      intents: [
        intent({ intentId: "i1", state: "unknown" }),
        intent({ intentId: "i2", state: "aborted", requestedAt: "2026-12-02T02:00:00.000Z" }),
      ],
    });
    const rows = screen.getAllByTestId("integrate-intent");
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.getAttribute("data-intent") === "i1")).toHaveAttribute("data-phase", "unknown");
    expect(rows.find((r) => r.getAttribute("data-intent") === "i2")).toHaveAttribute("data-phase", "retest-required");
  });

  it("renders no action at all for a reader", () => {
    renderPanel({ canRequest: false });
    expect(screen.getByTestId("integrate-reader-note")).toHaveTextContent(READER_ONLY_TEXT);
    expect(screen.queryByTestId("integrate-actions")).toBeNull();
    expect(screen.queryByTestId("integrate-submit")).toBeNull();
  });

  it("explains why a request is blocked instead of greying the button silently", () => {
    renderPanel({ intents: [intent()] });
    const gate = screen.getByTestId("integrate-gate");
    expect(gate).toHaveTextContent("先把它处理掉");
    expect(screen.getByTestId("integrate-submit")).toBeDisabled();
  });

  it("shows the settle form only when the branch needs a decision", () => {
    renderPanel({ intents: [intent({ state: "pending" })] });
    expect(screen.queryByTestId("integrate-resolve")).toBeNull();
    cleanup();
    renderPanel({ intents: [intent({ state: "conflict", observedSha: "d".repeat(40) })] });
    expect(screen.getByTestId("integrate-resolve")).toBeInTheDocument();
  });
});

/* ------------------------------------------------------------------ */
/* E. 交互                                                             */
/* ------------------------------------------------------------------ */

describe("RP-U36 interaction", () => {
  it("submits the target, the candidate and an approval id", async () => {
    const { requests } = renderPanel();
    fireEvent.click(screen.getByTestId("integrate-submit"));
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]!.repositoryId).toBe(TARGET.repositoryId);
    expect(requests[0]!.ref).toBe(TARGET.ref);
    expect(requests[0]!.expectedTargetSha).toBe(SHA_A);
    expect(requests[0]!.candidateSha).toBe(SHA_B);
    expect(requests[0]!.approvalId).toBe("approval-1");
    expect(requests[0]!.commandKey).toBe(
      commandKeyFor({
        repositoryId: TARGET.repositoryId,
        ref: TARGET.ref,
        expectedTargetSha: SHA_A,
        candidateSha: SHA_B,
        approvalId: "approval-1",
      }),
    );
  });

  it("moves to waiting and keeps showing the candidate, not a delivered sha", async () => {
    renderPanel();
    fireEvent.click(screen.getByTestId("integrate-submit"));
    await waitFor(() => expect(screen.getByTestId("integrate-success")).toBeInTheDocument());
    expect(screen.getByTestId("integrate-action")).toHaveAttribute("data-phase", "waiting");
    expect(screen.queryByTestId("integrate-delivered-sha")).toBeNull();
    expect(screen.getByTestId("integrate-not-proof")).toHaveTextContent(NOT_A_PROOF_TEXT);
  });

  it("says when a submission was only a replay of an earlier one", async () => {
    renderPanel({ onSubmit: async () => requestResult({ replayed: true }) });
    fireEvent.click(screen.getByTestId("integrate-submit"));
    await waitFor(() => expect(screen.getByTestId("integrate-success")).toHaveTextContent("同一条意图"));
  });

  it("does not send twice when the button is clicked twice in one tick", async () => {
    let release: (() => void) | null = null;
    const sent: IntegrationRequestInput[] = [];
    renderPanel({
      onSubmit: async (input) => {
        sent.push(input);
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return requestResult();
      },
    });
    const button = screen.getByTestId("integrate-submit");
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(sent).toHaveLength(1));
    release!();
    await waitFor(() => expect(screen.getByTestId("integrate-success")).toBeInTheDocument());
    expect(sent).toHaveLength(1);
  });

  it("keeps the form usable after a network drop and says retrying reuses the key", async () => {
    renderPanel({
      onSubmit: async () => {
        throw apiError({ status: 0, kind: "network", code: "NETWORK" });
      },
    });
    fireEvent.click(screen.getByTestId("integrate-submit"));
    await waitFor(() => expect(screen.getByTestId("integrate-failure")).toHaveAttribute("data-kind", "offline"));
    expect(screen.getByTestId("integrate-failure-message")).toHaveTextContent("同一份申请");
    expect(screen.getByTestId("integrate-submit")).not.toBeDisabled();
  });

  it("asks for a reread when the branch is already taken", async () => {
    renderPanel({
      onSubmit: async () => {
        throw apiError({ status: 409, kind: "conflict", details: { refusal: "ref-slot-taken" } });
      },
    });
    fireEvent.click(screen.getByTestId("integrate-submit"));
    await waitFor(() => expect(screen.getByTestId("integrate-failure")).toHaveAttribute("data-kind", "stale"));
    expect(screen.getByTestId("integrate-failure-refusal")).toHaveAttribute("data-refusal", "ref-slot-taken");
    expect(screen.getByTestId("integrate-failure-reload")).toBeInTheDocument();
  });

  it("refuses to confirm without the observed value, without calling the server", async () => {
    const { resolves } = renderPanel({ intents: [intent({ state: "conflict", observedSha: "d".repeat(40) })] });
    fireEvent.change(screen.getByTestId("integrate-resolve-reason"), { target: { value: "核对过" } });
    fireEvent.click(screen.getByTestId("integrate-resolve-submit"));
    await waitFor(() => expect(screen.getByTestId("integrate-failure-message")).toHaveTextContent(EVIDENCE_REQUIRED_TEXT));
    expect(resolves).toHaveLength(0);
  });

  it("confirms with the observed value, the attempt and a key tied to both", async () => {
    const { resolves } = renderPanel({
      intents: [intent({ state: "unknown", attempt: 3, observedSha: "d".repeat(40) })],
    });
    fireEvent.change(screen.getByTestId("integrate-resolve-observed"), { target: { value: SHA_B } });
    fireEvent.change(screen.getByTestId("integrate-resolve-reason"), { target: { value: "按 Git 审计核对" } });
    fireEvent.click(screen.getByTestId("integrate-resolve-submit"));
    await waitFor(() => expect(resolves).toHaveLength(1));
    expect(resolves[0]!.intentId).toBe("intent-1");
    expect(resolves[0]!.input.decision).toBe("confirm");
    expect(resolves[0]!.input.observedSha).toBe(SHA_B);
    expect(resolves[0]!.input.expectedAttempt).toBe(3);
    expect(resolves[0]!.input.commandKey).toBe(
      resolveCommandKeyFor({
        intentId: "intent-1",
        attempt: 3,
        decision: "confirm",
        observedSha: SHA_B,
        reason: "按 Git 审计核对",
      }),
    );
    await waitFor(() => expect(screen.getByTestId("integrate-success")).toBeInTheDocument());
    expect(screen.getByTestId("integrate-action")).toHaveAttribute("data-phase", "applied");
    expect(screen.getByTestId("integrate-delivered-sha")).toHaveTextContent(SHA_B);
  });

  it("says an aborted attempt needs a fresh baseline and a retest", async () => {
    const { resolves } = renderPanel({
      intents: [intent({ state: "conflict" })],
      onResolve: async (intentId, input) => {
        resolves.push({ intentId, input });
        return resolveResult({ intent: intent({ state: "aborted" }), retestRequired: true });
      },
    });
    fireEvent.change(screen.getByTestId("integrate-resolve-decision"), { target: { value: "abort" } });
    fireEvent.change(screen.getByTestId("integrate-resolve-reason"), { target: { value: "目标被外部推进" } });
    fireEvent.click(screen.getByTestId("integrate-resolve-submit"));
    await waitFor(() => expect(screen.getByTestId("integrate-success")).toHaveTextContent("复测"));
    expect(resolves[0]!.input.decision).toBe("abort");
    expect(resolves[0]!.input.observedSha).toBeNull();
    expect(screen.getByTestId("integrate-action")).toHaveAttribute("data-phase", "retest-required");
  });

  it("keeps a resolver who is not an owner out of the settle form", () => {
    renderPanel({ canRequest: false, intents: [intent({ state: "conflict" })] });
    expect(screen.queryByTestId("integrate-resolve-submit")).toBeNull();
  });
});
