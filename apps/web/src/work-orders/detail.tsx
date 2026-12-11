/**
 * 工单详情页：任务、最新进度、结单、历史运行与变更清单。
 *
 * 这个页面最容易犯的错是**把「当前」和「正在看的」混在一起**。一条工单
 * 跑过三次，第三次正在写代码，前两次一次失败一次被取消——用户点开第一次
 * 想看它当时说了什么，结果主栏跟着变成第一次的内容，于是「这条工单现在
 * 怎么样」这个最常被问的问题，答案取决于上一次点了谁。所以这里分成三块，
 * 各管各的：
 *
 *  1. **正文**（`wo-body`）**永远**是服务端给的当前投影。它不读 `selectedRun`，
 *     一个字节都不读。切 run 不动它——这是本页唯一不能让步的规则。
 *  2. **历史**（`wo-history`）是运行清单，切它只改「选中哪一次」。
 *  3. **证据**（`wo-evidence`）跟着选中那一次走：那次的报告、那次的变更清单。
 *
 * 第二条规则是**用词**。`failed` 与 `lost` 与 `canceled` 不是一回事：一次
 * 失败是「做过了但没成」，失联是「不知道成没成，要人去对账」，取消是
 * 「人叫停的」。合成一个「异常」会让人在对账的时候找不到该处理哪一条。
 *
 * 第三条是**空态必须说话**。「没有进度报告」和「进度报告说没有新增进展」
 * 长得完全一样，但一个是没人上报、一个是上报了并且说「这十五分钟什么都没
 * 发生」——后者恰恰是最需要看见的。所以 `idle` 有它自己的字样。
 */
import { useEffect, useMemo, useState, type ReactElement, type ReactNode } from "react";
import { useQuery, type QueryClient } from "@tanstack/react-query";

import { ApiRequestError, DEFAULT_BASE_PREFIX, isApiRequestError, toDisplayMessage,
  toStaticMessage,
} from "../lib/http.ts";
import {
  useProjectEvents,
  type EventSourceFactory,
  type InvalidateResource,
} from "../lib/use-project-events.ts";
import type { ShellRoute } from "../shell.tsx";

/* ================================================================== */
/* 词表                                                                */
/* ================================================================== */

/** 变更状态字母。与 `git diff --raw` 同一个字母表，不另发明一套。 */
export const CHANGE_LETTERS = ["A", "M", "D", "R", "C", "T", "U"] as const;
export type ChangeLetter = (typeof CHANGE_LETTERS)[number];

/** 每个字母一句人话。`R` 与 `C` 必须提两个路径，见 `describeChange`。 */
export const CHANGE_LETTER_LABELS: Readonly<Record<ChangeLetter, string>> = {
  A: "新增",
  M: "修改",
  D: "删除",
  R: "重命名",
  C: "复制",
  T: "类型变更",
  U: "冲突",
};

/** 页面上直接展示的字母：验收只说 A/M/D/R，但别的字母也不能被吞掉。 */
export const PRIMARY_LETTERS: readonly ChangeLetter[] = ["A", "M", "D", "R"];

/** 运行的四种归宿。`lost` 与 `finished` 分开：前者要人对账。 */
export const RUN_OUTCOME_LABELS = {
  "in-flight": "进行中",
  finished: "已结束",
  lost: "失联待对账",
  canceled: "已取消",
} as const;
export type RunOutcome = keyof typeof RUN_OUTCOME_LABELS;

/** 运行状态，用于「队列」那一行。 */
export const RUN_STATE_LABELS: Readonly<Record<string, string>> = {
  queued: "排队中",
  claimed: "已领取",
  running: "执行中",
  stopping: "正在停止",
  finished: "已结束",
  lost: "失联",
  canceled: "已取消",
};

/** 结单状态。这是「失败」与「待审核」两个字样唯一的来源。 */
export const CLOSURE_STATE_LABELS: Readonly<Record<string, string>> = {
  review: "待审核",
  diagnostic: "诊断已记录",
  failed: "失败结单",
};

/** 结单结论。为空时页面说「还没有结论」。 */
export const CLOSURE_OUTCOME_LABELS: Readonly<Record<string, string>> = {
  completed: "自述完成",
  failed: "自述失败",
  blocked: "自述受阻",
};

export const PROGRESS_STAGE_LABELS: Readonly<Record<string, string>> = {
  planning: "规划中",
  editing: "实现中",
  testing: "验证中",
  reviewing: "收尾中",
  blocked: "受阻",
  done: "已完成",
  unknown: "进行中",
};

/* ================================================================== */
/* 固定的句子                                                          */
/* ================================================================== */

export const NO_RUNS_TEXT = "这条工单还没有跑过。";
export const NO_REPORTS_TEXT = "这次运行没有留下进度报告。";
export const NO_CHANGES_TEXT = "这次运行没有提交任何文件变更。";
export const NO_CLOSURE_TEXT = "还没有结单。";
export const NO_PROGRESS_TEXT = "还没有进度报告：这次运行还没说到做到哪一步。";

/** `idle` 报告的字样。它**不是**「没有报告」，见文件头第三条。 */
export const IDLE_PROGRESS_TEXT = "无新增进展";

export const OFFLINE_TEXT = "网络断开，正在重连。下面显示的是断开前取到的快照。";
export const OFFLINE_WITH_TIME = "网络断开，正在重连。快照更新于 {at}。";
export const RECONNECTED_TEXT = "已重新连上，正在刷新。";

export const STALE_NOTE = "这段文字停在上一次尝试，这一版没有被新的运行接手。";

/** 墙钟时间不适合直接摆给读者看，带时区说明才不歧义。 */
export const LOCAL_TIME_SUFFIX = "（本地时间）";

export const MAX_BODY_BYTES_NOTE = "正文超过可显示长度，已截断；完整内容请下载附件。";
export const MAX_RENDERED_REPORTS = 50;
export const MAX_RENDERED_CHANGES = 500;
export const MAX_RENDERED_RUNS = 50;

/* ================================================================== */
/* 查询键                                                              */
/* ================================================================== */

export const WORK_ORDER_DETAIL_QUERY_KEY = ["work-orders", "detail"] as const;
export const WORK_ORDER_RUNS_QUERY_KEY = ["work-orders", "runs"] as const;
export const RUN_REPORTS_QUERY_KEY = ["runs", "reports"] as const;
export const RUN_CHANGES_QUERY_KEY = ["runs", "changes"] as const;

