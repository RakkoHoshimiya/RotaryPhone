// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import userEvent from "@testing-library/user-event";

import {
  EMPTY_DRAFT,
  EDITABLE_FIELDS,
  EDITABLE_FIELD_LABELS,
  MAX_BASELINE_REASON_LENGTH,
  MAX_ESTIMATE_HOURS,
  PLAN_EDITOR_QUERY_KEY,
  PLAN_ROWS_LIMIT,
  PlanEditorRoute,
  RESOURCE_KINDS,
  RESOURCE_LABELS,
  baselineCounts,
  baselineRows,
  baselineText,
  buildPatch,
  classifyPlanFailure,
  createPlanEditorLoader,
  createPlanEditorWriter,
  describeEdits,
  draftOf,
  draftsFrom,
  editsLine,
  estimateText,
  isUnplacedRow,
  isValidCalendarDate,
  mergePlanRows,
  mintPlanKey,
  normalizeBaselineDetail,
  normalizeBaselineSummary,
  normalizeInputs,
  parsePlanEditorQuery,
  placementText,
  planEditorSearch,
  planStatus,
  publishBlockers,
  publishTarget,
  resourceText,
  rowPath,
  toLocalInput,
  trimNumber,
  validateDrafts,
  type BaselineDetail,
  type BaselineSummary,
  type DraftMap,
  type PlanEditorLoader,
  type PlanEditorSnapshot,
  type PlanEditorWriter,
  type PlanOrderRow,
  type RowDraft,
} from "@rotaryphone/web/scheduling/plan-editor";
import { ApiRequestError } from "@rotaryphone/web/http";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

function row(overrides: Partial<PlanOrderRow> = {}): PlanOrderRow {
  return {
    workOrderId: "wo-1",
    number: 1,
    key: "WO-001",
    state: "ready",
    estimateHours: 8,
    plannedStart: null,
    notBefore: null,
    resource: null,
    placement: {
      reason: "scheduled",
      startLocalDate: "2026-12-01",
      resource: null,
    },
    ...overrides,
  };
}

function baselineSummary(overrides: Partial<BaselineSummary> = {}): BaselineSummary {
  return {
    id: "base-1",
    forecastVersion: 3,
    scheduleVersion: 4,
    reason: "一期冻结",
    publishedBy: "alice",
    publishedAt: "2026-11-30T02:00:00.000Z",
    entryCount: 3,
    scheduledCount: 2,
    unscheduledCount: 1,
    missingEstimateCount: 1,
    hoursDemand: 16,
    hoursPlaced: 8,
    current: true,
    ...overrides,
  };
}

function baselineDetail(overrides: Partial<BaselineDetail> = {}): BaselineDetail {
  return {
    ...baselineSummary(),
    previousBaselineId: null,
    weightsHash: "a".repeat(64),
    weightTotal: 16,
    span: { start: "2026-12-01", end: "2026-12-02" },
    entries: [
      {
        workOrderId: "wo-1",
        number: 1,
        estimateHours: 8,
        weight: 8,
        plannedStart: null,
        startLocalDate: "2026-12-01",
        reason: "scheduled",
        blocking: [],
        resource: { kind: "human", id: "alice" },
        placedHours: 8,
      },
      {
        workOrderId: "wo-2",
        number: 2,
        estimateHours: null,
        weight: null,
        plannedStart: null,
        startLocalDate: null,
        reason: "missing_estimate",
        blocking: [],
        resource: null,
        placedHours: 0,
      },
    ],
    ...overrides,
  };
}

function snapshot(overrides: Partial<PlanEditorSnapshot> = {}): PlanEditorSnapshot {
  return {
    projectId: "proj-1",
    timeZone: "Asia/Shanghai",
    inputs: { projectId: "proj-1", version: 4, rows: [row()] },
    forecast: { id: "fc-1", inputVersion: 4, stale: false, computedAt: null },
    currentBaseline: baselineDetail(),
    history: [baselineSummary()],
    ...overrides,
  };
}

function draftsFor(rows: readonly PlanOrderRow[], patch: Partial<RowDraft> = {}): DraftMap {
  const base = draftsFrom(rows, "Asia/Shanghai");
  const entries = Object.entries(base).map(([id, draft]) => [id, { ...draft, ...patch }] as const);
  return Object.fromEntries(entries);
}

function fakeLoader(snap: PlanEditorSnapshot, detail: BaselineDetail | null = baselineDetail()): PlanEditorLoader {
  return {
    snapshot: vi.fn(async () => snap),
    baseline: vi.fn(async () => {
      if (detail === null) throw new ApiRequestError({ code: "NOT_FOUND", status: 404, kind: "not-found", message: "没有", retryable: false });
      return detail;
    }),
  };
}

function fakeWriter(overrides: Partial<PlanEditorWriter> = {}): PlanEditorWriter {
  return {
    saveInputs: vi.fn(async () => ({ ok: true })),
    recompute: vi.fn(async () => ({ ok: true })),
    publishBaseline: vi.fn(async () => ({ ok: true })),
    ...overrides,
  };
}

/**
 * Render under a fresh QueryClient and a router.
 *
 * A fresh client per render is deliberate: a shared one would keep a cached
 * snapshot between tests, and "the screen did not refetch" would then be
 * indistinguishable from "the screen was never asked".
 */
function show(node: React.ReactElement): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><MemoryRouter>{node}</MemoryRouter></QueryClientProvider>);
}

