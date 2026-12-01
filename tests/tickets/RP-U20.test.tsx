// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import {
  ACCEPTANCE_QUERY_KEY,
  ARTIFACT_STATE_LABELS,
  CRITERION_OUTCOMES,
  CRITERION_OUTCOME_LABELS,
  CRITERION_REASONS,
  CRITERION_REASON_TEXT,
  HISTORICAL_REPORT_NOTICE,
  NO_ARTIFACTS_TEXT,
  NO_CRITERIA_TEXT,
  NO_HISTORY_TEXT,
  NO_REPORT_TEXT,
  NOT_STORED_NOTE,
  READER_NOTE,
  SIGN_DECISION_LABELS,
  STALE_CANDIDATE_NOTICE,
  AcceptancePage,
  artifactIsDownloadable,
  artifactStateNote,
  classifyAcceptanceFailure,
  criterionRow,
  formatStamp,
  normaliseReport,
  normaliseRevisions,
  outstandingCriteria,
  reportIsCurrent,
  reportIsStale,
  shortSha,
  sortRevisions,
  summaryHeadline,
  type AcceptanceReport,
  type CriterionResult,
  type ReportRevision,
} from "@rotaryphone/web/quality/acceptance-page";
import { ApiRequestError } from "@rotaryphone/web/http";

/**
 * 验收报告页的用例。
 *
 * 这一页只有一件事不能出错：**读者不能把「未验证」读成「已验证」**。
 * 所以用例分成三组：
 *
 *  A. 词表：三种结论、七种依据、三种制品状态，一个都不能少。
 *  B. 投影：给定服务端报告，页面算出什么——尤其是过时判定与制品可下载性。
 *  C. 渲染：真 DOM 下逐条、历史、空态、只读提示、签署插槽。
 */

afterEach(() => {
  cleanup();
});

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const EVIDENCE_HASH = "c".repeat(64);

/* ------------------------------------------------------------------ */
/* 夹具                                                                */
/* ------------------------------------------------------------------ */

function criterion(overrides: Partial<CriterionResult> = {}): CriterionResult {
  return {
    stableId: "AC-001",
    description: "候选提交可以离线校验",
    required: true,
    ordinal: 1,
    outcome: "verified",
    reason: "assertion-passed",
    evidence: [{ assertionId: "AC-001", outcome: "passed", detail: null }],
    ...overrides,
  };
}

function report(overrides: Partial<AcceptanceReport> = {}): AcceptanceReport {
  const criteria = overrides.criteria ?? [criterion()];
  const verified = criteria.filter((item) => item.outcome === "verified").length;
  const failed = criteria.filter((item) => item.outcome === "failed").length;
  const unverified = criteria.filter((item) => item.outcome === "unverified").length;
  const required = criteria.filter((item) => item.required);
  return {
    schema: 1,
    featureId: "feature-1",
    featureKey: "F-004",
    featureTitle: "候选提交",
    candidateSha: SHA_A,
    deliverySha: SHA_A,
    requirement: { documentId: "doc-req", rev: 3, sha256: "1".repeat(64) },
    plan: { documentId: "doc-plan", rev: 2, sha256: "2".repeat(64) },
    revision: 4,
    revisionSha256: "3".repeat(64),
    criteria,
    verification: {
      validationId: "val-1",
      status: "passed",
      testRunId: "tr-9",
      recordedAt: "2026-12-02T02:00:00.000Z",
      profileRev: 5,
      logArtifactId: "art-log",
      logSha256: "4".repeat(64),
    },
    failedAssertions: [],
    uncovered: [],
    openIssues: [],
    manualEvidence: [],
    artifacts: [
      {
        artifactId: "art-report",
        kind: "report",
        filename: "report.md",
        byteSize: 1024,
        sha256: "5".repeat(64),
        state: "ready",
        failureReason: null,
      },
    ],
    summary: {
      total: criteria.length,
      verified,
      failed,
      unverified,
      required: required.length,
      requiredVerified: required.filter((item) => item.outcome === "verified").length,
      requiredUnverified: required.filter((item) => item.outcome !== "verified").length,
      allRequiredVerified: required.every((item) => item.outcome === "verified"),
    },
    evidenceHash: EVIDENCE_HASH,
    generatedAt: "2026-12-02T02:05:00.000Z",
    ...overrides,
  };
}