/* ================================================================== */
/* 数据形状                                                            */
/* ================================================================== */

/** 正文三块。与 `packages/domain/src/work-orders/body.ts` 的投影一一对应。 */
export interface TaskBlock {
  readonly heading: string;
  readonly key: string;
  readonly title: string;
  readonly type: string;
  readonly goal: string;
  readonly scope: string;
  readonly deliverables: readonly string[];
  readonly criteria: readonly string[];
  readonly publishedRevision: number | null;
}

export interface ProgressBlock {
  readonly heading: string;
  readonly present: boolean;
  readonly runId: string | null;
  readonly ordinal: number | null;
  readonly headline: string | null;
  readonly stage: string;
  readonly stageLabel: string;
  readonly reportedAt: string | null;
  readonly reportedAtLocal: string | null;
  readonly completed: readonly string[];
  readonly inProgress: string | null;
  readonly nextStep: string | null;
  readonly blockers: readonly string[];
  readonly evidence: readonly string[];
  readonly evidenceAvailable: boolean;
  readonly source: string;
  readonly stale: boolean;
}

export interface ClosureBlock {
  readonly heading: string;
  readonly present: boolean;
  readonly closureId: string | null;
  readonly attempt: number | null;
  readonly outcome: string | null;
  readonly decision: string;
  readonly decisionLabel: string;
  readonly reviewer: string | null;
  readonly decidedAt: string | null;
  readonly reviewReason: string | null;
  readonly candidateSha: string | null;
  readonly noCodeReason: string | null;
  readonly openIssues: readonly string[];
  readonly missing: readonly string[];
  readonly artifacts: readonly { readonly id: string; readonly kind: string }[];
  readonly note: string;
}

export interface WorkOrderDetail {
  readonly projectId: string;
  readonly workOrderId: string;
  readonly key: string;
  readonly number: number;
  readonly title: string;
  readonly type: string;
  readonly mode: string;
  readonly state: string;
  readonly featureId: string | null;
  readonly version: number;
  readonly publishedRevision: number | null;
  readonly approvedTaskText: TaskBlock;
  readonly latestProgress: ProgressBlock;
  readonly closure: ClosureBlock;
  readonly bodyMarkdown: string;
  /** 读这一页时的事件水位；页面据此判断自己是不是旧了。 */
  readonly eventHighWatermark: string;
}

/** 一次运行。字段与 `apps/api/src/reporting/history.ts` 的 `RunSummary` 一致。 */
export interface RunRecord {
  readonly runId: string;
  readonly workOrderId: string;
  readonly attempt: number;
  readonly state: string;
  readonly outcome: RunOutcome;
  readonly queueSeq: string;
  readonly enqueuedAt: string;
  readonly enqueuedBy: string;
  readonly publicationRevision: number;
  readonly instanceName: string | null;
  readonly instanceKind: string | null;
  readonly endedAt: string | null;
  readonly stopRequestedAt: string | null;
  readonly reportCount: number;
  readonly lastReportAt: string | null;
  readonly activityCount: number;
  readonly lastActivityAt: string | null;
  readonly closureAttempt: number | null;
  readonly closureState: string | null;
  readonly reconcileState: string | null;
}

