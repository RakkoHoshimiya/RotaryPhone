/**
 * The plan editor: where estimates, resources and fixed dates are edited, and
 * where a plan becomes a baseline someone can be held to.
 *
 * Five rules shape this screen.
 *
 * 1. **Editing inputs is not publishing a plan.** Inputs are a draft until
 *    someone saves them; the baseline is a separate, explicit act with a reason
 *    attached. A single "save" button that also froze the plan would let a
 *    half-finished edit become the promise the project is measured against.
 *
 * 2. **An unscheduled order stays in the queue, visibly.** The list is built
 *    from the schedule *inputs*, not from what the forecast managed to place.
 *    An order nobody estimated still appears, with 缺估算 next to it. Dropping
 *    it would make the queue look shorter than it is — which is exactly how a
 *    plan silently loses work.
 *
 * 3. **A version conflict keeps the draft.** `STALE_VERSION` means somebody
 *    else saved first. The reader's typing is the expensive part, so it stays on
 *    screen while the reload button re-reads the server's version. Nothing is
 *    auto-retried: the reader has to see the new number before overwriting it.
 *
 * 4. **Publishing is bound to a specific forecast.** The API freezes the
 *    current forecast snapshot; if the inputs changed after that snapshot was
 *    computed, the baseline would record dates nobody can reproduce. So the
 *    publish button stays closed until the forecast matches the saved inputs,
 *    and it says which version it is about to freeze.
 *
 * 5. **A published baseline stays readable forever.** `?baseline=<id>` renders
 *    the frozen entries for that id, including the ones that were unplaced when
 *    it was frozen. History that can only be compared to itself is not history.
 *
 * Everything the reader can type is a string: inputs are text, dates are text,
 * and the conversion to numbers happens once, in `buildPatch`, where the
 * validation has already said the shapes are right.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { useQuery } from "@tanstack/react-query";

import { ApiRequestError, DEFAULT_BASE_PREFIX, isApiRequestError, toDisplayMessage } from "../lib/http.ts";
import type { ShellRoute } from "../shell.tsx";
import { REASON_LABELS, formatInZone, type ScheduleReason } from "./schedule-page.tsx";

/* ================================================================== */
/* Vocabulary that mirrors the API                                      */
/* ================================================================== */

/** Hours per work order the API accepts. `numeric(7,2)` with a range check. */
export const MAX_ESTIMATE_HOURS = 10_000;

/** The API's `MAX_BASELINE_REASON_LENGTH`; a longer reason is a 422. */
export const MAX_BASELINE_REASON_LENGTH = 500;

/** Who can hold a slot. Mirrors `RESOURCE_KINDS` in the schedule inputs. */
export const RESOURCE_KINDS = ["human", "harness"] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

export const RESOURCE_LABELS: Readonly<Record<ResourceKind, string>> = {
  human: "人",
  harness: "执行实例",
};

/** Fields the editor writes. Anything else in the row is read-only here. */
export const EDITABLE_FIELDS = ["estimate", "plannedStart", "notBefore", "resource"] as const;
export type EditableField = (typeof EDITABLE_FIELDS)[number];

export const EDITABLE_FIELD_LABELS: Readonly<Record<EditableField, string>> = {
  estimate: "估算",
  plannedStart: "固定日期",
  notBefore: "最早开始",
  resource: "资源",
};

export const PLAN_EDITOR_QUERY_KEY = ["schedule", "plan-editor"] as const;

/** The API's default page size, so the first request matches the server. */
export const PLAN_ROWS_LIMIT = 200;

/* ================================================================== */
/* Shapes                                                               */
/* ================================================================== */

export interface PlanResource {
  kind: ResourceKind;
  id: string;
}

/** One work order as the editor sees it: inputs plus what the plan made of them. */
export interface PlanOrderRow {
  workOrderId: string;
  number: number;
  key: string;
  state: string;
  estimateHours: number | null;
  plannedStart: string | null;
  notBefore: string | null;
  resource: PlanResource | null;
  /** What the current forecast said; `null` when there is no forecast at all. */
  placement: {
    reason: ScheduleReason;
    startLocalDate: string | null;
    resource: PlanResource | null;
  } | null;
}

export interface PlanInputs {
  projectId: string;
  version: number;
  rows: readonly PlanOrderRow[];
}

export interface PlanForecastHeader {
  id: string | null;
  inputVersion: number | null;
  stale: boolean;
  computedAt: string | null;
}

export interface BaselineSummary {
  id: string;
  forecastVersion: number;
  scheduleVersion: number;
  reason: string;
  publishedBy: string;
  publishedAt: string;
  entryCount: number;
  scheduledCount: number;
  unscheduledCount: number;
  missingEstimateCount: number;
  hoursDemand: number;
  hoursPlaced: number;
  current: boolean;
}

export interface BaselineEntryView {
  workOrderId: string;
  number: number;
  estimateHours: number | null;
  weight: number | null;
  plannedStart: string | null;
  startLocalDate: string | null;
  reason: ScheduleReason;
  blocking: readonly string[];
  resource: PlanResource | null;
  placedHours: number;
}

export interface BaselineDetail extends BaselineSummary {
  previousBaselineId: string | null;
  weightsHash: string;
  weightTotal: number;
  span: { start: string | null; end: string | null };
  entries: readonly BaselineEntryView[];
}

export interface PlanEditorSnapshot {
  projectId: string;
  timeZone: string;
  inputs: PlanInputs;
  forecast: PlanForecastHeader;
  currentBaseline: BaselineDetail | null;
  history: readonly BaselineSummary[];
}

/**
 * What the reader has typed.
 *
 * Strings, all of them: a blank estimate means "no estimate" and a blank date
 * means "no fixed date", and neither of those is zero or the epoch.
 */
export interface RowDraft {
  estimate: string;
  plannedStart: string;
  notBefore: string;
  resourceKind: "" | ResourceKind;
  resourceId: string;
}

export const EMPTY_DRAFT: RowDraft = {
  estimate: "",
  plannedStart: "",
  notBefore: "",
  resourceKind: "",
  resourceId: "",
};

export type DraftMap = Readonly<Record<string, RowDraft>>;

export interface PlanEdit {
  workOrderId: string;
  field: EditableField;
  from: string;
  to: string;
}

export interface PlanProblem {
  workOrderId: string;
  field: EditableField | "row";
  message: string;
}

/** The body the API's `PATCH /schedule/inputs` expects. */
export interface PatchScheduleInputsBody {
  expectedVersion: number;
  estimates?: Record<string, number | null>;
  dateOverrides?: Record<string, { plannedStart?: string | null; notBefore?: string | null }>;
  resources?: Record<string, PlanResource | null>;
  commandKey: string;
}