/** 服务端返回的原始 JSON。渲染路径也要经过一次归一化。 */
function rawReport(overrides: Partial<AcceptanceReport> = {}): Record<string, unknown> {
  const value = report(overrides);
  return { ...value, document: { rev: value.revision, sha256: value.revisionSha256 } };
}

function revision(overrides: Partial<ReportRevision> = {}): ReportRevision {
  return {
    revision: 3,
    sha256: "6".repeat(64),
    candidateSha: SHA_A,
    evidenceHash: EVIDENCE_HASH,
    generatedAt: "2026-12-01T10:00:00.000Z",
    generatedBy: "alice",
    summary: report().summary,
    current: false,
    ...overrides,
  };
}

function queryClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
}

function renderPage(options: {
  report?: AcceptanceReport | null;
  history?: readonly ReportRevision[];
  canSign?: boolean;
  signingSlot?: React.ReactNode;
  failWith?: unknown;
  historyFails?: boolean;
} = {}): ReturnType<typeof render> {
  const value = options.report === undefined ? report() : options.report;
  return render(
    <QueryClientProvider client={queryClient()}>
      <AcceptancePage
        projectId="project-1"
        featureId="feature-1"
        reportLoader={async () => {
          if (options.failWith !== undefined) throw options.failWith;
          return value;
        }}
        historyLoader={async () => {
          if (options.historyFails === true) throw new Error("boom");
          return options.history ?? [revision({ current: true })];
        }}
        {...(options.canSign === undefined ? {} : { canSign: options.canSign })}
        {...(options.signingSlot === undefined ? {} : { signingSlot: options.signingSlot })}
      />
    </QueryClientProvider>,
  );
}

/* ------------------------------------------------------------------ */
/* A. 词表                                                             */
/* ------------------------------------------------------------------ */

describe("RP-U20 vocabulary", () => {
  it("offers exactly the three outcomes a reader can act on", () => {
    expect([...CRITERION_OUTCOMES]).toEqual(["verified", "failed", "unverified"]);
    for (const outcome of CRITERION_OUTCOMES) {
      expect(CRITERION_OUTCOME_LABELS[outcome]).toBeTruthy();
    }
  });

  it("gives every reason a sentence of its own", () => {
    for (const reason of CRITERION_REASONS) {
      expect(CRITERION_REASON_TEXT[reason]).toBeTruthy();
    }
    // 「没有验证记录」与「跑了但没覆盖到」必须说得不一样：前者是漏配了验证，
    // 后者是代码没有被执行到。
    expect(CRITERION_REASON_TEXT["no-verification"]).not.toBe(CRITERION_REASON_TEXT["assertion-uncovered"]);
  });

  it("names the three artifact states", () => {
    expect(ARTIFACT_STATE_LABELS["ready"]).toBe("可下载");
    expect(ARTIFACT_STATE_LABELS["failed"]).toBe("落盘失败");
    expect(ARTIFACT_STATE_LABELS["pending"]).toBe("尚未落盘");
  });

  it("keeps the signing vocabulary here so the page and RP-U32 do not disagree", () => {
    expect(SIGN_DECISION_LABELS["pass"]).toBe("通过");
    expect(SIGN_DECISION_LABELS["conditional"]).toBe("有条件通过");
    expect(SIGN_DECISION_LABELS["reject"]).toBe("不通过");
  });

  it("has a query key scoped to one feature", () => {
    expect(ACCEPTANCE_QUERY_KEY).toContain("acceptance");
  });
});

/* ------------------------------------------------------------------ */
/* B. 投影                                                             */
/* ------------------------------------------------------------------ */

describe("RP-U20 staleness", () => {
  it("is current when the report speaks about the delivered commit", () => {
    expect(reportIsCurrent(report())).toBe(true);
    expect(reportIsStale(report())).toBe(false);
  });

  it("is stale once integration moves the delivery on", () => {
    const moved = report({ candidateSha: SHA_A, deliverySha: SHA_B });
    expect(reportIsCurrent(moved)).toBe(false);
    expect(reportIsStale(moved)).toBe(true);
  });

  it("treats a feature that never integrated as neither stale nor current-but-wrong", () => {
    const pending = report({ candidateSha: SHA_A, deliverySha: null });
    expect(reportIsStale(pending)).toBe(false);
    expect(reportIsCurrent(pending)).toBe(true);
  });
});