async function type(input: HTMLElement, value: string): Promise<void> {
  await userEvent.clear(input);
  if (value !== "") await userEvent.type(input, value);
}

/* ------------------------------------------------------------------ */
/* vocabulary                                                          */
/* ------------------------------------------------------------------ */

describe("the vocabulary the screen shares with the API", () => {
  it("lists the editable fields in a fixed order", () => {
    expect(EDITABLE_FIELDS).toEqual(["estimate", "plannedStart", "notBefore", "resource"]);
    expect(EDITABLE_FIELD_LABELS.estimate).toBe("估算");
  });

  it("names both resource kinds", () => {
    expect(RESOURCE_KINDS).toEqual(["human", "harness"]);
    expect(RESOURCE_LABELS.harness).toBe("执行实例");
    expect(resourceText(null)).toBe("未指定");
    expect(resourceText({ kind: "human", id: "alice" })).toBe("人 · alice");
  });

  it("mirrors the API limits", () => {
    expect(MAX_ESTIMATE_HOURS).toBe(10_000);
    expect(MAX_BASELINE_REASON_LENGTH).toBe(500);
    expect(PLAN_ROWS_LIMIT).toBe(200);
  });

  it("builds the row and baseline links", () => {
    expect(rowPath("wo-9")).toBe("/work-orders/wo-9");
    expect(planEditorSearch(null)).toBe("");
    expect(planEditorSearch("b 1")).toBe("?baseline=b%201");
  });

  it("keeps a stable query key prefix", () => {
    expect(PLAN_EDITOR_QUERY_KEY).toEqual(["schedule", "plan-editor"]);
  });
});

/* ------------------------------------------------------------------ */
/* the URL                                                             */
/* ------------------------------------------------------------------ */