export interface RunPage {
  readonly workOrderId: string;
  readonly runs: readonly RunRecord[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly eventWatermark: string;
}

export interface ReportRecord {
  readonly reportId: string;
  readonly runId: string;
  readonly attempt: number;
  readonly ordinal: number;
  readonly stage: string;
  readonly summary: string;
  readonly completed: readonly unknown[];
  readonly nextStep: string | null;
  readonly blockers: readonly unknown[];
  readonly citations: readonly string[];
  readonly evidenceAvailable: boolean;
  readonly evidenceNote: string | null;
  readonly idle: boolean;
  readonly source: string;
  readonly generatedAt: string | null;
  readonly recordedAt: string;
  /** 上报这条的 worker。谁说的和说了什么一样重要。 */
  readonly receivedBy: string;
  readonly redacted: boolean;
}

export interface ReportPage {
  readonly runId: string;
  readonly reports: readonly ReportRecord[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly eventWatermark: string;
}

/** 一条文件变更。`R`/`C` 必须带 `from`，否则读者不知道它从哪来。 */
export interface ChangeRecord {
  readonly status: string;
  readonly path: string;
  readonly from?: string | null;
}

export interface ChangePage {
  readonly runId: string;
  readonly baseSha: string | null;
  readonly candidateSha: string | null;
  readonly changes: readonly ChangeRecord[];
}

/* ================================================================== */
/* 纯投影                                                              */
/* ================================================================== */

const LETTER_FALLBACK = "?";

/** 把 `git diff --raw` 的字母收成页面认的那几个。认不出的原样留着。 */
export function normaliseLetter(raw: string): ChangeLetter | string {
  const letter = typeof raw === "string" ? raw.trim().toUpperCase().slice(0, 1) : "";
  if (letter === "") return LETTER_FALLBACK;
  return letter;
}

/**
 * 一条变更的完整说法。
 *
 * 重命名与复制**必须**给出两个路径。只显示目标路径的重命名，在「这个文件
 * 什么时候没的」这个问题上等于什么都没说——而这正是验收样例点名的那一条。
 */
export function describeChange(change: ChangeRecord): string {
  const letter = normaliseLetter(change.status);
  const label =
    (CHANGE_LETTER_LABELS as Readonly<Record<string, string>>)[letter] ??
    `未知变更（${String(change.status)}）`;
  const from = typeof change.from === "string" && change.from.trim() !== "" ? change.from.trim() : null;
  if ((letter === "R" || letter === "C") && from !== null) {
    return `${label} ${from} → ${change.path}`;
  }
  if ((letter === "R" || letter === "C") && from === null) {
    // 服务端漏了源路径。说「源路径缺失」比假装它是一次普通修改好。
    return `${label} ${change.path}（源路径缺失）`;
  }
  return `${label} ${change.path}`;
}

/** 变更按字母分组，组内按路径排序。排序是为了两次打同一份清单得到同样的顺序。 */
export function groupChanges(changes: readonly ChangeRecord[]): Array<{
  letter: string;
  label: string;
  entries: readonly ChangeRecord[];
}> {
  const buckets = new Map<string, ChangeRecord[]>();
  for (const change of changes) {
    const letter = normaliseLetter(change.status);
    const bucket = buckets.get(letter);
    if (bucket === undefined) buckets.set(letter, [change]);
    else bucket.push(change);
  }
  const order: readonly string[] = CHANGE_LETTERS;
  return [...buckets.entries()]
    .sort((a, b) => {
      const ai = order.indexOf(a[0]);
      const bi = order.indexOf(b[0]);
      return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    })
    .map(([letter, entries]) => ({
      letter,
      label: (CHANGE_LETTER_LABELS as Readonly<Record<string, string>>)[letter] ?? "其它",
      entries: [...entries].sort((a, b) => a.path.localeCompare(b.path)),
    }));
}

/**
 * 一次运行的状态行，拆成四件不相干的事。
 *
 * 合成一句「运行中 · 有报告」会把三个不同的问题糊在一起：它排在队里第几？
 * 它最后一次真的做了什么？它最后一次按周期说话是什么时候？它在等人回答吗？
 * 这四个问题的答案会同时变化，而操作者往往只关心其中一个。
 */
export function describeRunFacts(run: RunRecord): {
  queue: string;
  activity: string;
  report: string;
  waiting: string | null;
} {
  const stateLabel = RUN_STATE_LABELS[run.state] ?? run.state;
  const queue = `第 ${run.attempt} 次尝试 · ${stateLabel}`;

  const activity =
    run.activityCount === 0
      ? "还没有实质活动"
      : `最近实质活动 ${formatLocal(run.lastActivityAt)}（共 ${run.activityCount} 条）`;

  const report =
    run.reportCount === 0
      ? "还没有周期报告"
      : `最后一次周期报告 ${formatLocal(run.lastReportAt)}（共 ${run.reportCount} 条）`;

  // 「等人回答」不是状态行的一部分，而是一个**独立的事实**：一条 running 的运行
  // 也可能正在等人批准某次工具调用。所以它来自是否有未答复的请求，而不是状态。
  const waiting = run.state === "waiting_input" ? "等你回答" : null;

  return { queue, activity, report, waiting };
}

/**
 * 一次运行的结论字样。
 *
 * 顺序是刻意的：**结单比运行状态更具体**。一条 `state: "finished"` 的运行
 * 可能以失败结单（开发单跑完了，但候选没通过），读者要知道的是后者。
 */
export function describeRunOutcome(run: RunRecord): {
  label: string;
  detail: string | null;
  tone: "failure" | "review" | "cancel" | "lost" | "active" | "plain";
} {
  if (run.closureState === "failed") {
    return { label: CLOSURE_STATE_LABELS.failed ?? "失败", detail: "这次尝试以失败结单。", tone: "failure" };
  }
  if (run.closureState === "review") {
    return { label: CLOSURE_STATE_LABELS.review ?? "待审核", detail: "候选已提交，等审核人确认。", tone: "review" };
  }
  if (run.closureState === "diagnostic") {
    return {
      label: CLOSURE_STATE_LABELS.diagnostic ?? "诊断已记录",
      detail: "这次尝试没有产生可审核的候选，只留下了诊断。",
      tone: "plain",
    };
  }
  if (run.outcome === "canceled") {
    return { label: RUN_OUTCOME_LABELS.canceled, detail: "由人叫停。", tone: "cancel" };
  }
  if (run.outcome === "lost") {
    return { label: RUN_OUTCOME_LABELS.lost, detail: "租约过期且退出未证实，需要人核对。", tone: "lost" };
  }
  if (run.outcome === "in-flight") {
    return { label: RUN_OUTCOME_LABELS["in-flight"], detail: null, tone: "active" };
  }
  return { label: "已结束（未结单）", detail: "运行结束了，但没有留下结单记录。", tone: "plain" };
}

/**
 * 最新进度的一句话。
 *
 * `idle` 报告说的是「这十五分钟什么都没发生」，不是「没有报告」。
 * 把这两种情况都说成「暂无进展」，会让人以为上报链路坏了。
 */
export function progressHeadline(progress: ProgressBlock): { text: string; idle: boolean; present: boolean } {
  if (!progress.present) return { text: NO_PROGRESS_TEXT, idle: false, present: false };
  if (progress.headline !== null && progress.headline.trim() !== "") {
    return { text: progress.headline, idle: false, present: true };
  }
  return { text: progress.stageLabel, idle: false, present: true };
}

/** 一条报告是不是「说了但没有新东西」。 */
export function reportIsIdle(report: ReportRecord): boolean {
  return report.idle === true;
}

/** 报告的一句话摘要：idle 的报告给固定的四个字。 */
export function reportSummary(report: ReportRecord): string {
  if (reportIsIdle(report)) return IDLE_PROGRESS_TEXT;
  const summary = typeof report.summary === "string" ? report.summary.trim() : "";
  return summary === "" ? "（这条报告没有正文）" : summary;
}

/** 进程时区不一定等于项目时区，所以显示带偏移的本地时刻，而不是一个裸数字。 */
export function formatLocal(iso: string | null | undefined): string {
  if (typeof iso !== "string" || iso.trim() === "") return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  const date = new Date(ms);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** 断线提示。带快照时间的那一句让读者知道自己看的是多久以前的世界。 */
export function offlineNotice(snapshotAt: string | null): { text: string; snapshotAt: string | null } {
  if (snapshotAt === null || snapshotAt.trim() === "") return { text: OFFLINE_TEXT, snapshotAt: null };
  return { text: OFFLINE_WITH_TIME.replace("{at}", formatLocal(snapshotAt)), snapshotAt };
}

/** 变更统计：「新增 2 · 修改 3」这样的短行。空清单返回空串。 */
export function changeTally(changes: readonly ChangeRecord[]): string {
  if (changes.length === 0) return "";
  return groupChanges(changes)
    .map((group) => `${group.label} ${group.entries.length}`)
    .join(" · ");
}

/* ================================================================== */
/* 归一化                                                              */
/* ================================================================== */

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * 服务端的正文响应 → 页面形状。
 *
 * 少字段不是错误：一条很老的工单可能没有结单、没有进度。但**形状不对**是
 * 错误——把它当成空值会让页面安静地显示「没有」而不是「读不懂」。
 */
export function normaliseDetail(raw: unknown): WorkOrderDetail {
  const row = asRecord(raw);
  if (row === null) throw new TypeError("工单详情不是一个对象");
  const workOrderId = asString(row.workOrderId);
  if (workOrderId === "") throw new TypeError("工单详情缺少 workOrderId");

  const taskRaw = asRecord(row.approvedTaskText) ?? {};
  const progressRaw = asRecord(row.latestProgress) ?? {};
  const closureRaw = asRecord(row.closure) ?? {};

  return {
    projectId: asString(row.projectId),
    workOrderId,
    key: asString(row.key),
    number: asNumber(row.number),
    title: asString(row.title, "（无标题）"),
    type: asString(row.type),
    mode: asString(row.mode),
    state: asString(row.state),
    featureId: asNullableString(row.featureId),
    version: asNumber(row.version, 1),
    publishedRevision: asNullableNumber(row.publishedRevision),
    approvedTaskText: {
      heading: asString(taskRaw.heading, "任务说明"),
      key: asString(taskRaw.key, asString(row.key)),
      title: asString(taskRaw.title, asString(row.title)),
      type: asString(taskRaw.type, asString(row.type)),
      goal: asString(taskRaw.goal),
      scope: asString(taskRaw.scope),
      deliverables: asStrings(taskRaw.deliverables),
      criteria: asStrings(taskRaw.criteria),
      publishedRevision: asNullableNumber(taskRaw.publishedRevision),
    },
    latestProgress: {
      heading: asString(progressRaw.heading, "最新进度"),
      present: progressRaw.present === true,
      runId: asNullableString(progressRaw.runId),
      ordinal: asNullableNumber(progressRaw.ordinal),
      headline: asNullableString(progressRaw.headline),
      stage: asString(progressRaw.stage, "unknown"),
      stageLabel: asString(progressRaw.stageLabel, "进行中"),
      reportedAt: asNullableString(progressRaw.reportedAt),
      reportedAtLocal: asNullableString(progressRaw.reportedAtLocal),
      completed: asStrings(progressRaw.completed),
      inProgress: asNullableString(progressRaw.inProgress),
      nextStep: asNullableString(progressRaw.nextStep),
      blockers: asStrings(progressRaw.blockers),
      evidence: asStrings(progressRaw.evidence),
      evidenceAvailable: progressRaw.evidenceAvailable === true,
      source: asString(progressRaw.source, "unknown"),
      stale: progressRaw.stale === true,
    },
    closure: {
      heading: asString(closureRaw.heading, "结单记录"),
      present: closureRaw.present === true,
      closureId: asNullableString(closureRaw.closureId),
      attempt: asNullableNumber(closureRaw.attempt),
      outcome: asNullableString(closureRaw.outcome),
      decision: asString(closureRaw.decision, "pending"),
      decisionLabel: asString(closureRaw.decisionLabel, "待审核"),
      reviewer: asNullableString(closureRaw.reviewer),
      decidedAt: asNullableString(closureRaw.decidedAt),
      reviewReason: asNullableString(closureRaw.reviewReason),
      candidateSha: asNullableString(closureRaw.candidateSha),
      noCodeReason: asNullableString(closureRaw.noCodeReason),
      openIssues: asStrings(closureRaw.openIssues),
      missing: asStrings(closureRaw.missing),
      artifacts: asArray(closureRaw.artifacts).flatMap((item) => {
        const record = asRecord(item);
        const id = record === null ? null : asNullableString(record.id);
        return id === null ? [] : [{ id, kind: asString(record?.kind) }];
      }),
      note: asString(closureRaw.note, NO_CLOSURE_TEXT),
    },
    bodyMarkdown: asString(row.bodyMarkdown),
    eventHighWatermark: asString(row.eventHighWatermark, "0"),
  };
}

export function normaliseRunPage(raw: unknown): RunPage {
  const row = asRecord(raw);
  if (row === null) throw new TypeError("运行列表不是一个对象");
  const runs = asArray(row.runs).flatMap((item) => {
    const entry = asRecord(item);
    const runId = entry === null ? null : asNullableString(entry.runId);
    if (entry === null || runId === null) return [];
    const outcome = asString(entry.outcome, "in-flight");
    return [
      {
        runId,
        workOrderId: asString(entry.workOrderId),
        attempt: asNumber(entry.attempt, 1),
        state: asString(entry.state, "queued"),
        outcome: (outcome in RUN_OUTCOME_LABELS ? outcome : "in-flight") as RunOutcome,
        queueSeq: asString(entry.queueSeq, "0"),
        enqueuedAt: asString(entry.enqueuedAt),
        enqueuedBy: asString(entry.enqueuedBy),
        publicationRevision: asNumber(entry.publicationRevision),
        instanceName: asNullableString(entry.instanceName),
        instanceKind: asNullableString(entry.instanceKind),
        endedAt: asNullableString(entry.endedAt),
        stopRequestedAt: asNullableString(entry.stopRequestedAt),
        reportCount: asNumber(entry.reportCount),
        lastReportAt: asNullableString(entry.lastReportAt),
        activityCount: asNumber(entry.activityCount),
        lastActivityAt: asNullableString(entry.lastActivityAt),
        closureAttempt: asNullableNumber(entry.closureAttempt),
        closureState: asNullableString(entry.closureState),
        reconcileState: asNullableString(entry.reconcileState),
      },
    ];
  });
  return {
    workOrderId: asString(row.workOrderId),
    runs,
    nextCursor: asNullableString(row.nextCursor),
    hasMore: row.hasMore === true,
    eventWatermark: asString(row.eventWatermark, "0"),
  };
}

export function normaliseReportPage(raw: unknown): ReportPage {
  const row = asRecord(raw);
  if (row === null) throw new TypeError("报告列表不是一个对象");
  const reports = asArray(row.reports).flatMap((item) => {
    const entry = asRecord(item);
    const reportId = entry === null ? null : asNullableString(entry.reportId);
    if (entry === null || reportId === null) return [];
    return [
      {
        reportId,
        runId: asString(entry.runId),
        attempt: asNumber(entry.attempt, 1),
        ordinal: asNumber(entry.ordinal, 0),
        stage: asString(entry.stage, "unknown"),
        summary: asString(entry.summary),
        completed: asArray(entry.completed),
        nextStep: asNullableString(entry.nextStep),
        blockers: asArray(entry.blockers),
        citations: asStrings(entry.citations),
        evidenceAvailable: entry.evidenceAvailable === true,
        evidenceNote: asNullableString(entry.evidenceNote),
        idle: entry.idle === true,
        source: asString(entry.source, "unknown"),
        generatedAt: asNullableString(entry.generatedAt),
        recordedAt: asString(entry.recordedAt),
        receivedBy: asString(entry.receivedBy),
        redacted: entry.redacted === true,
      },
    ];
  });
  return {
    runId: asString(row.runId),
    reports,
    nextCursor: asNullableString(row.nextCursor),
    hasMore: row.hasMore === true,
    eventWatermark: asString(row.eventWatermark, "0"),
  };
}

export function normaliseChangePage(raw: unknown): ChangePage {
  const row = asRecord(raw);
  if (row === null) throw new TypeError("变更清单不是一个对象");
  const changes = asArray(row.changes).flatMap((item) => {
    const entry = asRecord(item);
    const path = entry === null ? null : asNullableString(entry.path);
    if (entry === null || path === null) return [];
    return [{ status: asString(entry.status, "M"), path, from: asNullableString(entry.from) }];
  });
  return {
    runId: asString(row.runId),
    baseSha: asNullableString(row.baseSha),
    candidateSha: asNullableString(row.candidateSha),
    changes,
  };
}

/* ================================================================== */
/* 加载器                                                              */
/* ================================================================== */

export interface DetailLoaderOptions {
  projectId: string;
  workOrderId: string;
  basePrefix?: string;
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  getAccessToken?: () => string | null | undefined;
}

export type DetailLoader = () => Promise<WorkOrderDetail>;
export type RunsLoader = () => Promise<RunPage>;
export type ReportsLoader = (runId: string) => Promise<ReportPage>;
export type ChangesLoader = (runId: string) => Promise<ChangePage>;

function jsonGet(
  options: DetailLoaderOptions,
  path: string,
): () => Promise<unknown> {
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  return async () => {
    const headers: Record<string, string> = { accept: "application/json" };
    const token = options.getAccessToken?.();
    if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;

    const response = await fetchImpl(`${basePrefix}${path}`, {
      method: "GET",
      headers,
      credentials: "same-origin",
    });
    const headerRequestId = response.headers.get("x-request-id");
    const text = await response.text();
    let body: unknown;
    try {
      body = text.trim() === "" ? undefined : JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (!response.ok) {
      const record = asRecord(body) ?? {};
      const kind =
        response.status === 401
          ? "unauthenticated"
          : response.status === 403 || response.status === 404
            ? "forbidden"
            : response.status === 422
              ? "invalid"
              : response.status >= 500
                ? "server"
                : "unknown";
      throw new ApiRequestError({
        code: typeof record.code === "string" ? (record.code as never) : "INTERNAL",
        status: response.status,
        kind,
        message:
          typeof record.message === "string" && record.message !== ""
            ? record.message
            : toStaticMessage(kind),
        requestId: typeof record.requestId === "string" ? record.requestId : headerRequestId,
        retryable: response.status >= 500,
      });
    }
    return body;
  };
}

/**
 * 四张表各一个加载器。
 *
 * 两个 id 在构造时就固定下来：加载器是「这一个工单的」，路由参数变了就该
 * 重新构造一个。靠闭包共享一个会 fetch 的函数，是详情页读到邻居的最省事
 * 也最难查的路径。
 */
export function createDetailLoader(options: DetailLoaderOptions): DetailLoader {
  const projectId = options.projectId.trim();
  const workOrderId = options.workOrderId.trim();
  if (projectId === "") throw new TypeError("工单详情加载器需要 projectId");
  if (workOrderId === "") throw new TypeError("工单详情加载器需要 workOrderId");
  const get = jsonGet(
    options,
    `/projects/${encodeURIComponent(projectId)}/work-orders/${encodeURIComponent(workOrderId)}`,
  );
  return async () => normaliseDetail(await get());
}

export function createRunsLoader(options: DetailLoaderOptions): RunsLoader {
  const projectId = options.projectId.trim();
  const workOrderId = options.workOrderId.trim();
  if (projectId === "") throw new TypeError("运行列表加载器需要 projectId");
  if (workOrderId === "") throw new TypeError("运行列表加载器需要 workOrderId");
  const get = jsonGet(
    options,
    `/projects/${encodeURIComponent(projectId)}/work-orders/${encodeURIComponent(workOrderId)}/runs`,
  );
  return async () => normaliseRunPage(await get());
}

export function createReportsLoader(options: DetailLoaderOptions): ReportsLoader {
  const projectId = options.projectId.trim();
  if (projectId === "") throw new TypeError("报告加载器需要 projectId");
  return async (runId: string) => {
    const get = jsonGet(
      options,
      `/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/reports`,
    );
    return normaliseReportPage(await get());
  };
}

export function createChangesLoader(options: DetailLoaderOptions): ChangesLoader {
  const projectId = options.projectId.trim();
  if (projectId === "") throw new TypeError("变更加载器需要 projectId");
  return async (runId: string) => {
    const get = jsonGet(
      options,
      `/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/changes`,
    );
    return normaliseChangePage(await get());
  };
}

/* ================================================================== */
/* 失败分类                                                            */
/* ================================================================== */

export interface DetailFailure {
  readonly message: string;
  readonly kind: "signed-out" | "not-visible" | "offline" | "server" | "unknown";
  readonly retryable: boolean;
}

/**
 * 403 与 404 刻意合成一句。
 *
 * 接口对「你看不到这条工单」统一回 404；把两者分开显示，等于告诉一个
 * 权限不够的人「这条工单存在」。
 */
export function classifyDetailFailure(error: unknown): DetailFailure {
  if (!isApiRequestError(error)) {
    return { message: toDisplayMessage(error), kind: "unknown", retryable: false };
  }
  if (error.kind === "unauthenticated") {
    return { message: "登录状态已失效，请重新登录。", kind: "signed-out", retryable: false };
  }
  if (error.kind === "forbidden" || error.kind === "not-found") {
    return { message: "这条工单不存在，或你的项目角色看不到它。", kind: "not-visible", retryable: false };
  }
  if (error.kind === "network" || error.kind === "timeout") {
    return { message: "网络不可达，工单详情没取到。请检查网络后重试。", kind: "offline", retryable: true };
  }
  if (error.kind === "server" || error.status >= 500) {
    return { message: "服务暂时不可用，工单详情没取到。稍后重试。", kind: "server", retryable: true };
  }
  return { message: toDisplayMessage(error), kind: "unknown", retryable: error.retryable };
}

/* ================================================================== */
/* 组件                                                                */
/* ================================================================== */

export interface ArtifactHrefOptions {
  /** 制品下载路径生成器。默认走 `/api/v1/projects/{项目}/artifacts/{id}`。 */
  artifactHref?: (projectId: string, artifactId: string) => string;
}

export function defaultArtifactHref(projectId: string, artifactId: string): string {
  return `${DEFAULT_BASE_PREFIX}/projects/${encodeURIComponent(projectId)}/artifacts/${encodeURIComponent(artifactId)}`;
}

export interface WorkOrderDetailProps extends ArtifactHrefOptions {
  projectId: string;
  workOrderId: string;
  detailLoader: DetailLoader;
  runsLoader: RunsLoader;
  reportsLoader: ReportsLoader;
  changesLoader: ChangesLoader;
  /** 动作插槽（派工、审批、审核、取消…）由各自的工单负责实现。 */
  actions?: ReactNode;
  /** 顶部面包屑，通常是功能链接。 */
  breadcrumb?: ReactNode;
  queryClient?: QueryClient;
  /**
   * 事件源的构造器。不传就用全局 `EventSource`；测试与不支持 SSE 的宿主
   * 必须传一个——直接 `new EventSource(...)` 在没有它的环境里会当场炸掉整页，
   * 而这是一个「有没有实时更新」的问题，不该升级成「页面打不开」。
   */
  createEventSource?: EventSourceFactory;
  /** 关掉自动拉取，测试里用。 */
  enabled?: boolean;
}

/**
 * 浏览器此刻是否在线。
 *
 * 这一页要说的「离线」是**网络断了**，不是「事件流没连上」。事件流的
 * `connected` 在 feed 建起来的那一刻就是 true——它在连上之前、在断线重连的
 * 间隙里、在根本没有 SSE 的宿主上都一样是 true，拿它当「在线」会把「断网了
 * 显示的是旧快照」这句话永远藏起来。`navigator.onLine` 与 `online`/`offline`
 * 事件才是浏览器对这个问题给出的答案。
 */
export function useOnlineStatus(): boolean {
  const [online, setOnline] = useState(() => {
    if (typeof navigator === "undefined") return true;
    return navigator.onLine !== false;
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    const up = (): void => setOnline(true);
    const down = (): void => setOnline(false);
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => {
      window.removeEventListener("online", up);
      window.removeEventListener("offline", down);
    };
  }, []);

  return online;
}

function SectionHeading({ children }: { children: ReactNode }): ReactElement {
  return <h2 className="wo-detail__heading">{children}</h2>;
}

function ListBlock({ title, items }: { title: string; items: readonly string[] }): ReactElement | null {
  if (items.length === 0) return null;
  return (
    <div className="wo-detail__list">
      <h3>{title}</h3>
      <ul>
        {items.map((item, index) => (
          <li key={`${title}-${index}`}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

/**
 * 正文面板。
 *
 * 它**不收** `selectedRun`，这是刻意的：只要它的参数里出现过「当前选中的
 * 运行」，将来就一定会有人把它接进去，而接进去之后「这条工单现在怎么样」
 * 就取决于最后一次点击。参数里没有，才不用靠自觉。
 */
function BodyPanel({ detail }: { detail: WorkOrderDetail }): ReactElement {
  const headline = progressHeadline(detail.latestProgress);
  return (
    <section data-testid="wo-body" aria-labelledby="wo-body-heading">
      <SectionHeading>
        <span id="wo-body-heading">正文</span>
      </SectionHeading>

      <div data-testid="wo-task" className="wo-detail__task">
        <h3>{detail.approvedTaskText.heading}</h3>
        <p data-testid="wo-task-goal">{detail.approvedTaskText.goal}</p>
        {detail.approvedTaskText.scope === "" ? null : (
          <p data-testid="wo-task-scope">{detail.approvedTaskText.scope}</p>
        )}
        <ListBlock title="交付物" items={detail.approvedTaskText.deliverables} />
        <ListBlock title="验收标准" items={detail.approvedTaskText.criteria} />
      </div>

      <div data-testid="wo-progress" data-present={detail.latestProgress.present ? "true" : "false"}>
        <h3>{detail.latestProgress.heading}</h3>
        <p data-testid="wo-progress-headline" data-idle={headline.idle ? "true" : "false"}>
          {headline.text}
        </p>
        {detail.latestProgress.present ? (
          <>
            <p data-testid="wo-progress-meta">
              {detail.latestProgress.stageLabel}
              {detail.latestProgress.reportedAtLocal === null
                ? ""
                : ` · ${detail.latestProgress.reportedAtLocal}`}
              {detail.latestProgress.runId === null ? "" : ` · 来自运行 ${detail.latestProgress.runId}`}
            </p>
            {detail.latestProgress.stale ? (
              <p data-testid="wo-progress-stale" className="wo-detail__note">
                {STALE_NOTE}
              </p>
            ) : null}
            <ListBlock title="已完成" items={detail.latestProgress.completed} />
            {detail.latestProgress.inProgress === null ? null : (
              <p data-testid="wo-progress-doing">正在做：{detail.latestProgress.inProgress}</p>
            )}
            {detail.latestProgress.nextStep === null ? null : (
              <p data-testid="wo-progress-next">下一步：{detail.latestProgress.nextStep}</p>
            )}
            <ListBlock title="受阻" items={detail.latestProgress.blockers} />
          </>
        ) : null}
      </div>

      <div data-testid="wo-closure" data-present={detail.closure.present ? "true" : "false"}>
        <h3>{detail.closure.heading}</h3>
        {detail.closure.present ? (
          <>
            <p data-testid="wo-closure-decision">{detail.closure.decisionLabel}</p>
            <p data-testid="wo-closure-meta">
              {detail.closure.outcome === null
                ? "没有结论"
                : (CLOSURE_OUTCOME_LABELS[detail.closure.outcome] ?? detail.closure.outcome)}
              {detail.closure.reviewer === null ? "" : ` · 审核人 ${detail.closure.reviewer}`}
              {detail.closure.decidedAt === null ? "" : ` · ${formatLocal(detail.closure.decidedAt)}`}
            </p>
            {detail.closure.reviewReason === null ? null : (
              <p data-testid="wo-closure-reason">{detail.closure.reviewReason}</p>
            )}
            {detail.closure.noCodeReason === null ? null : (
              <p data-testid="wo-closure-no-code">这次没有改动代码：{detail.closure.noCodeReason}</p>
            )}
            <ListBlock title="未关闭问题" items={detail.closure.openIssues} />
            <ListBlock title="缺项" items={detail.closure.missing} />
          </>
        ) : (
          <p data-testid="wo-closure-note">{detail.closure.note === "" ? NO_CLOSURE_TEXT : detail.closure.note}</p>
        )}
      </div>

      <details data-testid="wo-markdown" className="wo-detail__markdown">
        <summary>完整正文（Markdown）</summary>
        <pre>{detail.bodyMarkdown}</pre>
      </details>
    </section>
  );
}

/** 一条运行在清单里的一行。 */
function RunRow({
  run,
  selected,
  onSelect,
}: {
  run: RunRecord;
  selected: boolean;
  onSelect: (runId: string) => void;
}): ReactElement {
  const facts = describeRunFacts(run);
  const outcome = describeRunOutcome(run);
  return (
    <li data-testid="wo-run" data-run-id={run.runId} data-selected={selected ? "true" : "false"} data-tone={outcome.tone}>
      <button type="button" onClick={() => onSelect(run.runId)} aria-pressed={selected}>
        第 {run.attempt} 次尝试
      </button>
      <span data-testid="wo-run-outcome">{outcome.label}</span>
      {outcome.detail === null ? null : <span data-testid="wo-run-detail"> · {outcome.detail}</span>}
      <dl data-testid="wo-run-facts">
        <dt>队列</dt>
        <dd>{facts.queue}</dd>
        <dt>活动</dt>
        <dd>{facts.activity}</dd>
        <dt>报告</dt>
        <dd>{facts.report}</dd>
      </dl>
      {run.instanceName === null ? null : (
        <p data-testid="wo-run-instance">实例 {run.instanceName}</p>
      )}
    </li>
  );
}

export function WorkOrderDetailRoute(props: WorkOrderDetailProps): ReactElement {
  const {
    projectId,
    workOrderId,
    detailLoader,
    runsLoader,
    reportsLoader,
    changesLoader,
    actions,
    breadcrumb,
    artifactHref = defaultArtifactHref,
    createEventSource,
    enabled = true,
  } = props;

  const detailQuery = useQuery({
    queryKey: [...WORK_ORDER_DETAIL_QUERY_KEY, projectId, workOrderId],
    queryFn: detailLoader,
    enabled,
  });
  const runsQuery = useQuery({
    queryKey: [...WORK_ORDER_RUNS_QUERY_KEY, projectId, workOrderId],
    queryFn: runsLoader,
    enabled,
  });

  /** 选中哪一次运行**只影响证据面板**，见文件头第一条规则。 */
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const runs = runsQuery.data?.runs ?? [];
  const effectiveRunId = selectedRunId ?? runs[0]?.runId ?? null;

  const reportsQuery = useQuery({
    queryKey: [...RUN_REPORTS_QUERY_KEY, projectId, effectiveRunId],
    queryFn: async () => (effectiveRunId === null ? null : reportsLoader(effectiveRunId)),
    enabled: enabled && effectiveRunId !== null,
  });
  const changesQuery = useQuery({
    queryKey: [...RUN_CHANGES_QUERY_KEY, projectId, effectiveRunId],
    queryFn: async () => (effectiveRunId === null ? null : changesLoader(effectiveRunId)),
    enabled: enabled && effectiveRunId !== null,
  });

  const invalidate: InvalidateResource = useMemo(
    () => (context) => {
      const client = props.queryClient;
      if (client === undefined) return;
      void client.invalidateQueries({ queryKey: [...WORK_ORDER_DETAIL_QUERY_KEY, projectId, workOrderId] });
      void client.invalidateQueries({ queryKey: [...WORK_ORDER_RUNS_QUERY_KEY, projectId, workOrderId] });
      // 证据跟着选中的那次运行走。事件里的 `resourceId` 是运行 id 时精确刷那一次；
      // 其它资源（工单版本、结单）会改变选择集合本身，所以整组刷。
      const runId = context.event?.type.startsWith("run.") === true ? context.event.resourceId : null;
      if (runId !== null) {
        void client.invalidateQueries({ queryKey: [...RUN_REPORTS_QUERY_KEY, projectId, runId] });
        void client.invalidateQueries({ queryKey: [...RUN_CHANGES_QUERY_KEY, projectId, runId] });
      } else {
        void client.invalidateQueries({ queryKey: RUN_REPORTS_QUERY_KEY });
        void client.invalidateQueries({ queryKey: RUN_CHANGES_QUERY_KEY });
      }
    },
    [props.queryClient, projectId, workOrderId],
  );

  const online = useOnlineStatus();

  // 事件流只负责「有变化就刷新」。它连没连上不改变这一页要说的话，见 `useOnlineStatus`。
  useProjectEvents(projectId, detailQuery.data?.eventHighWatermark, invalidate, {
    enabled,
    ...(createEventSource === undefined ? {} : { createEventSource }),
  });

  if (detailQuery.isPending) {
    return (
      <main data-testid="wo-detail" data-state="loading">
        <p>正在读取工单…</p>
      </main>
    );
  }
  if (detailQuery.isError) {
    const failure = classifyDetailFailure(detailQuery.error);
    return (
      <main data-testid="wo-detail" data-state="error" data-kind={failure.kind}>
        <p data-testid="wo-detail-error">{failure.message}</p>
        {failure.retryable ? (
          <button type="button" onClick={() => void detailQuery.refetch()}>
            重试
          </button>
        ) : null}
      </main>
    );
  }

  const detail = detailQuery.data;

  return (
    <main data-testid="wo-detail" data-state="ready" data-work-order={detail.key}>
      {breadcrumb === undefined ? null : <nav data-testid="wo-breadcrumb">{breadcrumb}</nav>}

      <header>
        <h1 data-testid="wo-title">
          {detail.key} {detail.title}
        </h1>
        <p data-testid="wo-meta">
          {detail.type} · {detail.state}
          {detail.publishedRevision === null ? "" : ` · 批准修订 ${detail.publishedRevision}`}
        </p>
        {actions === undefined ? null : <div data-testid="wo-actions">{actions}</div>}
      </header>

      {online ? null : (
        <p data-testid="wo-offline" role="status">
          {offlineNotice(detail.latestProgress.reportedAt).text}
        </p>
      )}

      <BodyPanel detail={detail} />

      <section data-testid="wo-history" aria-labelledby="wo-history-heading">
        <SectionHeading>
          <span id="wo-history-heading">历史运行</span>
        </SectionHeading>
        {runsQuery.isPending ? <p>正在读取运行历史…</p> : null}
        {runsQuery.isError ? <p data-testid="wo-runs-error">运行历史没取到，稍后重试。</p> : null}
        {runsQuery.isSuccess && runs.length === 0 ? <p data-testid="wo-runs-empty">{NO_RUNS_TEXT}</p> : null}
        {runs.length === 0 ? null : (
          <ol data-testid="wo-run-list">
            {runs.slice(0, MAX_RENDERED_RUNS).map((run) => (
              <RunRow
                key={run.runId}
                run={run}
                selected={run.runId === effectiveRunId}
                onSelect={setSelectedRunId}
              />
            ))}
          </ol>
        )}
        {runs.length > MAX_RENDERED_RUNS ? (
          <p data-testid="wo-runs-truncated">只显示最近 {MAX_RENDERED_RUNS} 次运行。</p>
        ) : null}
      </section>

      <section data-testid="wo-evidence" data-run-id={effectiveRunId ?? "none"}>
        <SectionHeading>
          <span id="wo-evidence-heading">这一次的痕迹</span>
        </SectionHeading>

        <div data-testid="wo-reports">
          <h3>进度报告</h3>
          {effectiveRunId === null ? (
            <p>{NO_RUNS_TEXT}</p>
          ) : reportsQuery.isPending ? (
            <p>正在读取报告…</p>
          ) : (reportsQuery.data?.reports.length ?? 0) === 0 ? (
            <p data-testid="wo-reports-empty">{NO_REPORTS_TEXT}</p>
          ) : (
            <ol data-testid="wo-report-list">
              {(reportsQuery.data?.reports ?? []).slice(0, MAX_RENDERED_REPORTS).map((report) => (
                <li key={report.reportId} data-testid="wo-report" data-idle={reportIsIdle(report) ? "true" : "false"}>
                  <p data-testid="wo-report-time">
                    {`#${report.ordinal} · ${formatLocal(report.recordedAt)} · ${
                      PROGRESS_STAGE_LABELS[report.stage] ?? report.stage
                    }`}
                  </p>
                  <p data-testid="wo-report-summary">{reportSummary(report)}</p>
                  {report.nextStep === null ? null : <p data-testid="wo-report-next">下一步：{report.nextStep}</p>}
                  {report.redacted ? (
                    <p data-testid="wo-report-redacted" className="wo-detail__note">
                      这条报告里有被裁剪掉的内容。
                    </p>
                  ) : null}
                </li>
              ))}
            </ol>
          )}
        </div>

        <div data-testid="wo-changes">
          <h3>文件变更</h3>
          {effectiveRunId === null ? (
            <p>{NO_RUNS_TEXT}</p>
          ) : changesQuery.isPending ? (
            <p>正在读取变更清单…</p>
          ) : (changesQuery.data?.changes.length ?? 0) === 0 ? (
            <p data-testid="wo-changes-empty">{NO_CHANGES_TEXT}</p>
          ) : (
            <>
              <p data-testid="wo-changes-tally">{changeTally(changesQuery.data?.changes ?? [])}</p>
              <ul data-testid="wo-change-list">
                {(changesQuery.data?.changes ?? []).slice(0, MAX_RENDERED_CHANGES).map((change, index) => (
                  <li key={`${change.status}-${change.path}-${index}`} data-testid="wo-change" data-letter={normaliseLetter(change.status)}>
                    <code>{normaliseLetter(change.status)}</code> <span>{describeChange(change)}</span>
                    {change.from === undefined || change.from === null ? null : (
                      <span data-testid="wo-change-from">（原路径 {change.from}）</span>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>

        <div data-testid="wo-artifacts">
          <h3>证据</h3>
          {detail.closure.artifacts.length === 0 ? (
            <p data-testid="wo-artifacts-empty">这次结单没有附带制品。</p>
          ) : (
            <ul>
              {detail.closure.artifacts.map((artifact) => (
                <li key={artifact.id} data-testid="wo-artifact">
                  <a href={artifactHref(detail.projectId, artifact.id)}>{artifact.kind}</a>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
    </main>
  );
}

/* ================================================================== */
/* 路由                                                                */
/* ================================================================== */

export interface WorkOrderDetailRouteDeps {
  path?: string;
  projectId: string;
  workOrderId: string;
  loaders: {
    detail: DetailLoader;
    runs: RunsLoader;
    reports: ReportsLoader;
    changes: ChangesLoader;
  };
  actions?: ReactNode;
  breadcrumb?: ReactNode;
  queryClient?: QueryClient;
  artifactHref?: (projectId: string, artifactId: string) => string;
  createEventSource?: EventSourceFactory;
}

export function createWorkOrderDetailRoute(deps: WorkOrderDetailRouteDeps): ShellRoute {
  return {
    path: deps.path ?? "/work-orders/:workOrderId",
    element: (
      <WorkOrderDetailRoute
        projectId={deps.projectId}
        workOrderId={deps.workOrderId}
        detailLoader={deps.loaders.detail}
        runsLoader={deps.loaders.runs}
        reportsLoader={deps.loaders.reports}
        changesLoader={deps.loaders.changes}
        {...(deps.actions === undefined ? {} : { actions: deps.actions })}
        {...(deps.breadcrumb === undefined ? {} : { breadcrumb: deps.breadcrumb })}
        {...(deps.queryClient === undefined ? {} : { queryClient: deps.queryClient })}
        {...(deps.artifactHref === undefined ? {} : { artifactHref: deps.artifactHref })}
        {...(deps.createEventSource === undefined ? {} : { createEventSource: deps.createEventSource })}
      />
    ),
  };
}