describe("RP-U20 criterion rows", () => {
  it("keeps verified, failed and unverified apart", () => {
    expect(criterionRow(criterion()).tone).toBe("pass");
    expect(
      criterionRow(criterion({ outcome: "failed", reason: "assertion-failed" })).tone,
    ).toBe("fail");
    expect(
      criterionRow(criterion({ outcome: "unverified", reason: "no-verification", evidence: [] })).tone,
    ).toBe("unknown");
  });

  it("explains why with the reason's own sentence", () => {
    const row = criterionRow(criterion({ outcome: "unverified", reason: "assertion-missing" }));
    expect(row.basis).toBe(CRITERION_REASON_TEXT["assertion-missing"]);
    expect(row.outcomeLabel).toBe("未验证");
  });

  it("says plainly when a reason is not in the vocabulary", () => {
    const row = criterionRow(
      criterion({ outcome: "unverified", reason: "something-new" as never }),
    );
    expect(row.basis).toContain("未知依据");
    expect(row.outcome).toBe("unverified");
  });

  it("counts the evidence it shows", () => {
    const row = criterionRow(
      criterion({
        evidence: [
          { assertionId: "AC-001", outcome: "passed", detail: null },
          { assertionId: "AC-002", outcome: "failed", detail: "boom" },
        ],
      }),
    );
    expect(row.evidenceCount).toBe(2);
  });
});

describe("RP-U20 summary line", () => {
  it("says all-clear only when every required criterion is verified", () => {
    expect(summaryHeadline(report().summary)).toContain("必选 1/1 已通过");
  });

  it("counts what is missing rather than saying 'not ready'", () => {
    const mixed = report({
      criteria: [
        criterion(),
        criterion({ stableId: "AC-002", outcome: "unverified", reason: "no-verification", evidence: [] }),
        criterion({ stableId: "AC-003", outcome: "failed", reason: "assertion-failed" }),
      ],
    });
    const headline = summaryHeadline(mixed.summary);
    expect(headline).toContain("1 条未验证");
    expect(headline).toContain("1 条未通过");
  });

  it("says so when there are no criteria at all", () => {
    const empty = report({ criteria: [] });
    expect(summaryHeadline(empty.summary)).toBe("报告里没有验收标准");
  });
});

describe("RP-U20 artifacts", () => {
  const base = report().artifacts[0]!;

  it("lets only a ready artifact be a link", () => {
    expect(artifactIsDownloadable({ ...base, state: "ready" })).toBe(true);
    expect(artifactIsDownloadable({ ...base, state: "pending" })).toBe(false);
    expect(artifactIsDownloadable({ ...base, state: "failed" })).toBe(false);
  });

  it("says why a failed artifact cannot be downloaded", () => {
    const note = artifactStateNote({ ...base, state: "failed", failureReason: "磁盘已满" });
    expect(note).toContain(NOT_STORED_NOTE);
    expect(note).toContain("磁盘已满");
  });

  it("does not pretend a pending artifact has failed", () => {
    expect(artifactStateNote({ ...base, state: "pending" })).toBe(NOT_STORED_NOTE);
  });
});

describe("RP-U20 outstanding work", () => {
  it("lists required criteria without evidence and anything that failed", () => {
    const rows = outstandingCriteria([
      criterion(),
      criterion({ stableId: "AC-002", outcome: "unverified", reason: "no-verification", required: true, evidence: [] }),
      criterion({ stableId: "AC-003", outcome: "failed", reason: "assertion-failed", required: false }),
      criterion({ stableId: "AC-004", outcome: "unverified", reason: "not-required", required: false, evidence: [] }),
    ]);
    expect(rows.map((row) => row.stableId)).toEqual(["AC-002", "AC-003"]);
  });

  it("is empty when everything required is verified", () => {
    expect(outstandingCriteria([criterion()])).toEqual([]);
  });
});