describe("the baseline in the URL", () => {
  it("reads a baseline id", () => {
    const parsed = parsePlanEditorQuery("?baseline=abc");
    expect(parsed.baselineId).toBe("abc");
    expect(parsed.ignored).toEqual([]);
  });

  it("ignores an empty baseline instead of dropping to today's plan", () => {
    const parsed = parsePlanEditorQuery("?baseline=");
    expect(parsed.baselineId).toBeNull();
    expect(parsed.ignored).toContain("baseline");
  });

  it("reports unknown parameters", () => {
    const parsed = parsePlanEditorQuery("?baseline=b1&feature=f1&owner=alice");
    expect(parsed.baselineId).toBe("b1");
    expect(parsed.ignored).toEqual(["feature", "owner"]);
  });

  it("has no baseline when there is no query", () => {
    expect(parsePlanEditorQuery("").baselineId).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* drafts                                                              */
/* ------------------------------------------------------------------ */

describe("turning a saved row into a draft", () => {
  it("renders numbers without trailing zeros", () => {
    expect(trimNumber(8)).toBe("8");
    expect(trimNumber(7.5)).toBe("7.5");
    expect(trimNumber(7.456)).toBe("7.46");
  });

  it("shows an empty estimate as an empty box, not zero", () => {
    const draft = draftOf(row({ estimateHours: null }));
    expect(draft.estimate).toBe("");
  });

  it("shows an instant in the project's zone", () => {
    expect(toLocalInput("2026-12-01T01:00:00.000Z", "Asia/Shanghai")).toBe("2026-12-01T09:00");
  });

  it("falls back to the browser clock when the zone is unknown", () => {
    // Without a project zone the honest rendering is the reader's own clock,
    // not a guess at UTC: showing 01:00 to someone in Shanghai would be a
    // different instant than the one the server stored.
    const shifted = new Date(new Date("2026-12-01T01:00:00.000Z").getTime() - new Date("2026-12-01T01:00:00.000Z").getTimezoneOffset() * 60_000);
    expect(toLocalInput("2026-12-01T01:00:00.000Z")).toBe(shifted.toISOString().slice(0, 16));
  });

  it("builds one draft per row", () => {
    const drafts = draftsFrom([row(), row({ workOrderId: "wo-2", number: 2 })], "Asia/Shanghai");
    expect(Object.keys(drafts)).toHaveLength(2);
    expect(drafts["wo-2"]?.estimate).toBe("8");
  });
});

describe("describing what changed", () => {
  it("reports nothing for an untouched draft", () => {
    const rows = [row()];
    expect(describeEdits(rows, draftsFor(rows), "Asia/Shanghai")).toEqual([]);
  });

  it("reports one edit per changed field", () => {
    const rows = [row()];
    const edits = describeEdits(rows, draftsFor(rows, { estimate: "12" }), "Asia/Shanghai");
    expect(edits).toHaveLength(1);
    expect(edits[0]?.field).toBe("estimate");
    expect(edits[0]?.to).toBe("12");
  });

  it("treats the resource as one field, kind and id together", () => {
    const rows = [row()];
    const edits = describeEdits(
      rows,
      draftsFor(rows, { resourceKind: "human", resourceId: "alice" }),
      "Asia/Shanghai",
    );
    expect(edits).toHaveLength(1);
    expect(edits[0]?.field).toBe("resource");
    expect(edits[0]?.to).toBe("human:alice");
  });

  it("ignores surrounding spaces so they are not an edit", () => {
    const rows = [row()];
    expect(describeEdits(rows, draftsFor(rows, { estimate: " 8 " }), "Asia/Shanghai")).toEqual([]);
  });

  it("counts rows as well as fields in the summary line", () => {
    const rows = [row(), row({ workOrderId: "wo-2", number: 2 })];
    const drafts = draftsFrom(rows, "Asia/Shanghai");
    const changed = {
      ...drafts,
      "wo-1": { ...(drafts["wo-1"] as RowDraft), estimate: "4" },
      "wo-2": { ...(drafts["wo-2"] as RowDraft), estimate: "5", plannedStart: "2026-12-03" },
    };
    const line = editsLine(describeEdits(rows, changed, "Asia/Shanghai"));
    expect(line).toBe("有 3 项改动，涉及 2 张工单");
  });

  it("says nothing when nothing changed", () => {
    expect(editsLine([])).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* validation                                                          */
/* ------------------------------------------------------------------ */

describe("validating a draft", () => {
  it("accepts a real calendar day", () => {
    expect(isValidCalendarDate("2026-12-01")).toBe(true);
  });

  it("refuses a day that does not exist", () => {
    expect(isValidCalendarDate("2026-02-30")).toBe(false);
    expect(isValidCalendarDate("2026-13-01")).toBe(false);
    expect(isValidCalendarDate("2026-1-1")).toBe(false);
  });

  it("refuses a non-numeric estimate", () => {
    const rows = [row()];
    const problems = validateDrafts(rows, draftsFor(rows, { estimate: "abc" }));
    expect(problems).toHaveLength(1);
    expect(problems[0]?.message).toBe("估算必须是数字");
  });

  it("refuses zero and negative estimates", () => {
    const rows = [row()];
    expect(validateDrafts(rows, draftsFor(rows, { estimate: "0" }))[0]?.message).toBe("估算必须大于 0 小时");
    expect(validateDrafts(rows, draftsFor(rows, { estimate: "-2" }))[0]?.message).toBe("估算必须大于 0 小时");
  });

  it("refuses an estimate above the API ceiling", () => {
    const rows = [row()];
    const problems = validateDrafts(rows, draftsFor(rows, { estimate: "10001" }));
    expect(problems[0]?.message).toContain("10000");
  });

  it("refuses more than two decimals", () => {
    const rows = [row()];
    const problems = validateDrafts(rows, draftsFor(rows, { estimate: "1.234" }));
    expect(problems[0]?.message).toBe("估算最多保留两位小数");
  });

  it("accepts an empty estimate: that is the queue for 缺估算", () => {
    const rows = [row()];
    expect(validateDrafts(rows, draftsFor(rows, { estimate: "" }))).toEqual([]);
  });

  it("refuses a fixed date that is not a day", () => {
    const rows = [row()];
    const problems = validateDrafts(rows, draftsFor(rows, { plannedStart: "2026-02-30" }));
    expect(problems[0]?.field).toBe("plannedStart");
  });

  it("refuses an earliest start that is not an instant", () => {
    const rows = [row()];
    const problems = validateDrafts(rows, draftsFor(rows, { notBefore: "tomorrow" }));
    expect(problems[0]?.field).toBe("notBefore");
  });

  it("refuses a resource id without a kind", () => {
    const rows = [row()];
    const problems = validateDrafts(rows, draftsFor(rows, { resourceId: "alice" }));
    expect(problems[0]?.message).toContain("选类型");
  });

  it("refuses a kind without an id", () => {
    const rows = [row()];
    const problems = validateDrafts(rows, draftsFor(rows, { resourceKind: "human" }));
    expect(problems[0]?.message).toContain("资源 id");
  });

  it("reports every problem, not just the first", () => {
    const rows = [row(), row({ workOrderId: "wo-2", number: 2 })];
    const drafts = draftsFrom(rows, "Asia/Shanghai");
    const broken = {
      ...drafts,
      "wo-1": { ...(drafts["wo-1"] as RowDraft), estimate: "abc" },
      "wo-2": { ...(drafts["wo-2"] as RowDraft), plannedStart: "nope" },
    };
    expect(validateDrafts(rows, broken)).toHaveLength(2);
  });
});

/* ------------------------------------------------------------------ */
/* the patch                                                           */
/* ------------------------------------------------------------------ */

describe("building the save request", () => {
  it("returns nothing when there is nothing to save", () => {
    const rows = [row()];
    expect(buildPatch(rows, draftsFor(rows), 4, "k1")).toBeNull();
  });

  it("sends only the changed field", () => {
    const rows = [row()];
    const built = buildPatch(rows, draftsFor(rows, { estimate: "12" }), 4, "k1");
    expect(built).not.toBeNull();
    expect(built?.body.estimates).toEqual({ "wo-1": 12 });
    expect(built?.body.dateOverrides).toBeUndefined();
    expect(built?.body.resources).toBeUndefined();
    expect(built?.body.expectedVersion).toBe(4);
    expect(built?.body.commandKey).toBe("k1");
    expect(built?.fieldCount).toBe(1);
  });

  it("clears an estimate with null rather than zero", () => {
    const rows = [row()];
    const built = buildPatch(rows, draftsFor(rows, { estimate: "" }), 4, "k1");
    expect(built?.body.estimates).toEqual({ "wo-1": null });
  });

  it("sends dates as a per-row override", () => {
    const rows = [row()];
    const built = buildPatch(rows, draftsFor(rows, { plannedStart: "2026-12-03" }), 4, "k1");
    expect(built?.body.dateOverrides).toEqual({ "wo-1": { plannedStart: "2026-12-03" } });
  });

  it("turns the earliest start into an instant", () => {
    const rows = [row()];
    const built = buildPatch(rows, draftsFor(rows, { notBefore: "2026-12-01T09:00" }), 4, "k1");
    const value = built?.body.dateOverrides?.["wo-1"]?.notBefore;
    expect(value).toBe(new Date("2026-12-01T09:00").toISOString());
  });

  it("releases a slot with null", () => {
    const rows = [row({ resource: { kind: "human", id: "alice" } })];
    const built = buildPatch(rows, draftsFor(rows, { resourceKind: "", resourceId: "" }), 4, "k1");
    expect(built?.body.resources).toEqual({ "wo-1": null });
  });

  it("sends a resource as kind plus id", () => {
    const rows = [row()];
    const built = buildPatch(rows, draftsFor(rows, { resourceKind: "harness", resourceId: "h-1" }), 4, "k1");
    expect(built?.body.resources).toEqual({ "wo-1": { kind: "harness", id: "h-1" } });
  });

  it("rounds a two-decimal estimate to hundredths", () => {
    const rows = [row()];
    const built = buildPatch(rows, draftsFor(rows, { estimate: "7.5" }), 4, "k1");
    expect(built?.body.estimates).toEqual({ "wo-1": 7.5 });
  });
});

/* ------------------------------------------------------------------ */
/* reading a row                                                       */
/* ------------------------------------------------------------------ */

describe("describing a row for the reader", () => {
  it("says an unplaced order is still in the queue", () => {
    const text = placementText(row({ placement: { reason: "missing_estimate", startLocalDate: null, resource: null } }));
    expect(text).toBe("未排期：缺估算");
    expect(isUnplacedRow(row({ placement: { reason: "missing_estimate", startLocalDate: null, resource: null } }))).toBe(true);
  });

  it("does not call an unplaced order on time", () => {
    const text = placementText(row({ placement: { reason: "no_capacity", startLocalDate: null, resource: null } }));
    expect(text).not.toContain("0");
    expect(text).toBe("未排期：容量不足");
  });

  it("shows a placed order with its date", () => {
    expect(placementText(row())).toBe("已排上（2026-12-01）");
  });

  it("says there is no forecast yet", () => {
    expect(placementText(row({ placement: null }))).toBe("还没有预计");
    expect(isUnplacedRow(row({ placement: null }))).toBe(false);
  });

  it("shows a missing estimate as missing", () => {
    expect(estimateText(row({ estimateHours: null }))).toBe("缺估算");
    expect(estimateText(row({ estimateHours: 7.5 }))).toBe("7.5 小时");
  });
});

/* ------------------------------------------------------------------ */
/* status, publishing                                                  */
/* ------------------------------------------------------------------ */

describe("the status line above the table", () => {
  it("names the input version and the row count", () => {
    const lines = planStatus(snapshot());
    expect(lines[0]?.text).toBe("输入第 4 版，共 1 张工单");
  });

  it("warns when there is no forecast", () => {
    const lines = planStatus(snapshot({ forecast: { id: null, inputVersion: null, stale: false, computedAt: null } }));
    expect(lines.some((line) => line.tone === "warn" && line.text.includes("还没有预计"))).toBe(true);
  });

  it("warns when the forecast is behind the inputs", () => {
    const lines = planStatus(snapshot({ forecast: { id: "fc", inputVersion: 3, stale: true, computedAt: null } }));
    expect(lines.some((line) => line.text.includes("需要重算"))).toBe(true);
  });

  it("says the baseline is history, not the plan", () => {
    const lines = planStatus(snapshot({ currentBaseline: null }));
    expect(lines.some((line) => line.text.includes("还没有发布过基线"))).toBe(true);
  });

  it("counts the unplaced orders in the current baseline", () => {
    const lines = planStatus(snapshot());
    expect(lines.some((line) => line.text.includes("1 张未排期"))).toBe(true);
  });
});

describe("what closes the publish button", () => {
  it("opens only when everything is in place", () => {
    expect(publishBlockers(snapshot(), { canEdit: true, changedFields: 0, reason: "一期冻结" })).toEqual([]);
  });

  it("refuses without edit rights", () => {
    const blockers = publishBlockers(snapshot(), { canEdit: false, changedFields: 0, reason: "x" });
    expect(blockers[0]).toContain("不能调整排期");
  });

  it("refuses while there are unsaved edits", () => {
    const blockers = publishBlockers(snapshot(), { canEdit: true, changedFields: 2, reason: "x" });
    expect(blockers.some((item) => item.includes("未保存"))).toBe(true);
  });

  it("refuses when the forecast is stale", () => {
    const snap = snapshot({ forecast: { id: "fc", inputVersion: 3, stale: true, computedAt: null } });
    expect(publishBlockers(snap, { canEdit: true, changedFields: 0, reason: "x" }).some((b) => b.includes("重算"))).toBe(true);
  });

  it("refuses without a reason", () => {
    expect(publishBlockers(snapshot(), { canEdit: true, changedFields: 0, reason: "  " })[0]).toContain("理由");
  });

  it("refuses a reason over the API limit", () => {
    const blockers = publishBlockers(snapshot(), {
      canEdit: true,
      changedFields: 0,
      reason: "x".repeat(MAX_BASELINE_REASON_LENGTH + 1),
    });
    expect(blockers.some((item) => item.includes("500"))).toBe(true);
  });

  it("names the version it is about to freeze", () => {
    expect(publishTarget(snapshot())).toContain("第 4 版");
  });

  it("says it is the first baseline when there is no previous one", () => {
    expect(publishTarget(snapshot({ currentBaseline: null }))).toContain("第一份基线");
  });

  it("says the previous baseline stays readable", () => {
    expect(publishTarget(snapshot())).toContain("旧基线仍可回看");
  });
});

/* ------------------------------------------------------------------ */
/* failures                                                            */
/* ------------------------------------------------------------------ */

describe("classifying a failure", () => {
  it("treats a version conflict as reload, not as breakage", () => {
    const failure = classifyPlanFailure(
      new ApiRequestError({ code: "STALE_VERSION", status: 409, kind: "conflict", message: "旧版本", retryable: false }),
    );
    expect(failure.kind).toBe("stale");
    expect(failure.reloadRequired).toBe(true);
    expect(failure.message).toContain("你的改动还在");
  });

  it("treats an ambiguous network failure as unknown, and asks to reload", () => {
    const failure = classifyPlanFailure(
      new ApiRequestError({ code: "NETWORK", status: 0, kind: "network", message: "断网", retryable: true }),
    );
    expect(failure.kind).toBe("offline");
    expect(failure.reloadRequired).toBe(true);
    expect(failure.message).toContain("不确定");
  });

  it("passes a 422 sentence straight through", () => {
    const failure = classifyPlanFailure(
      new ApiRequestError({ code: "VALIDATION_FAILED", status: 422, kind: "invalid", message: "估算必须大于 0", retryable: false }),
    );
    expect(failure.message).toBe("估算必须大于 0");
    expect(failure.reloadRequired).toBe(false);
  });

  it("keeps 403 distinct", () => {
    const failure = classifyPlanFailure(
      new ApiRequestError({ code: "FORBIDDEN", status: 403, kind: "forbidden", message: "无权", retryable: false }),
    );
    expect(failure.kind).toBe("forbidden");
    expect(failure.retryable).toBe(false);
  });

  it("handles a non-API throwable", () => {
    const failure = classifyPlanFailure(new Error("boom"));
    expect(failure.kind).toBe("unknown");
    expect(failure.reloadRequired).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* normalising                                                         */
/* ------------------------------------------------------------------ */

describe("normalising what the wire sends", () => {
  it("joins inputs and schedule so an unplaced order stays visible", () => {
    const rows = mergePlanRows(
      {
        projectId: "p",
        version: 2,
        inputs: [
          { workOrderId: "wo-1", estimateHours: 8, plannedStart: null, notBefore: null, resource: null },
          { workOrderId: "wo-2", estimateHours: null, plannedStart: "2026-12-02", notBefore: null, resource: { kind: "human", id: "alice" } },
        ],
      },
      {
        entries: [
          { workOrderId: "wo-1", number: 1, key: "WO-001", state: "ready", forecast: { reason: "missing_estimate", startLocalDate: null, resource: null } },
        ],
      },
    );
    expect(rows).toHaveLength(2);
    const placed = rows.find((item) => item.workOrderId === "wo-1");
    const unplaced = rows.find((item) => item.workOrderId === "wo-2");
    expect(placed?.placement?.reason).toBe("missing_estimate");
    expect(unplaced?.placement).toBeNull();
    expect(unplaced?.resource).toEqual({ kind: "human", id: "alice" });
  });

  it("orders the rows by work order number", () => {
    const rows = mergePlanRows(
      {
        projectId: "p",
        version: 1,
        inputs: [
          { workOrderId: "wo-b", estimateHours: 1 },
          { workOrderId: "wo-a", estimateHours: 1 },
        ],
      },
      {
        entries: [
          { workOrderId: "wo-b", number: 2, key: "WO-002", state: "ready" },
          { workOrderId: "wo-a", number: 1, key: "WO-001", state: "ready" },
        ],
      },
    );
    expect(rows.map((item) => item.workOrderId)).toEqual(["wo-a", "wo-b"]);
  });

  it("keeps an unknown reason from breaking the row", () => {
    const rows = mergePlanRows(
      { projectId: "p", version: 1, inputs: [{ workOrderId: "wo-1" }] },
      { entries: [{ workOrderId: "wo-1", number: 1, key: "WO-001", state: "ready", forecast: { reason: "martian" } }] },
    );
    expect(rows[0]?.placement?.reason).toBe("missing_estimate");
  });

  it("normalises the inputs payload", () => {
    const inputs = normalizeInputs({ projectId: "p", version: "3", inputs: [] });
    expect(inputs.version).toBe(3);
    expect(inputs.rows).toEqual([]);
  });

  it("normalises a baseline summary", () => {
    const summary = normalizeBaselineSummary({ id: "b1", forecastVersion: 2, scheduleVersion: 3, entryCount: 1, current: true });
    expect(summary?.id).toBe("b1");
    expect(summary?.forecastVersion).toBe(2);
    expect(summary?.current).toBe(true);
  });

  it("drops a baseline without an id", () => {
    expect(normalizeBaselineSummary({})).toBeNull();
  });

  it("normalises a baseline with its frozen entries", () => {
    const detail = normalizeBaselineDetail({
      id: "b1",
      entries: [
        { workOrderId: "wo-1", number: 1, estimateHours: 8, reason: "scheduled", startLocalDate: "2026-12-01", placedHours: 8 },
      ],
      span: { start: "2026-12-01", end: null },
    });
    expect(detail?.entries).toHaveLength(1);
    expect(detail?.span.start).toBe("2026-12-01");
  });
});

/* ------------------------------------------------------------------ */
/* baselines as history                                                */
/* ------------------------------------------------------------------ */

describe("showing history", () => {
  it("labels a baseline with both versions", () => {
    const text = baselineText(baselineSummary(), "Asia/Shanghai");
    expect(text).toContain("输入第 4 版");
    expect(text).toContain("预计第 3 版");
  });

  it("counts what was scheduled and what was not", () => {
    expect(baselineCounts(baselineSummary())).toBe("3 张 · 已排 2 · 未排 1 · 缺估算 1");
  });

  it("keeps the unplaced entries in the frozen list", () => {
    const rows = baselineRows(baselineDetail());
    expect(rows).toHaveLength(2);
    expect(rows.some((item) => item.label === "未排期：缺估算")).toBe(true);
  });

  it("says an entry without a weight is not counted", () => {
    const rows = baselineRows(baselineDetail());
    expect(rows.some((item) => item.weight === "不计入")).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* loader and writer                                                   */
/* ------------------------------------------------------------------ */

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "x-request-id": "rid-1" },
  });
}

describe("the loader", () => {
  it("refuses to be built without a project", () => {
    expect(() => createPlanEditorLoader({ projectId: " " })).toThrow(TypeError);
  });

  it("reads inputs, schedule and baselines", async () => {
    const calls: string[] = [];
    const loader = createPlanEditorLoader({
      projectId: "p-1",
      fetch: async (url) => {
        calls.push(url);
        if (url.includes("/schedule/inputs")) {
          return jsonResponse({ projectId: "p-1", version: 2, inputs: [{ workOrderId: "wo-1", estimateHours: 8 }] });
        }
        if (url.includes("/schedule/baselines/b1")) return jsonResponse(detailBody());
        if (url.includes("/schedule/baselines")) return jsonResponse([summaryBody()]);
        return jsonResponse({
          projectId: "p-1",
          timeZone: "Asia/Shanghai",
          forecastId: "fc-1",
          forecastInputVersion: 2,
          forecastStale: false,
          entries: [{ workOrderId: "wo-1", number: 1, key: "WO-001", state: "ready", forecast: { reason: "scheduled", startLocalDate: "2026-12-01", resource: null } }],
        });
      },
    });

    const snap = await loader.snapshot();
    expect(snap.inputs.version).toBe(2);
    expect(snap.timeZone).toBe("Asia/Shanghai");
    expect(snap.forecast.id).toBe("fc-1");
    expect(snap.history).toHaveLength(1);
    expect(snap.currentBaseline?.id).toBe("b1");
    expect(calls.some((url) => url.includes("/schedule/inputs"))).toBe(true);
  });

  it("still loads when the baseline list is refused", async () => {
    const loader = createPlanEditorLoader({
      projectId: "p-1",
      fetch: async (url) => {
        if (url.includes("/schedule/inputs")) return jsonResponse({ projectId: "p-1", version: 1, inputs: [] });
        if (url.includes("/schedule/baselines")) return jsonResponse({ code: "FORBIDDEN", message: "无权" }, 403);
        return jsonResponse({ timeZone: "Asia/Shanghai", entries: [] });
      },
    });
    const snap = await loader.snapshot();
    expect(snap.history).toEqual([]);
    expect(snap.currentBaseline).toBeNull();
  });

  it("turns a refusal into an ApiRequestError with the request id", async () => {
    const loader = createPlanEditorLoader({
      projectId: "p-1",
      fetch: async () => jsonResponse({ code: "FORBIDDEN", message: "看不到" }, 403),
    });
    await expect(loader.snapshot()).rejects.toMatchObject({
      code: "FORBIDDEN",
      status: 403,
      requestId: "rid-1",
    });
  });

  it("loads one baseline by id", async () => {
    const loader = createPlanEditorLoader({
      projectId: "p-1",
      fetch: async () => jsonResponse(detailBody()),
    });
    const detail = await loader.baseline("b1");
    expect(detail.id).toBe("b1");
    expect(detail.entries).toHaveLength(1);
  });

  it("refuses an empty baseline id", async () => {
    const loader = createPlanEditorLoader({ projectId: "p-1", fetch: async () => jsonResponse({}) });
    await expect(loader.baseline(" ")).rejects.toThrow(TypeError);
  });
});

function summaryBody() {
  return {
    id: "b1",
    forecastVersion: 2,
    scheduleVersion: 3,
    reason: "一期冻结",
    publishedBy: "alice",
    publishedAt: "2026-11-30T02:00:00.000Z",
    entryCount: 1,
    scheduledCount: 1,
    unscheduledCount: 0,
    missingEstimateCount: 0,
    current: true,
  };
}

function detailBody() {
  return {
    ...summaryBody(),
    entries: [{ workOrderId: "wo-1", number: 1, estimateHours: 8, reason: "scheduled", startLocalDate: "2026-12-01", placedHours: 8 }],
  };
}

describe("the writer", () => {
  it("sends the input patch as a PATCH with its command key", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const writer = createPlanEditorWriter({
      projectId: "p-1",
      fetch: async (url, init) => {
        seen.push({ url, init });
        return jsonResponse({ ok: true });
      },
    });
    await writer.saveInputs({ expectedVersion: 4, estimates: { "wo-1": 8 }, commandKey: "k-1" });
    expect(seen[0]?.init.method).toBe("PATCH");
    expect(seen[0]?.url).toContain("/projects/p-1/schedule/inputs");
    expect((seen[0]?.init.headers as Record<string, string>)["idempotency-key"]).toBe("k-1");
  });

  it("publishes the frozen version it was given", async () => {
    const seen: RequestInit[] = [];
    const writer = createPlanEditorWriter({
      projectId: "p-1",
      fetch: async (_url, init) => {
        seen.push(init);
        return jsonResponse({ ok: true });
      },
    });
    await writer.publishBaseline({ forecastVersion: 5, expectedVersion: 6, reason: "冻结", commandKey: "k-2" });
    const body = JSON.parse(String(seen[0]?.body)) as Record<string, unknown>;
    expect(body.forecastVersion).toBe(5);
    expect(body.expectedVersion).toBe(6);
  });

  it("mints unique keys", () => {
    expect(mintPlanKey("x")).not.toBe(mintPlanKey("x"));
    expect(mintPlanKey("x").startsWith("x_")).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* the screen                                                          */
/* ------------------------------------------------------------------ */

describe("the plan editor screen", () => {
  it("shows the queue even when nothing could be placed", async () => {
    const snap = snapshot({
      inputs: {
        projectId: "proj-1",
        version: 1,
        rows: [row({ estimateHours: null, placement: { reason: "missing_estimate", startLocalDate: null, resource: null } })],
      },
      forecast: { id: null, inputVersion: null, stale: false, computedAt: null },
      currentBaseline: null,
      history: [],
    });
    show(
      <PlanEditorRoute
        projectId="proj-1"
        loader={fakeLoader(snap, null)}
        writer={fakeWriter()}
        canEdit
        query={{ baselineId: null }}
      />,
    );
    await waitFor(() => expect(screen.getByTestId("plan-rows")).toBeInTheDocument());
    expect(screen.getByTestId("plan-row-wo-1")).toBeInTheDocument();
    expect(screen.getByTestId("plan-row-placement-wo-1")).toHaveTextContent("未排期：缺估算");
  });

  it("counts the edits as they are typed", async () => {
    show(
      <PlanEditorRoute projectId="proj-1" loader={fakeLoader(snapshot())} writer={fakeWriter()} canEdit query={{ baselineId: null }} />,
    );
    await waitFor(() => expect(screen.getByTestId("plan-edit-line")).toBeInTheDocument());
    expect(screen.getByTestId("plan-edit-line")).toHaveTextContent("没有改动");
    await type(screen.getByLabelText("估算 WO-001"), "12");
    expect(screen.getByTestId("plan-edit-line")).toHaveTextContent("有 1 项改动");
  });

  it("saves the changed fields only", async () => {
    const writer = fakeWriter();
    show(
      <PlanEditorRoute projectId="proj-1" loader={fakeLoader(snapshot())} writer={writer} canEdit query={{ baselineId: null }} />,
    );
    await waitFor(() => expect(screen.getByLabelText("估算 WO-001")).toBeInTheDocument());
    await type(screen.getByLabelText("估算 WO-001"), "12");
    await userEvent.click(screen.getByRole("button", { name: "保存输入" }));
    await waitFor(() => expect(writer.saveInputs).toHaveBeenCalledTimes(1));
    const body = (writer.saveInputs as unknown as { mock: { calls: Array<[{ estimates?: Record<string, number> }]> } }).mock.calls[0]?.[0];
    expect(body?.estimates).toEqual({ "wo-1": 12 });
  });

  it("refuses to save while a field is invalid", async () => {
    show(
      <PlanEditorRoute projectId="proj-1" loader={fakeLoader(snapshot())} writer={fakeWriter()} canEdit query={{ baselineId: null }} />,
    );
    await waitFor(() => expect(screen.getByLabelText("估算 WO-001")).toBeInTheDocument());
    await type(screen.getByLabelText("估算 WO-001"), "abc");
    expect(screen.getByTestId("plan-problems")).toHaveTextContent("估算必须是数字");
    expect(screen.getByRole("button", { name: "保存输入" })).toBeDisabled();
  });

  it("keeps the draft when the server says the version is stale", async () => {
    const writer = fakeWriter({
      saveInputs: vi.fn(async () => {
        throw new ApiRequestError({ code: "STALE_VERSION", status: 409, kind: "conflict", message: "旧版本", retryable: false });
      }),
    });
    show(
      <PlanEditorRoute projectId="proj-1" loader={fakeLoader(snapshot())} writer={writer} canEdit query={{ baselineId: null }} />,
    );
    await waitFor(() => expect(screen.getByLabelText("估算 WO-001")).toBeInTheDocument());
    await type(screen.getByLabelText("估算 WO-001"), "12");
    await userEvent.click(screen.getByRole("button", { name: "保存输入" }));
    await waitFor(() => expect(screen.getByTestId("plan-failure")).toBeInTheDocument());
    expect(screen.getByTestId("plan-failure")).toHaveTextContent("你的改动还在");
    expect(screen.getByLabelText("估算 WO-001")).toHaveValue("12");
    expect(screen.getByRole("button", { name: "重新读取最新版本" })).toBeInTheDocument();
  });

  it("closes the publish button until the reason is typed", async () => {
    show(
      <PlanEditorRoute projectId="proj-1" loader={fakeLoader(snapshot())} writer={fakeWriter()} canEdit query={{ baselineId: null }} />,
    );
    await waitFor(() => expect(screen.getByTestId("plan-publish-blockers")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "发布基线" })).toBeDisabled();
    await type(screen.getByLabelText("发布理由"), "一期冻结");
    expect(screen.getByRole("button", { name: "发布基线" })).toBeEnabled();
  });

  it("refuses to publish against a stale forecast", async () => {
    const snap = snapshot({ forecast: { id: "fc-1", inputVersion: 3, stale: true, computedAt: null } });
    show(<PlanEditorRoute projectId="proj-1" loader={fakeLoader(snap)} writer={fakeWriter()} canEdit query={{ baselineId: null }} />);
    await waitFor(() => expect(screen.getByTestId("plan-publish")).toBeInTheDocument());
    await type(screen.getByLabelText("发布理由"), "一期冻结");
    expect(screen.getByRole("button", { name: "发布基线" })).toBeDisabled();
    expect(screen.getByTestId("plan-publish-blockers")).toHaveTextContent("重算");
  });

  it("publishes with the version it named", async () => {
    const writer = fakeWriter();
    show(
      <PlanEditorRoute projectId="proj-1" loader={fakeLoader(snapshot())} writer={writer} canEdit query={{ baselineId: null }} />,
    );
    await waitFor(() => expect(screen.getByLabelText("发布理由")).toBeInTheDocument());
    await type(screen.getByLabelText("发布理由"), "一期冻结");
    await userEvent.click(screen.getByRole("button", { name: "发布基线" }));
    await waitFor(() => expect(writer.publishBaseline).toHaveBeenCalledTimes(1));
    const body = (writer.publishBaseline as unknown as { mock: { calls: Array<[{ forecastVersion: number; expectedVersion: number; reason: string }]> } }).mock.calls[0]?.[0];
    expect(body?.forecastVersion).toBe(4);
    expect(body?.expectedVersion).toBe(4);
    expect(body?.reason).toBe("一期冻结");
  });

  it("shows a published baseline that is no longer current", async () => {
    const old = baselineDetail({ id: "old-1", current: false, reason: "上一版冻结" });
    show(
      <PlanEditorRoute
        projectId="proj-1"
        loader={{ snapshot: vi.fn(async () => snapshot()), baseline: vi.fn(async () => old) }}
        writer={fakeWriter()}
        canEdit
        query={{ baselineId: "old-1" }}
      />,
    );
    await waitFor(() => expect(screen.getByTestId("plan-baseline-rows")).toBeInTheDocument());
    expect(screen.getByTestId("plan-baseline-reason")).toHaveTextContent("上一版冻结");
  });

  it("lists the baseline history with what each one covered", async () => {
    show(
      <PlanEditorRoute projectId="proj-1" loader={fakeLoader(snapshot())} writer={fakeWriter()} canEdit query={{ baselineId: null }} />,
    );
    await waitFor(() => expect(screen.getByTestId("plan-history-base-1")).toBeInTheDocument());
    expect(screen.getByTestId("plan-history-base-1")).toHaveTextContent("输入第 4 版");
  });

  it("shows an empty history sentence when nothing was ever frozen", async () => {
    const snap = snapshot({ currentBaseline: null, history: [] });
    show(<PlanEditorRoute projectId="proj-1" loader={fakeLoader(snap, null)} writer={fakeWriter()} canEdit query={{ baselineId: null }} />);
    await waitFor(() => expect(screen.getByTestId("plan-history-empty")).toBeInTheDocument());
  });

  it("hides the inputs from a reader who may not edit", async () => {
    show(
      <PlanEditorRoute projectId="proj-1" loader={fakeLoader(snapshot())} writer={fakeWriter()} canEdit={false} query={{ baselineId: null }} />,
    );
    await waitFor(() => expect(screen.getByTestId("plan-rows")).toBeInTheDocument());
    expect(screen.queryByLabelText("估算 WO-001")).not.toBeInTheDocument();
    expect(screen.getByTestId("plan-row-wo-1")).toHaveTextContent("8 小时");
    expect(screen.getByRole("button", { name: "保存输入" })).toBeDisabled();
  });

  it("lets the reader discard typing", async () => {
    show(
      <PlanEditorRoute projectId="proj-1" loader={fakeLoader(snapshot())} writer={fakeWriter()} canEdit query={{ baselineId: null }} />,
    );
    await waitFor(() => expect(screen.getByLabelText("估算 WO-001")).toBeInTheDocument());
    await type(screen.getByLabelText("估算 WO-001"), "12");
    await userEvent.click(screen.getByRole("button", { name: "丢弃改动" }));
    await waitFor(() => expect(screen.getByLabelText("估算 WO-001")).toHaveValue("8"));
  });

  it("offers a reload when loading failed retryably", async () => {
    show(
      <PlanEditorRoute
        projectId="proj-1"
        loader={{ snapshot: vi.fn(async () => { throw new ApiRequestError({ code: "NETWORK", status: 0, kind: "network", message: "断网", retryable: true }); }), baseline: vi.fn() }}
        writer={fakeWriter()}
        canEdit
        query={{ baselineId: null }}
      />,
    );
    await waitFor(() => expect(screen.getByTestId("plan-editor-error")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
  });
});