export function rowPath(workOrderId: string): string {
  return `/work-orders/${workOrderId}`;
}

export function planEditorSearch(baselineId: string | null): string {
  if (baselineId === null) return "";
  return `?baseline=${encodeURIComponent(baselineId)}`;
}

/**
 * `?baseline=<id>` puts one published baseline on screen.
 *
 * An empty value is ignored rather than treated as "no baseline": a link that
 * lost its id still points at the plan, and silently showing today's plan for
 * last month's link is the failure this parameter exists to prevent.
 */
export function parsePlanEditorQuery(search: string): {
  baselineId: string | null;
  ignored: readonly string[];
} {
  const text = search.startsWith("?") ? search.slice(1) : search;
  const params = new URLSearchParams(text);
  const ignored: string[] = [];
  let baselineId: string | null = null;
  const raw = params.get("baseline");
  if (raw !== null) {
    const trimmed = raw.trim();
    if (trimmed === "") ignored.push("baseline");
    else baselineId = trimmed;
  }
  for (const key of params.keys()) {
    if (key !== "baseline") ignored.push(key);
  }
  return { baselineId, ignored };
}

/* ================================================================== */
/* Turning a row into a draft and back                                  */
/* ================================================================== */

/** The draft a saved row starts from. Numbers become plain text, not `8.00`. */
export function draftOf(row: PlanOrderRow): RowDraft {
  return {
    estimate: row.estimateHours === null ? "" : trimNumber(row.estimateHours),
    plannedStart: row.plannedStart ?? "",
    notBefore: row.notBefore === null ? "" : toLocalInput(row.notBefore),
    resourceKind: row.resource === null ? "" : row.resource.kind,
    resourceId: row.resource === null ? "" : row.resource.id,
  };
}

/** `8` not `8.00`; the API reads the number either way. */
export function trimNumber(value: number): string {
  if (!Number.isFinite(value)) return "";
  const text = String(Math.round(value * 100) / 100);
  return text;
}

/**
 * An instant as a `datetime-local` value, in the project's zone.
 *
 * Without the project's zone this would show the browser's clock time, which is
 * a different instant for a reader sitting in Berlin looking at a Shanghai
 * project. The zone is threaded in by the caller for exactly that reason.
 */
export function toLocalInput(instant: string, timeZone?: string): string {
  const date = new Date(instant);
  if (Number.isNaN(date.getTime())) return instant;
  if (timeZone === undefined || timeZone === "") {
    const shifted = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
    return shifted.toISOString().slice(0, 16);
  }
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(date);
    const get = (type: string): string => parts.find((part) => part.type === type)?.value ?? "";
    const hour = get("hour") === "24" ? "00" : get("hour");
    return `${get("year")}-${get("month")}-${get("day")}T${hour}:${get("minute")}`;
  } catch {
    return date.toISOString().slice(0, 16);
  }
}

export function draftsFrom(rows: readonly PlanOrderRow[], timeZone?: string): DraftMap {
  const drafts: Record<string, RowDraft> = {};
  for (const row of rows) {
    const draft = draftOf(row);
    drafts[row.workOrderId] = {
      ...draft,
      notBefore: row.notBefore === null ? "" : toLocalInput(row.notBefore, timeZone),
    };
  }
  return drafts;
}

/** Which editable fields differ from what is saved. Order is stable. */
export function describeEdits(rows: readonly PlanOrderRow[], drafts: DraftMap, timeZone?: string): PlanEdit[] {
  const edits: PlanEdit[] = [];
  for (const row of rows) {
    const draft = drafts[row.workOrderId];
    if (draft === undefined) continue;
    const saved = {
      ...draftOf(row),
      notBefore: row.notBefore === null ? "" : toLocalInput(row.notBefore, timeZone),
    };
    const compare: ReadonlyArray<[EditableField, string, string]> = [
      ["estimate", saved.estimate, draft.estimate.trim()],
      ["plannedStart", saved.plannedStart, draft.plannedStart.trim()],
      ["notBefore", saved.notBefore, draft.notBefore.trim()],
      [
        "resource",
        saved.resourceKind === "" ? "" : `${saved.resourceKind}:${saved.resourceId}`,
        draft.resourceKind === "" ? "" : `${draft.resourceKind}:${draft.resourceId.trim()}`,
      ],
    ];
    for (const [field, from, to] of compare) {
      if (from !== to) edits.push({ workOrderId: row.workOrderId, field, from, to });
    }
  }
  return edits;
}

/* ================================================================== */
/* Validation                                                           */
/* ================================================================== */