describe("RP-U20 history ordering", () => {
  it("puts the current revision first, then newest first", () => {
    const sorted = sortRevisions([
      revision({ revision: 1, current: false }),
      revision({ revision: 5, current: true }),
      revision({ revision: 3, current: false }),
    ]);
    expect(sorted.map((item) => item.revision)).toEqual([5, 3, 1]);
  });

  it("marks exactly one as current", () => {
    const sorted = sortRevisions([revision({ revision: 2, current: true }), revision({ revision: 1 })]);
    expect(sorted.filter((item) => item.current)).toHaveLength(1);
  });
});

describe("RP-U20 normalisation", () => {
  it("reads a report the API would send", () => {
    const parsed = normaliseReport(rawReport());
    expect(parsed.candidateSha).toBe(SHA_A);
    expect(parsed.criteria).toHaveLength(1);
    expect(parsed.revision).toBe(4);
    expect(parsed.requirement.documentId).toBe("doc-req");
  });

  it("refuses a schema it does not know instead of half-reading it", () => {
    expect(() => normaliseReport({ ...rawReport(), schema: 2 })).toThrow(/不认识的验收报告版本/);
  });

  it("refuses a report with no candidate at all", () => {
    expect(() => normaliseReport({ ...rawReport(), candidateSha: "" })).toThrow(/缺少候选 SHA/);
  });

  it("drops criteria rows that have no identity rather than inventing one", () => {
    const parsed = normaliseReport({
      ...rawReport(),
      criteria: [{ description: "没有编号", outcome: "verified", reason: "assertion-passed" }],
    });
    expect(parsed.criteria).toEqual([]);
  });

  it("falls back to unverified for an outcome it does not recognise", () => {
    const parsed = normaliseReport({
      ...rawReport(),
      criteria: [{ ...criterion(), outcome: "mostly-fine" }],
    });
    expect(parsed.criteria[0]!.outcome).toBe("unverified");
  });

  it("treats an unknown artifact state as not downloadable", () => {
    const parsed = normaliseReport({
      ...rawReport(),
      artifacts: [{ ...report().artifacts[0], state: "queued" }],
    });
    expect(parsed.artifacts[0]!.state).toBe("pending");
    expect(artifactIsDownloadable(parsed.artifacts[0]!)).toBe(false);
  });

  it("reads history from either a bare array or a wrapped page", () => {
    const rows = [revision({ revision: 2, current: true })];
    expect(normaliseRevisions(rows)).toHaveLength(1);
    expect(normaliseRevisions({ revisions: rows })).toHaveLength(1);
  });

  it("drops a history row with no digest", () => {
    expect(normaliseRevisions([{ revision: 2, current: true }])).toEqual([]);
  });
});

describe("RP-U20 formatting", () => {
  it("shrinks a sha without hiding that it is one", () => {
    expect(shortSha(SHA_A)).toBe("aaaaaaaaaaaa");
    expect(shortSha(null)).toBe("—");
    expect(shortSha("deadbeef")).toBe("deadbeef");
  });

  it("prints a time or a dash, never 'Invalid Date'", () => {
    expect(formatStamp("2026-12-02T02:05:00.000Z")).toMatch(/^2026-12-02 \d{2}:\d{2}$/);
    expect(formatStamp("not a date")).toBe("—");
    expect(formatStamp(null)).toBe("—");
  });
});

describe("RP-U20 failure classification", () => {
  function apiError(init: Partial<{ status: number; kind: never; message: string }>): ApiRequestError {
    return new ApiRequestError({
      code: "INTERNAL",
      status: init.status ?? 500,
      kind: (init.kind ?? "server") as never,
      message: init.message ?? "boom",
      retryable: (init.status ?? 500) >= 500,
    });
  }

  it("tells a lost session from a page you cannot see", () => {
    expect(classifyAcceptanceFailure(apiError({ status: 401, kind: "unauthenticated" as never })).kind).toBe(
      "signed-out",
    );
    expect(classifyAcceptanceFailure(apiError({ status: 403, kind: "forbidden" as never })).kind).toBe(
      "not-visible",
    );
    expect(classifyAcceptanceFailure(apiError({ status: 404, kind: "not-found" as never })).kind).toBe(
      "not-visible",
    );
  });

  it("calls a 5xx retryable and a 403 not", () => {
    expect(classifyAcceptanceFailure(apiError({ status: 503 })).retryable).toBe(true);
    expect(classifyAcceptanceFailure(apiError({ status: 403, kind: "forbidden" as never })).retryable).toBe(
      false,
    );
  });

  it("calls an unrecognised throw unknown", () => {
    expect(classifyAcceptanceFailure(new Error("x")).kind).toBe("unknown");
  });
});

/* ------------------------------------------------------------------ */
/* C. 渲染                                                             */
/* ------------------------------------------------------------------ */

describe("RP-U20 rendering", () => {
  it("shows every criterion with its outcome and basis", async () => {
    renderPage({
      report: report({
        criteria: [
          criterion(),
          criterion({
            stableId: "AC-002",
            description: "日志可下载",
            outcome: "unverified",
            reason: "no-verification",
            evidence: [],
          }),
        ],
      }),
    });
    await waitFor(() => expect(screen.getByTestId("acc-page")).toHaveAttribute("data-state", "ready"));
    const rows = screen.getAllByTestId("acc-criterion");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveAttribute("data-outcome", "verified");
    expect(rows[1]).toHaveAttribute("data-outcome", "unverified");
    expect(rows[1]).toHaveAttribute("data-tone", "unknown");
  });

  it("says '没有证据' on a row without evidence instead of leaving it blank", async () => {
    renderPage({
      report: report({
        criteria: [criterion({ outcome: "unverified", reason: "no-assertion", evidence: [] })],
      }),
    });
    await waitFor(() => expect(screen.getByTestId("acc-criterion-evidence")).toHaveTextContent("没有证据"));
  });

  it("carries the candidate and delivery SHAs in the header", async () => {
    renderPage();
    await waitFor(() => expect(screen.getByTestId("acc-candidate")).toHaveTextContent("aaaaaaaaaaaa"));
    expect(screen.getByTestId("acc-delivery")).toHaveTextContent("aaaaaaaaaaaa");
    expect(screen.getByTestId("acc-revision")).toHaveTextContent("4");
  });

  it("warns that a report about another commit no longer answers 'can we ship'", async () => {
    renderPage({ report: report({ candidateSha: SHA_A, deliverySha: SHA_B }) });
    await waitFor(() => expect(screen.getByTestId("acc-stale")).toHaveTextContent(STALE_CANDIDATE_NOTICE));
    expect(screen.getByTestId("acc-page")).toHaveAttribute("data-current", "false");
  });

  it("stays quiet when the report is about the delivered commit", async () => {
    renderPage();
    await waitFor(() => expect(screen.getByTestId("acc-page")).toHaveAttribute("data-state", "ready"));
    expect(screen.queryByTestId("acc-stale")).toBeNull();
  });

  it("says there is no report yet instead of showing an error", async () => {
    renderPage({ report: null });
    await waitFor(() => expect(screen.getByTestId("acc-empty")).toHaveTextContent(NO_REPORT_TEXT));
    expect(screen.getByTestId("acc-page")).toHaveAttribute("data-state", "empty");
  });

  it("tells a reader they can read but not sign", async () => {
    renderPage({ canSign: false });
    await waitFor(() => expect(screen.getByTestId("acc-reader-note")).toHaveTextContent(READER_NOTE));
  });

  it("renders the signing slot when one is supplied and not otherwise", async () => {
    renderPage({ canSign: true, signingSlot: <div data-testid="stub-sign">签署</div> });
    await waitFor(() => expect(screen.getByTestId("stub-sign")).toBeInTheDocument());

    cleanup();
    renderPage({ canSign: true });
    await waitFor(() => expect(screen.getByTestId("acc-signing-none")).toBeInTheDocument());
    expect(screen.queryByTestId("acc-reader-note")).toBeNull();
  });

  it("links a ready artifact and refuses to link the others", async () => {
    renderPage({
      report: report({
        artifacts: [
          report().artifacts[0]!,
          {
            artifactId: "art-bad",
            kind: "log",
            filename: "run.log",
            byteSize: 10,
            sha256: "9".repeat(64),
            state: "failed",
            failureReason: "存储不可用",
          },
        ],
      }),
    });
    await waitFor(() => expect(screen.getAllByTestId("acc-artifact")).toHaveLength(2));
    expect(screen.getByTestId("acc-artifact-link")).toHaveAttribute(
      "href",
      "/api/v1/projects/project-1/artifacts/art-report",
    );
    expect(screen.queryAllByTestId("acc-artifact-link")).toHaveLength(1);
    expect(screen.getByTestId("acc-artifact-blocked")).toHaveTextContent("run.log");
  });

  it("says the report carries no artifact when it carries none", async () => {
    renderPage({ report: report({ artifacts: [] }) });
    await waitFor(() => expect(screen.getByTestId("acc-artifacts-empty")).toHaveTextContent(NO_ARTIFACTS_TEXT));
  });

  it("says when there are no criteria at all", async () => {
    renderPage({ report: report({ criteria: [] }) });
    await waitFor(() => expect(screen.getByTestId("acc-criteria-empty")).toHaveTextContent(NO_CRITERIA_TEXT));
  });

  it("separates 'no validation record' from 'ran but did not cover it'", async () => {
    renderPage({
      report: report({
        verification: null,
        criteria: [criterion({ outcome: "unverified", reason: "no-verification", evidence: [] })],
      }),
    });
    await waitFor(() =>
      expect(screen.getByTestId("acc-verification-none")).toHaveTextContent("独立验证记录"),
    );
  });

  it("lists the outstanding required criteria a person must settle", async () => {
    renderPage({
      report: report({
        criteria: [
          criterion(),
          criterion({ stableId: "AC-002", outcome: "unverified", reason: "no-verification", evidence: [] }),
        ],
      }),
    });
    await waitFor(() => expect(screen.getByTestId("acc-outstanding-item")).toHaveTextContent("AC-002"));
    expect(screen.getAllByTestId("acc-outstanding-item")).toHaveLength(1);
  });

  it("says nothing is outstanding when everything required is verified", async () => {
    renderPage();
    await waitFor(() =>
      expect(screen.getByTestId("acc-outstanding-empty")).toHaveTextContent("没有未通过或未验证的必选标准"),
    );
  });

  it("lists history and marks the non-current rows as historical", async () => {
    renderPage({
      history: [
        revision({ revision: 4, sha256: "7".repeat(64), current: true, candidateSha: SHA_A }),
        revision({ revision: 3, sha256: "6".repeat(64), current: false, candidateSha: SHA_B }),
      ],
    });
    await waitFor(() => expect(screen.getAllByTestId("acc-history-item")).toHaveLength(2));
    const items = screen.getAllByTestId("acc-history-item");
    expect(items[0]).toHaveAttribute("data-current", "true");
    expect(items[1]).toHaveAttribute("data-current", "false");
    expect(screen.getByTestId("acc-history-notice")).toHaveTextContent(HISTORICAL_REPORT_NOTICE);
  });

  it("says it is the first revision when history is empty", async () => {
    renderPage({ history: [] });
    await waitFor(() => expect(screen.getByTestId("acc-history-empty")).toHaveTextContent(NO_HISTORY_TEXT));
  });

  it("keeps the report readable when history fails on its own", async () => {
    renderPage({ historyFails: true });
    await waitFor(() => expect(screen.getByTestId("acc-history-error")).toBeInTheDocument());
    expect(screen.getByTestId("acc-criterion")).toBeInTheDocument();
  });

  it("shows a retry for a retryable failure and none for a forbidden one", async () => {
    const server = new ApiRequestError({
      code: "INTERNAL",
      status: 503,
      kind: "unavailable",
      message: "服务暂时不可用",
      retryable: true,
    });
    renderPage({ failWith: server });
    await waitFor(() => expect(screen.getByTestId("acc-page")).toHaveAttribute("data-state", "error"));
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();

    cleanup();
    const forbidden = new ApiRequestError({
      code: "FORBIDDEN",
      status: 403,
      kind: "forbidden",
      message: "无权限",
      retryable: false,
    });
    renderPage({ failWith: forbidden });
    await waitFor(() => expect(screen.getByTestId("acc-page")).toHaveAttribute("data-kind", "not-visible"));
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  });
});