const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A `YYYY-MM-DD` day that really exists, so 2026-02-30 is refused here too. */
export function isValidCalendarDate(value: string): boolean {
  if (!CALENDAR_DATE.test(value)) return false;
  const [year, month, day] = value.split("-").map((part) => Number(part));
  if (year === undefined || month === undefined || day === undefined) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/**
 * Every problem in the draft, in row order, not just the first one.
 *
 * Reporting one at a time turns a four-row fix into four round trips; the
 * reader wants the list.
 */
export function validateDrafts(rows: readonly PlanOrderRow[], drafts: DraftMap): PlanProblem[] {
  const problems: PlanProblem[] = [];
  for (const row of rows) {
    const draft = drafts[row.workOrderId];
    if (draft === undefined) continue;
    const id = row.workOrderId;

    const estimate = draft.estimate.trim();
    if (estimate !== "") {
      const value = Number(estimate);
      if (!Number.isFinite(value)) {
        problems.push({ workOrderId: id, field: "estimate", message: "估算必须是数字" });
      } else if (value <= 0) {
        problems.push({ workOrderId: id, field: "estimate", message: "估算必须大于 0 小时" });
      } else if (value > MAX_ESTIMATE_HOURS) {
        problems.push({
          workOrderId: id,
          field: "estimate",
          message: `估算不能超过 ${MAX_ESTIMATE_HOURS} 小时`,
        });
      } else if (Math.abs(value * 100 - Math.round(value * 100)) > 1e-9) {
        problems.push({ workOrderId: id, field: "estimate", message: "估算最多保留两位小数" });
      }
    }

    const plannedStart = draft.plannedStart.trim();
    if (plannedStart !== "" && !isValidCalendarDate(plannedStart)) {
      problems.push({
        workOrderId: id,
        field: "plannedStart",
        message: "固定日期必须是存在的一天（YYYY-MM-DD）",
      });
    }

    const notBefore = draft.notBefore.trim();
    if (notBefore !== "" && Number.isNaN(new Date(notBefore).getTime())) {
      problems.push({ workOrderId: id, field: "notBefore", message: "最早开始必须是一个时刻" });
    }

    const kind = draft.resourceKind;
    const resourceId = draft.resourceId.trim();
    if (kind === "" && resourceId !== "") {
      problems.push({
        workOrderId: id,
        field: "resource",
        message: "填了资源就要选类型，否则不知道该找谁排",
      });
    } else if (kind !== "" && resourceId === "") {
      problems.push({ workOrderId: id, field: "resource", message: "选了资源类型就要写资源 id" });
    }
  }
  return problems;
}

export interface BuiltPatch {
  body: PatchScheduleInputsBody;
  /** How many fields actually change; zero means there is nothing to send. */
  fieldCount: number;
}

/**
 * The PATCH body for the edits, or `null` when there is nothing to save.
 *
 * Only changed fields are sent. Sending the whole row would rewrite untouched
 * dates with values the reader never looked at, and the change log would then be
 * full of edits nobody made.
 */
export function buildPatch(
  rows: readonly PlanOrderRow[],
  drafts: DraftMap,
  expectedVersion: number,
  commandKey: string,
  timeZone?: string,
): BuiltPatch | null {
  const edits = describeEdits(rows, drafts, timeZone);
  if (edits.length === 0) return null;

  const estimates: Record<string, number | null> = {};
  const dateOverrides: Record<string, { plannedStart?: string | null; notBefore?: string | null }> = {};
  const resources: Record<string, PlanResource | null> = {};
  let fieldCount = 0;

  for (const row of rows) {
    const draft = drafts[row.workOrderId];
    if (draft === undefined) continue;
    const touched = edits.filter((edit) => edit.workOrderId === row.workOrderId);
    if (touched.length === 0) continue;

    for (const edit of touched) {
      fieldCount += 1;
      if (edit.field === "estimate") {
        const text = draft.estimate.trim();
        estimates[row.workOrderId] = text === "" ? null : Math.round(Number(text) * 100) / 100;
      } else if (edit.field === "plannedStart") {
        const text = draft.plannedStart.trim();
        dateOverrides[row.workOrderId] = {
          ...(dateOverrides[row.workOrderId] ?? {}),
          plannedStart: text === "" ? null : text,
        };
      } else if (edit.field === "notBefore") {
        const text = draft.notBefore.trim();
        dateOverrides[row.workOrderId] = {
          ...(dateOverrides[row.workOrderId] ?? {}),
          notBefore: text === "" ? null : new Date(text).toISOString(),
        };
      } else {
        resources[row.workOrderId] =
          draft.resourceKind === "" ? null : { kind: draft.resourceKind, id: draft.resourceId.trim() };
      }
    }
  }

  return {
    body: {
      expectedVersion,
      ...(Object.keys(estimates).length === 0 ? {} : { estimates }),
      ...(Object.keys(dateOverrides).length === 0 ? {} : { dateOverrides }),
      ...(Object.keys(resources).length === 0 ? {} : { resources }),
      commandKey,
    },
    fieldCount,
  };
}

/* ================================================================== */
/* Reading a row back for the screen                                    */
/* ================================================================== */

/** Whether the forecast could place this order, and why not. */
export function placementText(row: PlanOrderRow): string {
  if (row.placement === null) return "还没有预计";
  const reason = row.placement.reason;
  if (reason === "scheduled" || reason === "completed" || reason === "in_progress") {
    return row.placement.startLocalDate === null
      ? REASON_LABELS[reason]
      : `${REASON_LABELS[reason]}（${row.placement.startLocalDate}）`;
  }
  // An unplaced order is not "on time"; it is still in the queue with a reason.
  return `未排期：${REASON_LABELS[reason]}`;
}

export function isUnplacedRow(row: PlanOrderRow): boolean {
  if (row.placement === null) return false;
  const reason = row.placement.reason;
  return reason !== "scheduled" && reason !== "completed" && reason !== "in_progress";
}

export function estimateText(row: PlanOrderRow): string {
  if (row.estimateHours === null) return "缺估算";
  return `${trimNumber(row.estimateHours)} 小时`;
}

export function resourceText(resource: PlanResource | null): string {
  if (resource === null) return "未指定";
  return `${RESOURCE_LABELS[resource.kind]} · ${resource.id}`;
}

export interface PlanSummaryLine {
  text: string;
  tone: "ok" | "warn" | "muted";
}

/**
 * The line above the table: which plan we are looking at and what is missing.
 *
 * A stale forecast is said out loud. Publishing against it would freeze dates
 * that no longer follow from the saved inputs, and the reader has to know that
 * before they press the button.
 */
export function planStatus(snapshot: PlanEditorSnapshot): PlanSummaryLine[] {
  const lines: PlanSummaryLine[] = [];
  const { inputs, forecast, currentBaseline } = snapshot;

  lines.push({
    text: `输入第 ${inputs.version} 版，共 ${inputs.rows.length} 张工单`,
    tone: "muted",
  });

  if (forecast.id === null) {
    lines.push({ text: "还没有预计：先保存输入并重算，才能发布基线", tone: "warn" });
  } else if (forecast.stale) {
    lines.push({
      text: `预计基于输入第 ${forecast.inputVersion ?? "?"} 版，输入已经变化，需要重算`,
      tone: "warn",
    });
  } else {
    lines.push({
      text: `预计基于输入第 ${forecast.inputVersion ?? "?"} 版，与当前输入一致`,
      tone: "ok",
    });
  }

  if (currentBaseline === null) {
    lines.push({ text: "还没有发布过基线：排期没有可对照的承诺", tone: "muted" });
  } else {
    lines.push({
      text: `当前基线由输入第 ${currentBaseline.scheduleVersion} 版冻结，${currentBaseline.entryCount} 张工单，其中 ${currentBaseline.unscheduledCount} 张未排期`,
      tone: currentBaseline.unscheduledCount > 0 ? "warn" : "ok",
    });
  }

  return lines;
}

/** Reasons publishing is closed. Empty means the button opens. */
export function publishBlockers(
  snapshot: PlanEditorSnapshot,
  options: { canEdit: boolean; changedFields: number; reason: string },
): string[] {
  const blockers: string[] = [];
  if (!options.canEdit) blockers.push("你的项目角色不能调整排期");
  if (options.changedFields > 0) blockers.push("还有未保存的改动：先保存输入");
  if (snapshot.forecast.id === null) blockers.push("还没有预计可以冻结");
  else if (snapshot.forecast.stale) blockers.push("预计落后于当前输入：先重算预计");
  if (options.reason.trim() === "") blockers.push("发布基线需要写明理由");
  if (options.reason.trim().length > MAX_BASELINE_REASON_LENGTH) {
    blockers.push(`理由不能超过 ${MAX_BASELINE_REASON_LENGTH} 字`);
  }
  return blockers;
}

/** What the publish form is about to freeze, stated before it is pressed. */
export function publishTarget(snapshot: PlanEditorSnapshot): string {
  const version = snapshot.forecast.inputVersion;
  if (version === null) return "还没有预计可以用来发布基线。";
  const previous = snapshot.currentBaseline;
  const base = `将冻结输入第 ${version} 版的预计`;
  if (previous === null) return `${base}，成为这个项目的第一份基线。`;
  return `${base}，替代当前由输入第 ${previous.scheduleVersion} 版冻结的基线；旧基线仍可回看。`;
}

/** The `N 项改动` line, or nothing when the draft matches what is saved. */
export function editsLine(edits: readonly PlanEdit[]): string | null {
  if (edits.length === 0) return null;
  const rows = new Set(edits.map((edit) => edit.workOrderId)).size;
  return `有 ${edits.length} 项改动，涉及 ${rows} 张工单`;
}

/* ================================================================== */
/* Baselines as history                                                 */
/* ================================================================== */

export function baselineText(baseline: BaselineSummary, timeZone: string): string {
  const when = formatInZone(baseline.publishedAt, timeZone) ?? baseline.publishedAt;
  return `输入第 ${baseline.scheduleVersion} 版 · 预计第 ${baseline.forecastVersion} 版 · ${when}`;
}

export function baselineCounts(baseline: BaselineSummary): string {
  const parts = [`${baseline.entryCount} 张`];
  if (baseline.scheduledCount > 0) parts.push(`已排 ${baseline.scheduledCount}`);
  if (baseline.unscheduledCount > 0) parts.push(`未排 ${baseline.unscheduledCount}`);
  if (baseline.missingEstimateCount > 0) parts.push(`缺估算 ${baseline.missingEstimateCount}`);
  return parts.join(" · ");
}

/** The frozen entries, including the ones that were left unplaced. */
export function baselineRows(baseline: BaselineDetail) {
  return [...baseline.entries]
    .sort((left, right) => left.number - right.number)
    .map((entry) => ({
      entry,
      placed: entry.startLocalDate !== null,
      label:
        entry.startLocalDate !== null
          ? `${REASON_LABELS[entry.reason]}（${entry.startLocalDate}）`
          : `未排期：${REASON_LABELS[entry.reason]}`,
      estimate: entry.estimateHours === null ? "缺估算" : `${trimNumber(entry.estimateHours)} 小时`,
      weight: entry.weight === null ? "不计入" : trimNumber(entry.weight),
    }));
}

/* ================================================================== */
/* Failures                                                             */
/* ================================================================== */

export interface PlanFailure {
  message: string;
  kind: "signed-out" | "forbidden" | "stale" | "invalid" | "offline" | "server" | "unknown";
  /** True when re-reading the server's version is the way forward. */
  reloadRequired: boolean;
  retryable: boolean;
}

/**
 * A version conflict is its own outcome, not a generic failure.
 *
 * The screen has to keep the draft and offer a reload; treating it as "something
 * broke" would tempt a reader into retyping what they had already typed.
 */
export function classifyPlanFailure(error: unknown): PlanFailure {
  if (!isApiRequestError(error)) {
    return { message: toDisplayMessage(error), kind: "unknown", reloadRequired: false, retryable: false };
  }
  const apiError = error as ApiRequestError;
  if (apiError.code === "STALE_VERSION") {
    return {
      message: "排期输入已被别人改过；你的改动还在，先重新读取最新版本再决定要不要覆盖。",
      kind: "stale",
      reloadRequired: true,
      retryable: false,
    };
  }
  if (apiError.kind === "unauthenticated") {
    return { message: "登录状态已失效，请重新登录。", kind: "signed-out", reloadRequired: false, retryable: false };
  }
  if (apiError.kind === "forbidden") {
    return {
      message: "你的项目角色不能调整这个项目的排期。",
      kind: "forbidden",
      reloadRequired: false,
      retryable: false,
    };
  }
  if (apiError.kind === "network" || apiError.kind === "timeout") {
    return {
      message:
        apiError.kind === "timeout"
          ? "请求超时；这次保存不确定有没有落到服务端，重新读取后再决定。"
          : "网络不可达；这次保存不确定有没有落到服务端，重新读取后再决定。",
      kind: "offline",
      reloadRequired: true,
      retryable: true,
    };
  }
  if (apiError.kind === "invalid") {
    return { message: apiError.message, kind: "invalid", reloadRequired: false, retryable: false };
  }
  if (apiError.kind === "server" || apiError.status >= 500) {
    return {
      message: "服务暂时不可用，这次没有保存。稍后重试。",
      kind: "server",
      reloadRequired: false,
      retryable: true,
    };
  }
  return { message: toDisplayMessage(apiError), kind: "unknown", reloadRequired: false, retryable: apiError.retryable };
}

/* ================================================================== */
/* Normalising what the wire sends                                      */
/* ================================================================== */

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asResource(value: unknown): PlanResource | null {
  const record = asRecord(value);
  if (record === null) return null;
  const kind = record.kind;
  const id = record.id;
  if (kind !== "human" && kind !== "harness") return null;
  if (typeof id !== "string" || id.trim() === "") return null;
  return { kind, id: id.trim() };
}

const REASON_SET: ReadonlySet<string> = new Set(Object.keys(REASON_LABELS));

function asReason(value: unknown): ScheduleReason | null {
  return typeof value === "string" && REASON_SET.has(value) ? (value as ScheduleReason) : null;
}

function asDate11(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text === "" ? null : text;
}

function asNumberOrNull(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Rows for the editor from the two payloads the API sends.
 *
 * The queue comes from the inputs (`GET /schedule/inputs`); placement comes from
 * the schedule view (`GET /schedule`). Joining them here — rather than trusting
 * only the schedule view — is what keeps an unplaced order on screen: it exists
 * in the inputs, even when the forecast had nothing to say about it.
 */
export function mergePlanRows(inputsRaw: unknown, scheduleRaw: unknown): PlanOrderRow[] {
  const inputsRecord = asRecord(inputsRaw);
  const rawInputs = inputsRecord !== null && Array.isArray(inputsRecord.inputs) ? inputsRecord.inputs : [];
  const scheduleRecord = asRecord(scheduleRaw);
  const entries = scheduleRecord !== null && Array.isArray(scheduleRecord.entries) ? scheduleRecord.entries : [];

  const placementById = new Map<string, PlanOrderRow["placement"]>();
  const orderMeta = new Map<string, { number: number; key: string; state: string }>();
  for (const entry of entries) {
    const record = asRecord(entry);
    if (record === null) continue;
    const id = typeof record.workOrderId === "string" ? record.workOrderId : null;
    if (id === null) continue;
    orderMeta.set(id, {
      number: typeof record.number === "number" ? record.number : 0,
      key: typeof record.key === "string" ? record.key : "",
      state: typeof record.state === "string" ? record.state : "unknown",
    });
    const forecast = asRecord(record.forecast);
    if (forecast === null) {
      placementById.set(id, null);
      continue;
    }
    const reason = asReason(forecast.reason) ?? "missing_estimate";
    placementById.set(id, {
      reason,
      startLocalDate: asDate11(forecast.startLocalDate),
      resource: asResource(forecast.resource),
    });
  }

  const rows: PlanOrderRow[] = [];
  for (const input of rawInputs) {
    const record = asRecord(input);
    if (record === null) continue;
    const id = typeof record.workOrderId === "string" ? record.workOrderId : null;
    if (id === null) continue;
    const meta = orderMeta.get(id);
    rows.push({
      workOrderId: id,
      number: meta?.number ?? 0,
      key: meta?.key ?? "",
      state: meta?.state ?? "unknown",
      estimateHours: asNumberOrNull(record.estimateHours),
      plannedStart: asDate11(record.plannedStart),
      notBefore: asDate11(record.notBefore),
      resource: asResource(record.resource),
      placement: placementById.get(id) ?? null,
    });
  }
  rows.sort((left, right) => {
    if (left.number !== right.number) return left.number - right.number;
    return left.workOrderId < right.workOrderId ? -1 : left.workOrderId > right.workOrderId ? 1 : 0;
  });
  return rows;
}

export function normalizeInputs(raw: unknown): PlanInputs {
  const record = asRecord(raw);
  const projectId = record !== null && typeof record.projectId === "string" ? record.projectId : "";
  const version = record !== null ? asNumberOrNull(record.version) : null;
  return {
    projectId,
    version: version === null ? 0 : Math.trunc(version),
    rows: mergePlanRows(raw, undefined),
  };
}

export function normalizeBaselineSummary(raw: unknown): BaselineSummary | null {
  const record = asRecord(raw);
  if (record === null) return null;
  const id = typeof record.id === "string" ? record.id : null;
  if (id === null) return null;
  return {
    id,
    forecastVersion: asNumberOrNull(record.forecastVersion) ?? 0,
    scheduleVersion: asNumberOrNull(record.scheduleVersion) ?? 0,
    reason: typeof record.reason === "string" ? record.reason : "",
    publishedBy: typeof record.publishedBy === "string" ? record.publishedBy : "",
    publishedAt: typeof record.publishedAt === "string" ? record.publishedAt : "",
    entryCount: asNumberOrNull(record.entryCount) ?? 0,
    scheduledCount: asNumberOrNull(record.scheduledCount) ?? 0,
    unscheduledCount: asNumberOrNull(record.unscheduledCount) ?? 0,
    missingEstimateCount: asNumberOrNull(record.missingEstimateCount) ?? 0,
    hoursDemand: asNumberOrNull(record.hoursDemand) ?? 0,
    hoursPlaced: asNumberOrNull(record.hoursPlaced) ?? 0,
    current: record.current === true,
  };
}

export function normalizeBaselineDetail(raw: unknown): BaselineDetail | null {
  const summary = normalizeBaselineSummary(raw);
  if (summary === null) return null;
  const record = asRecord(raw) ?? {};
  const entriesRaw = Array.isArray(record.entries) ? record.entries : [];
  const entries: BaselineEntryView[] = [];
  for (const entry of entriesRaw) {
    const item = asRecord(entry);
    if (item === null) continue;
    const workOrderId = typeof item.workOrderId === "string" ? item.workOrderId : null;
    if (workOrderId === null) continue;
    entries.push({
      workOrderId,
      number: asNumberOrNull(item.number) ?? 0,
      estimateHours: asNumberOrNull(item.estimateHours),
      weight: asNumberOrNull(item.weight),
      plannedStart: asDate11(item.plannedStart),
      startLocalDate: asDate11(item.startLocalDate),
      reason: asReason(item.reason) ?? "missing_estimate",
      blocking: Array.isArray(item.blocking)
        ? item.blocking.filter((value): value is string => typeof value === "string")
        : [],
      resource: asResource(item.resource),
      placedHours: asNumberOrNull(item.placedHours) ?? 0,
    });
  }
  const span = asRecord(record.span);
  return {
    ...summary,
    previousBaselineId:
      typeof record.previousBaselineId === "string" && record.previousBaselineId !== ""
        ? record.previousBaselineId
        : null,
    weightsHash: typeof record.weightsHash === "string" ? record.weightsHash : "",
    weightTotal: asNumberOrNull(record.weightTotal) ?? 0,
    span: {
      start: span === null ? null : asDate11(span.start),
      end: span === null ? null : asDate11(span.end),
    },
    entries,
  };
}

/* ================================================================== */
/* The loader and the writer                                            */
/* ================================================================== */

export interface PlanEditorLoader {
  snapshot(): Promise<PlanEditorSnapshot>;
  baseline(baselineId: string): Promise<BaselineDetail>;
}

export interface PlanEditorLoaderOptions {
  projectId: string;
  basePrefix?: string;
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  getAccessToken?: () => string | null | undefined;
}

async function readJson(
  url: string,
  options: {
    method?: string;
    body?: unknown;
    fetchImpl: (input: string, init: RequestInit) => Promise<Response>;
    getAccessToken?: (() => string | null | undefined) | undefined;
    idempotencyKey?: string;
  },
): Promise<unknown> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.idempotencyKey !== undefined) headers["idempotency-key"] = options.idempotencyKey;
  const token = options.getAccessToken?.();
  if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;

  const response = await options.fetchImpl(url, {
    method: options.method ?? "GET",
    headers,
    credentials: "same-origin",
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const headerRequestId = response.headers.get("x-request-id");
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = text.trim() === "" ? undefined : JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (!response.ok) {
    const record = asRecord(parsed);
    const kind =
      response.status === 401
        ? "unauthenticated"
        : response.status === 403
          ? "forbidden"
          : response.status === 404
            ? "not-found"
            : response.status === 409
              ? "conflict"
              : response.status === 422
                ? "invalid"
                : response.status >= 500
                  ? "server"
                  : "unknown";
    throw new ApiRequestError({
      code: typeof record?.code === "string" ? (record.code as never) : "INTERNAL",
      status: response.status,
      kind,
      message:
        typeof record?.message === "string" && record.message !== ""
          ? record.message
          : `请求失败（HTTP ${response.status}）`,
      ...(headerRequestId === null ? {} : { requestId: headerRequestId }),
      ...(record?.details === undefined ? {} : { details: record.details }),
      retryable: response.status >= 500,
    });
  }
  return parsed;
}

export function createPlanEditorLoader(options: PlanEditorLoaderOptions): PlanEditorLoader {
  const projectId = typeof options.projectId === "string" ? options.projectId.trim() : "";
  if (projectId === "") throw new TypeError("plan editor loader needs a projectId");
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const base = `${basePrefix}/projects/${encodeURIComponent(projectId)}`;

  const get = (path: string): Promise<unknown> =>
    readJson(`${base}${path}`, { fetchImpl, getAccessToken: options.getAccessToken });

  return {
    async snapshot() {
      // Three reads, one screen: the inputs are the queue, the schedule adds
      // placement, the baseline list is history. Done in parallel because they
      // do not depend on each other; a stale combination is still possible and
      // is what `forecast.stale` warns about.
      const [inputsRaw, scheduleRaw, baselinesRaw] = await Promise.all([
        get("/schedule/inputs"),
        get(`/schedule?limit=${PLAN_ROWS_LIMIT}`),
        get("/schedule/baselines").catch(() => []),
      ]);

      const inputsRawRecord = asRecord(inputsRaw);
      const scheduleRecord = asRecord(scheduleRaw);
      const inputs: PlanInputs = {
        projectId,
        version: asNumberOrNull(inputsRawRecord?.version) ?? 0,
        rows: mergePlanRows(inputsRaw, scheduleRaw),
      };

      const forecast: PlanForecastHeader = {
        id: scheduleRecord !== null && typeof scheduleRecord.forecastId === "string" ? scheduleRecord.forecastId : null,
        inputVersion:
          scheduleRecord !== null ? asNumberOrNull(scheduleRecord.forecastInputVersion) : null,
        stale: scheduleRecord !== null && scheduleRecord.forecastStale === true,
        computedAt: null,
      };

      const historyRaw = Array.isArray(baselinesRaw)
        ? baselinesRaw
        : asRecord(baselinesRaw) !== null && Array.isArray((baselinesRaw as Record<string, unknown>).baselines)
          ? ((baselinesRaw as Record<string, unknown>).baselines as unknown[])
          : [];
      const history = historyRaw
        .map((item) => normalizeBaselineSummary(item))
        .filter((item): item is BaselineSummary => item !== null);
      const currentSummary = history.find((item) => item.current) ?? null;

      let currentBaseline: BaselineDetail | null = null;
      if (currentSummary !== null) {
        currentBaseline = await get(`/schedule/baselines/${encodeURIComponent(currentSummary.id)}`).then(
          (raw) => normalizeBaselineDetail(raw) ?? ({ ...currentSummary, previousBaselineId: null, weightsHash: "", weightTotal: 0, span: { start: null, end: null }, entries: [] }),
          () => null,
        );
      }

      return {
        projectId,
        timeZone:
          scheduleRecord !== null && typeof scheduleRecord.timeZone === "string" ? scheduleRecord.timeZone : "",
        inputs,
        forecast,
        currentBaseline,
        history,
      };
    },

    async baseline(baselineId: string) {
      const trimmed = typeof baselineId === "string" ? baselineId.trim() : "";
      if (trimmed === "") throw new TypeError("baseline id is required");
      const raw = await get(`/schedule/baselines/${encodeURIComponent(trimmed)}`);
      const detail = normalizeBaselineDetail(raw);
      if (detail === null) {
        throw new ApiRequestError({
          code: "INTERNAL",
          status: 200,
          kind: "unknown",
          message: "服务端返回的基线缺少 id，无法展示",
          retryable: false,
        });
      }
      return detail;
    },
  };
}

export interface PublishBaselineBody {
  forecastVersion: number;
  expectedVersion: number;
  reason: string;
  commandKey: string;
}

export interface RecomputeBody {
  commandKey: string;
}

export interface PlanEditorWriter {
  saveInputs(body: PatchScheduleInputsBody): Promise<unknown>;
  recompute(body: RecomputeBody): Promise<unknown>;
  publishBaseline(body: PublishBaselineBody): Promise<unknown>;
}

export function createPlanEditorWriter(options: PlanEditorLoaderOptions): PlanEditorWriter {
  const projectId = typeof options.projectId === "string" ? options.projectId.trim() : "";
  if (projectId === "") throw new TypeError("plan editor writer needs a projectId");
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const base = `${basePrefix}/projects/${encodeURIComponent(projectId)}`;
  const post = (path: string, body: unknown, key: string): Promise<unknown> =>
    readJson(`${base}${path}`, {
      method: "POST",
      body,
      fetchImpl,
      getAccessToken: options.getAccessToken,
      idempotencyKey: key,
    });

  return {
    saveInputs(body) {
      // The inputs route is a PATCH: it is the same command key that makes a
      // retried save replay instead of writing twice.
      return readJson(`${base}/schedule/inputs`, {
        method: "PATCH",
        body,
        fetchImpl,
        getAccessToken: options.getAccessToken,
        idempotencyKey: body.commandKey,
      });
    },
    recompute(body) {
      return post("/schedule/forecasts", body, body.commandKey);
    },
    publishBaseline(body) {
      return post("/schedule/baselines", body, body.commandKey);
    },
  };
}

/** A key for one attempt. Kept across a failure, replaced after success. */
export function mintPlanKey(prefix = "plan"): string {
  const random = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `${prefix}_${random}`;
}

/* ================================================================== */
/* The screen                                                           */
/* ================================================================== */

export interface PlanEditorProps {
  projectId: string;
  loader: PlanEditorLoader;
  writer: PlanEditorWriter;
  /** Whether the reader may change scheduling inputs (project role). */
  canEdit: boolean;
  query: { baselineId: string | null };
  onQueryChange?: (query: { baselineId: string | null }) => void;
}

export interface PlanEditorRouteOptions extends Omit<PlanEditorProps, "query" | "onQueryChange"> {
  path?: string;
  label?: string;
  order?: number;
  initialQuery?: { baselineId: string | null };
}

export function PlanEditorRoute(props: PlanEditorProps): ReactElement {
  const { projectId, loader, writer, canEdit, query } = props;
  const [drafts, setDrafts] = useState<DraftMap>({});
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [failure, setFailure] = useState<PlanFailure | null>(null);
  const inFlight = useRef(false);
  const saveKey = useRef<string | null>(null);
  const publishKey = useRef<string | null>(null);

  const snapshotQuery = useQuery({
    queryKey: [...PLAN_EDITOR_QUERY_KEY, projectId],
    queryFn: () => loader.snapshot(),
    staleTime: 0,
  });

  const snapshot = snapshotQuery.data ?? null;
  const savedVersion = snapshot?.inputs.version ?? null;

  // Seed the draft when a new version arrives, but never while the reader has
  // unsaved edits: overwriting typing because the server answered a poll is the
  // one thing this screen must not do.
  useEffect(() => {
    if (snapshot === null) return;
    setDrafts((current) => {
      if (Object.keys(current).length > 0) {
        const edits = describeEdits(snapshot.inputs.rows, current, snapshot.timeZone);
        if (edits.length > 0) return current;
      }
      return draftsFrom(snapshot.inputs.rows, snapshot.timeZone);
    });
  }, [snapshot]);

  const rows = snapshot?.inputs.rows ?? [];
  const timeZone = snapshot?.timeZone ?? "";
  const edits = useMemo(() => describeEdits(rows, drafts, timeZone), [rows, drafts, timeZone]);
  const problems = useMemo(() => validateDrafts(rows, drafts), [rows, drafts]);
  const editLine = editsLine(edits);

  const baselineQuery = useQuery({
    queryKey: [...PLAN_EDITOR_QUERY_KEY, projectId, "baseline", query.baselineId ?? ""],
    queryFn: () => loader.baseline(query.baselineId as string),
    enabled: query.baselineId !== null,
  });

  const setField = useCallback((workOrderId: string, field: keyof RowDraft, value: string) => {
    setDrafts((current) => {
      const existing = current[workOrderId];
      if (existing === undefined) return current;
      return { ...current, [workOrderId]: { ...existing, [field]: value } };
    });
  }, []);

  const discard = useCallback(() => {
    if (snapshot === null) return;
    setDrafts(draftsFrom(snapshot.inputs.rows, snapshot.timeZone));
    setFailure(null);
    setNotice(null);
  }, [snapshot]);

  const reload = useCallback(() => {
    setFailure(null);
    void snapshotQuery.refetch();
  }, [snapshotQuery]);

  const save = useCallback(async () => {
    if (snapshot === null || inFlight.current) return;
    if (problems.length > 0) return;
    const key = saveKey.current ?? mintPlanKey("inputs");
    saveKey.current = key;
    const built = buildPatch(snapshot.inputs.rows, drafts, snapshot.inputs.version, key, snapshot.timeZone);
    if (built === null) return;
    inFlight.current = true;
    setSaving(true);
    setFailure(null);
    try {
      await writer.saveInputs(built.body);
      saveKey.current = null;
      setNotice(`已保存 ${built.fieldCount} 项改动（输入第 ${snapshot.inputs.version + 1} 版）。`);
      await snapshotQuery.refetch();
    } catch (error) {
      setFailure(classifyPlanFailure(error));
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }, [snapshot, drafts, problems, writer, snapshotQuery]);

  const recompute = useCallback(async () => {
    if (snapshot === null || inFlight.current) return;
    if (edits.length > 0) return;
    inFlight.current = true;
    setSaving(true);
    setFailure(null);
    try {
      await writer.recompute({ commandKey: mintPlanKey("forecast") });
      setNotice("已重算预计。");
      await snapshotQuery.refetch();
    } catch (error) {
      setFailure(classifyPlanFailure(error));
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }, [snapshot, edits, writer, snapshotQuery]);

  const blockers = snapshot === null ? [] : publishBlockers(snapshot, {
    canEdit,
    changedFields: edits.length,
    reason,
  });

  const publish = useCallback(async () => {
    if (snapshot === null || inFlight.current) return;
    if (blockers.length > 0) return;
    if (snapshot.forecast.inputVersion === null) return;
    const key = publishKey.current ?? mintPlanKey("baseline");
    publishKey.current = key;
    inFlight.current = true;
    setPublishing(true);
    setFailure(null);
    try {
      await writer.publishBaseline({
        forecastVersion: snapshot.forecast.inputVersion,
        expectedVersion: snapshot.inputs.version,
        reason: reason.trim(),
        commandKey: key,
      });
      publishKey.current = null;
      setReason("");
      setNotice("已发布基线。旧的基线仍可在历史里回看。");
      await snapshotQuery.refetch();
    } catch (error) {
      setFailure(classifyPlanFailure(error));
    } finally {
      inFlight.current = false;
      setPublishing(false);
    }
  }, [snapshot, blockers, reason, writer, snapshotQuery]);

  if (snapshotQuery.isPending) {
    return (
      <section className="plan-editor" data-testid="plan-editor">
        <p data-testid="plan-editor-loading">正在读取排期输入与预计…</p>
      </section>
    );
  }

  if (snapshotQuery.isError || snapshot === null) {
    const classified = classifyPlanFailure(snapshotQuery.error);
    return (
      <section className="plan-editor" data-testid="plan-editor">
        <p role="alert" data-testid="plan-editor-error">
          {classified.message}
        </p>
        {classified.retryable ? (
          <button type="button" onClick={reload}>
            重试
          </button>
        ) : null}
      </section>
    );
  }

  const status = planStatus(snapshot);
  const viewed = baselineQuery.data ?? null;

  return (
    <section className="plan-editor" data-testid="plan-editor">
      <header>
        <h1>调整排期与发布基线</h1>
        <ul data-testid="plan-status">
          {status.map((line) => (
            <li key={line.text} data-tone={line.tone}>
              {line.text}
            </li>
          ))}
        </ul>
      </header>

      {notice === null ? null : (
        <p data-testid="plan-notice" role="status">
          {notice}
        </p>
      )}

      {failure === null ? null : (
        <div data-testid="plan-failure" role="alert">
          <p>{failure.message}</p>
          {failure.reloadRequired ? (
            <button type="button" onClick={reload}>
              重新读取最新版本
            </button>
          ) : null}
        </div>
      )}

      <p data-testid="plan-edit-line">{editLine ?? "没有改动"}</p>

      {problems.length === 0 ? null : (
        <ul data-testid="plan-problems">
          {problems.map((problem) => (
            <li key={`${problem.workOrderId}-${problem.field}-${problem.message}`}>
              {problem.message}
            </li>
          ))}
        </ul>
      )}

      <table data-testid="plan-rows">
        <thead>
          <tr>
            <th scope="col">工单</th>
            <th scope="col">估算</th>
            <th scope="col">固定日期</th>
            <th scope="col">最早开始</th>
            <th scope="col">资源</th>
            <th scope="col">计划</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const draft = drafts[row.workOrderId] ?? EMPTY_DRAFT;
            return (
              <tr key={row.workOrderId} data-testid={`plan-row-${row.workOrderId}`}>
                <td>
                  <a href={rowPath(row.workOrderId)}>{row.key === "" ? row.workOrderId : row.key}</a>
                  <span data-testid={`plan-row-state-${row.workOrderId}`}> {row.state}</span>
                </td>
                <td>
                  {canEdit ? (
                    <input
                      type="text"
                      inputMode="decimal"
                      aria-label={`估算 ${row.key}`}
                      value={draft.estimate}
                      onChange={(event) => setField(row.workOrderId, "estimate", event.target.value)}
                    />
                  ) : (
                    estimateText(row)
                  )}
                </td>
                <td>
                  {canEdit ? (
                    <input
                      type="text"
                      aria-label={`固定日期 ${row.key}`}
                      placeholder="YYYY-MM-DD"
                      value={draft.plannedStart}
                      onChange={(event) => setField(row.workOrderId, "plannedStart", event.target.value)}
                    />
                  ) : (
                    (row.plannedStart ?? "未固定")
                  )}
                </td>
                <td>
                  {canEdit ? (
                    <input
                      type="text"
                      aria-label={`最早开始 ${row.key}`}
                      placeholder="YYYY-MM-DDTHH:mm"
                      value={draft.notBefore}
                      onChange={(event) => setField(row.workOrderId, "notBefore", event.target.value)}
                    />
                  ) : (
                    (formatInZone(row.notBefore, timeZone) ?? "不限")
                  )}
                </td>
                <td>
                  {canEdit ? (
                    <>
                      <select
                        aria-label={`资源类型 ${row.key}`}
                        value={draft.resourceKind}
                        onChange={(event) => setField(row.workOrderId, "resourceKind", event.target.value)}
                      >
                        <option value="">未指定</option>
                        {RESOURCE_KINDS.map((kind) => (
                          <option key={kind} value={kind}>
                            {RESOURCE_LABELS[kind]}
                          </option>
                        ))}
                      </select>
                      <input
                        type="text"
                        aria-label={`资源 id ${row.key}`}
                        value={draft.resourceId}
                        onChange={(event) => setField(row.workOrderId, "resourceId", event.target.value)}
                      />
                    </>
                  ) : (
                    resourceText(row.resource)
                  )}
                </td>
                <td data-unplaced={isUnplacedRow(row) ? "true" : "false"}>
                  <span data-testid={`plan-row-placement-${row.workOrderId}`}>{placementText(row)}</span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <div data-testid="plan-actions">
        <button type="button" onClick={discard} disabled={edits.length === 0 || saving}>
          丢弃改动
        </button>
        <button type="button" onClick={() => void save()} disabled={!canEdit || edits.length === 0 || problems.length > 0 || saving}>
          保存输入
        </button>
        <button
          type="button"
          onClick={() => void recompute()}
          disabled={!canEdit || edits.length > 0 || saving || snapshot.forecast.stale !== true}
        >
          重算预计
        </button>
      </div>

      <section data-testid="plan-publish">
        <h2>发布基线</h2>
        <p data-testid="plan-publish-target">{publishTarget(snapshot)}</p>
        <label>
          理由
          <input
            type="text"
            aria-label="发布理由"
            value={reason}
            maxLength={MAX_BASELINE_REASON_LENGTH}
            onChange={(event) => setReason(event.target.value)}
            disabled={!canEdit}
          />
        </label>
        {blockers.length === 0 ? null : (
          <ul data-testid="plan-publish-blockers">
            {blockers.map((blocker) => (
              <li key={blocker}>{blocker}</li>
            ))}
          </ul>
        )}
        <button
          type="button"
          onClick={() => void publish()}
          disabled={blockers.length > 0 || publishing || savedVersion === null}
        >
          发布基线
        </button>
      </section>

      <section data-testid="plan-history">
        <h2>基线历史</h2>
        {snapshot.history.length === 0 ? (
          <p data-testid="plan-history-empty">还没有发布过基线。</p>
        ) : (
          <ul>
            {snapshot.history.map((item) => (
              <li key={item.id} data-current={item.current ? "true" : "false"}>
                <a href={`#${planEditorSearch(item.id)}`} data-testid={`plan-history-${item.id}`}>
                  {baselineText(item, timeZone)}
                </a>
                <span> · {baselineCounts(item)}</span>
                {item.reason === "" ? null : <span> · {item.reason}</span>}
                {props.onQueryChange === undefined ? null : (
                  <button type="button" onClick={() => props.onQueryChange?.({ baselineId: item.id })}>
                    回看
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}

        {query.baselineId === null ? null : (
          <div data-testid="plan-baseline-view">
            {baselineQuery.isPending ? (
              <p>正在读取基线…</p>
            ) : viewed === null ? (
              <p role="alert">没有取到这份基线。</p>
            ) : (
              <div>
                <h3>{baselineText(viewed, timeZone)}</h3>
                <p data-testid="plan-baseline-reason">
                  {viewed.reason === "" ? "（没有记录理由）" : viewed.reason}
                </p>
                <table data-testid="plan-baseline-rows">
                  <thead>
                    <tr>
                      <th scope="col">工单</th>
                      <th scope="col">估算</th>
                      <th scope="col">权重</th>
                      <th scope="col">计划</th>
                    </tr>
                  </thead>
                  <tbody>
                    {baselineRows(viewed).map((row) => (
                      <tr key={row.entry.workOrderId}>
                        <td>{`WO-${String(row.entry.number).padStart(3, "0")}`}</td>
                        <td>{row.estimate}</td>
                        <td>{row.weight}</td>
                        <td data-unplaced={row.placed ? "false" : "true"}>{row.label}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </section>
    </section>
  );
}

export function createPlanEditorRoute(options: PlanEditorRouteOptions): ShellRoute {
  const initial = options.initialQuery ?? { baselineId: null };
  return {
    path: options.path ?? "/schedule/plan",
    label: options.label ?? "调整排期",
    ...(options.order === undefined ? {} : { order: options.order }),
    element: <PlanEditorEntry options={options} initial={initial} />,
  };
}

function PlanEditorEntry({
  options,
  initial,
}: {
  options: PlanEditorRouteOptions;
  initial: { baselineId: string | null };
}): ReactElement {
  const [query, setQuery] = useState(initial);
  return (
    <PlanEditorRoute
      projectId={options.projectId}
      loader={options.loader}
      writer={options.writer}
      canEdit={options.canEdit}
      query={query}
      onQueryChange={setQuery}
    />
  );
}
