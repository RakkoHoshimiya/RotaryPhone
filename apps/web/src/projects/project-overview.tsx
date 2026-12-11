/**
 * The project overview: four numbers someone can act on, and a way into the
 * screen that fixes each one.
 *
 * Three rules shape this page.
 *
 * 1. **Each count is loaded on its own.** A milestone list that fails must not
 *    turn the blocked-work-order tile into a zero. "Zero blocked" and "we could
 *    not ask" are different facts, and the second one rendered as the first is
 *    how a project gets declared healthy during an outage. Every tile carries
 *    its own state: `ok`, `failed`, or `loading`.
 *
 * 2. **The counting belongs to the read models, not to this file.** This module
 *    asks the API for collections it already knows how to answer — milestones,
 *    blocked work orders, the schedule snapshot, the document list — and reads
 *    lengths off them. Re-deriving "blocked" here from states and dependencies
 *    would be a second, drifting definition of the same word.
 *
 * 3. **Every number is a link that carries its filter.** "3 张阻塞" that lands on
 *    an unfiltered board is a number the reader has to re-find by hand. The
 *    hrefs below are the filters the target screens already parse.
 *
 * An empty project is not an error: it says so once, in a sentence, and the
 * tiles stay at zero because zero is the truth there.
 */
import { useCallback, type ReactElement } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";

import {
  ApiRequestError,
  DEFAULT_BASE_PREFIX,
  isApiRequestError,
  toDisplayMessage,
} from "../lib/http.ts";
import type { ShellRoute } from "../shell.tsx";
import {
  projectBoardPath,
  projectFeatureListPath,
  projectSchedulePath,
} from "../lib/project-paths.ts";

/* ================================================================== */
/* Vocabulary                                                           */
/* ================================================================== */

/** Where the numbers on this page come from. Each is fetched separately. */
export const OVERVIEW_SOURCES = ["milestones", "workOrders", "schedule", "documents"] as const;
export type OverviewSource = (typeof OVERVIEW_SOURCES)[number];

export const OVERVIEW_SOURCE_LABELS: Readonly<Record<OverviewSource, string>> = {
  milestones: "里程碑",
  workOrders: "工单",
  schedule: "排期",
  documents: "文档",
};

export const OVERVIEW_QUERY_KEY = ["projects", "overview"] as const;

/** One page is enough for a count; beyond it the tile says "至少 N"。 */
export const OVERVIEW_PAGE_LIMIT = 100;

/** The states a reader means by "需要处理". */
export const BLOCKED_STATES = ["blocked", "failed"] as const;

/* ================================================================== */
/* Shapes                                                               */
/* ================================================================== */

export type SourceState = "ok" | "loading" | "failed";

/** One count, with the fact of whether it is a real number. */
export interface OverviewCount {
  state: SourceState;
  /** Absent unless `state === "ok"`. Never defaulted to zero. */
  value: number | null;
  /** True when the page limit was reached, so `value` is a lower bound. */
  atLeast: boolean;
  /** Present when `state === "failed"`; the sentence the reader should see. */
  message: string | null;
}

export interface MilestoneBrief {
  id: string;
  title: string;
  targetDate: string | null;
  ownerId: string | null;
}

export interface OverviewSnapshot {
  projectId: string;
  milestones: OverviewCount;
  /** Blocked and failed work orders together. */
  blocked: OverviewCount;
  /** Work orders the plan could not place. */
  unscheduled: OverviewCount;
  /** Work orders nobody estimated: they cannot be planned at all. */
  missingEstimate: OverviewCount;
  /** Documents waiting on a review decision. */
  awaitingReview: OverviewCount;
  /** The next milestone by target date, if one has a date. */
  nextMilestone: MilestoneBrief | null;
  /** True when every source answered with nothing at all. */
  empty: boolean;
}

export interface OverviewHref {
  href: string;
  label: string;
}

/* ================================================================== */
/* Where each number leads                                              */
/* ================================================================== */

/*
 * 这些链接都必须带项目前缀。
 *
 * 项目内页面全部注册在 `/projects/{projectId}/…` 之下（见 `wiring/project-pages.tsx`），
 * 而无前缀的 `/milestones`、`/work-orders?…`、`/schedule?…`、`/documents?…`
 * 在整张路由表里根本不存在 —— 点下去只会落到 `NotFoundPage`。概况页这一屏
 * 有五块统计磁贴，其中四块是死链，而它们恰好是「从数字跳到明细」的唯一入口。
 *
 * 参数化 `projectId` 而不是让调用方自己拼：前缀的拼法只有一处定义
 * （`projectBasePath`），散落到各个页面就会再次分叉。
 */

/** 里程碑没有独立页面；它们是功能列表的一部分，跳过去看。 */
export function milestonesHref(projectId: string): string {
  return projectFeatureListPath(projectId);
}

export function blockedHref(projectId: string): string {
  // `states` is the comma list the board already understands.
  return `${projectBoardPath(projectId)}?states=${BLOCKED_STATES.join(",")}`;
}

export function unscheduledHref(projectId: string): string {
  return `${projectSchedulePath(projectId)}?focus=unplaced`;
}

export function missingEstimateHref(projectId: string): string {
  return `${projectSchedulePath(projectId)}?focus=missing-estimate`;
}

/** 待审阅的都是文档修订，落在功能详情里的文档区块；没有全局文档页。 */
export function awaitingReviewHref(projectId: string): string {
  return projectFeatureListPath(projectId);
}

export function overviewHref(
  source: "milestones" | "blocked" | "unscheduled" | "missingEstimate" | "awaitingReview",
  projectId: string,
): string {
  if (source === "milestones") return milestonesHref(projectId);
  if (source === "blocked") return blockedHref(projectId);
  if (source === "unscheduled") return unscheduledHref(projectId);
  if (source === "missingEstimate") return missingEstimateHref(projectId);
  return awaitingReviewHref(projectId);
}

/* ================================================================== */
/* Tiles                                                                */
/* ================================================================== */

export interface OverviewTile {
  key: "milestones" | "blocked" | "unscheduled" | "missingEstimate" | "awaitingReview";
  title: string;
  count: OverviewCount;
  href: string;
  /** The line under the number: what it counts, in plain words. */
  explanation: string;
}

/**
 * The tiles, in the order a reader should worry about them.
 *
 * The order is fixed rather than sorted by size: a number that moves around the
 * page is a number nobody can find twice.
 */
export function overviewTiles(snapshot: OverviewSnapshot, projectId = ""): OverviewTile[] {
  return [
    {
      key: "milestones",
      title: "里程碑",
      count: snapshot.milestones,
      href: milestonesHref(projectId),
      explanation:
        snapshot.nextMilestone === null
          ? "还没有设过目标日期的里程碑"
          : `下一个：${snapshot.nextMilestone.title}${snapshot.nextMilestone.targetDate === null ? "" : `（${snapshot.nextMilestone.targetDate}）`}`,
    },
    {
      key: "blocked",
      title: "阻塞的工单",
      count: snapshot.blocked,
      href: blockedHref(projectId),
      explanation: "处于阻塞或失败的工单，需要人处理才能继续",
    },
    {
      key: "unscheduled",
      title: "未排期",
      count: snapshot.unscheduled,
      href: unscheduledHref(projectId),
      explanation: "计划没能给出日期：可能是容量、资源或前置问题",
    },
    {
      key: "missingEstimate",
      title: "缺估算",
      count: snapshot.missingEstimate,
      href: missingEstimateHref(projectId),
      explanation: "没有人估过工时，这些工单进不了任何计划",
    },
    {
      key: "awaitingReview",
      title: "待审核",
      count: snapshot.awaitingReview,
      href: awaitingReviewHref(projectId),
      explanation: "已提交评审、还没有结论的文档修订",
    },
  ];
}

/**
 * How a tile reads. A failed source never prints a zero.
 *
 * This is the acceptance line "一个接口故障不误显示全零" made literal: the
 * number slot holds a dash and the sentence says we could not ask.
 */
export function countText(count: OverviewCount): string {
  if (count.state === "loading") return "…";
  if (count.state === "failed") return "—";
  const value = count.value ?? 0;
  return count.atLeast ? `${value}+` : String(value);
}

export function countTone(count: OverviewCount): "ok" | "empty" | "warn" | "failed" {
  if (count.state === "failed") return "failed";
  if (count.state === "loading") return "ok";
  const value = count.value ?? 0;
  if (value === 0) return "empty";
  return "warn";
}

/** The sentence a failed tile shows instead of a number. */
export function countMessage(count: OverviewCount, label: string): string | null {
  if (count.state !== "failed") return null;
  return count.message ?? `${label}暂时读不到。`;
}

/**
 * The one line at the top: is this project empty, and is the picture complete?
 *
 * "Every source said zero" is an empty project. "Some source failed" is an
 * incomplete picture, and the header says which — the two must not be confused,
 * because the first invites a new project and the second invites a retry.
 */
export function overviewSummary(snapshot: OverviewSnapshot): { text: string; tone: "empty" | "warn" | "ok" } {
  const failed = OVERVIEW_SOURCES.filter((source) => sourceFailed(snapshot, source));
  if (failed.length > 0) {
    const names = failed.map((source) => OVERVIEW_SOURCE_LABELS[source]).join("、");
    return {
      text: `${names}暂时读不到，下面显示的是不完整的数字；失败的部分显示为「—」而不是 0。`,
      tone: "warn",
    };
  }
  if (snapshot.empty) {
    return { text: "这个项目还没有里程碑、工单和文档。先建一个里程碑，或者直接建工单。", tone: "empty" };
  }
  return { text: "下面的数字来自项目的读模型；点任一数字可以带着筛选进入明细。", tone: "ok" };
}

/** Whether the source behind one tile failed. Used by the summary line. */
export function sourceFailed(snapshot: OverviewSnapshot, source: OverviewSource): boolean {
  if (source === "milestones") return snapshot.milestones.state === "failed";
  if (source === "workOrders") return snapshot.blocked.state === "failed";
  if (source === "schedule") return snapshot.unscheduled.state === "failed" || snapshot.missingEstimate.state === "failed";
  return snapshot.awaitingReview.state === "failed";
}

/* ================================================================== */
/* Failures                                                             */
/* ================================================================== */

export interface OverviewFailure {
  message: string;
  kind: "signed-out" | "forbidden" | "not-found" | "offline" | "server" | "invalid" | "unknown";
  retryable: boolean;
}

export function classifyOverviewFailure(error: unknown): OverviewFailure {
  if (!isApiRequestError(error)) {
    return { message: toDisplayMessage(error), kind: "unknown", retryable: false };
  }
  const apiError = error as ApiRequestError;
  if (apiError.kind === "unauthenticated") {
    return { message: "登录状态已失效，请重新登录。", kind: "signed-out", retryable: false };
  }
  if (apiError.kind === "forbidden") {
    return { message: "你的项目角色看不到这个项目。", kind: "forbidden", retryable: false };
  }
  if (apiError.kind === "network" || apiError.kind === "timeout") {
    return { message: "网络不可达，这一块没取到。", kind: "offline", retryable: true };
  }
  // A 404 already knows what it means, and the API already wrote the sentence
  // for it. Rewriting it here would replace "项目不存在或无权访问" with a
  // vaguer sentence that says the same thing less precisely.
  if (apiError.kind === "not-found") {
    return { message: apiError.message, kind: "not-found", retryable: false };
  }
  if (apiError.kind === "invalid") {
    return { message: apiError.message, kind: "invalid", retryable: false };
  }
  if (apiError.kind === "server" || apiError.status >= 500) {
    return { message: "服务暂时不可用，这一块没取到。", kind: "server", retryable: true };
  }
  return { message: toDisplayMessage(apiError), kind: "unknown", retryable: apiError.retryable };
}

/* ================================================================== */
/* Normalising                                                          */
/* ================================================================== */

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Reads a collection out of a response.
 *
 * Two shapes reach this page: the paged ones wrap their rows (`{workOrders}`,
 * `{milestones}`), and the unpaged ones — the document list — answer with a bare
 * array. Accepting both here keeps the counting code from caring which is which,
 * and an unreadable body reads as "no rows" rather than throwing in a page whose
 * whole job is to survive a partial outage.
 */
function arrayOf(raw: unknown, key: string): unknown[] {
  if (Array.isArray(raw)) return raw;
  const record = asRecord(raw);
  if (record === null) return [];
  const value = record[key];
  return Array.isArray(value) ? value : [];
}

function okCount(value: number, atLeast: boolean): OverviewCount {
  return { state: "ok", value, atLeast, message: null };
}

function failedCount(error: unknown): OverviewCount {
  const failure = classifyOverviewFailure(error);
  return { state: "failed", value: null, atLeast: false, message: failure.message };
}

export const LOADING_COUNT: OverviewCount = {
  state: "loading",
  value: null,
  atLeast: false,
  message: null,
};

/** Milestones, and the next one by target date (undated ones sort last). */
export function countMilestones(raw: unknown): { count: OverviewCount; next: MilestoneBrief | null } {
  const rows = arrayOf(raw, "milestones");
  const briefs: MilestoneBrief[] = [];
  for (const row of rows) {
    const record = asRecord(row);
    if (record === null) continue;
    const id = typeof record.id === "string" ? record.id : null;
    if (id === null) continue;
    briefs.push({
      id,
      title: typeof record.title === "string" ? record.title : "",
      targetDate: typeof record.targetDate === "string" && record.targetDate !== "" ? record.targetDate : null,
      ownerId: typeof record.ownerId === "string" ? record.ownerId : null,
    });
  }
  const dated = briefs.filter((item): item is MilestoneBrief & { targetDate: string } => item.targetDate !== null);
  dated.sort((left, right) => (left.targetDate < right.targetDate ? -1 : left.targetDate > right.targetDate ? 1 : 0));
  return { count: okCount(briefs.length, false), next: dated[0] ?? briefs[0] ?? null };
}

/**
 * Blocked work orders.
 *
 * The board's page object is `{workOrders, nextCursor, hasMore}`; `hasMore` is
 * what turns the number into a lower bound, so a page of 100 does not read as
 * "exactly 100".
 */
export function countWorkOrders(raw: unknown): OverviewCount {
  const rows = arrayOf(raw, "workOrders");
  const record = asRecord(raw);
  const hasMore = record !== null && record.hasMore === true;
  const blocked = rows.filter((row) => {
    const item = asRecord(row);
    if (item === null) return false;
    return typeof item.state === "string" && (BLOCKED_STATES as readonly string[]).includes(item.state);
  });
  return okCount(blocked.length, hasMore);
}

/** Unscheduled and missing-estimate counts, from the schedule snapshot. */
export function countSchedule(raw: unknown): { unscheduled: OverviewCount; missingEstimate: OverviewCount } {
  const record = asRecord(raw);
  const unscheduledIds = record !== null && Array.isArray(record.unscheduledIds) ? record.unscheduledIds : [];
  const missingIds = record !== null && Array.isArray(record.missingEstimateIds) ? record.missingEstimateIds : [];
  return {
    unscheduled: okCount(unscheduledIds.length, false),
    missingEstimate: okCount(missingIds.length, false),
  };
}

/** Documents waiting on a decision. */
export function countAwaitingReview(raw: unknown): OverviewCount {
  const rows = arrayOf(raw, "documents");
  const waiting = rows.filter((row) => {
    const item = asRecord(row);
    if (item === null) return false;
    return item.status === "in_review";
  });
  return okCount(waiting.length, false);
}

/* ================================================================== */
/* The loader                                                           */
/* ================================================================== */

export interface OverviewLoader {
  load(): Promise<OverviewSnapshot>;
}

export interface OverviewLoaderOptions {
  projectId: string;
  basePrefix?: string;
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  getAccessToken?: () => string | null | undefined;
}

async function readJson(
  url: string,
  options: {
    fetchImpl: (input: string, init: RequestInit) => Promise<Response>;
    getAccessToken?: (() => string | null | undefined) | undefined;
  },
): Promise<unknown> {
  const headers: Record<string, string> = { accept: "application/json" };
  const token = options.getAccessToken?.();
  if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;
  const response = await options.fetchImpl(url, { method: "GET", headers, credentials: "same-origin" });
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

/**
 * Loads the four sources independently.
 *
 * `Promise.allSettled` rather than `Promise.all` is the whole point: one refusal
 * must leave the other three numbers standing. A `Promise.all` here would turn a
 * permissions gap on documents into "the project has no milestones".
 */
export function createOverviewLoader(options: OverviewLoaderOptions): OverviewLoader {
  const projectId = typeof options.projectId === "string" ? options.projectId.trim() : "";
  if (projectId === "") throw new TypeError("overview loader needs a projectId");
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const base = `${basePrefix}/projects/${encodeURIComponent(projectId)}`;
  const get = (path: string): Promise<unknown> =>
    readJson(`${base}${path}`, { fetchImpl, getAccessToken: options.getAccessToken });

  return {
    async load() {
      const [milestonesResult, workOrdersResult, scheduleResult, documentsResult] = await Promise.allSettled([
        get("/milestones"),
        get(`/work-orders?limit=${OVERVIEW_PAGE_LIMIT}`),
        get(`/schedule?limit=${OVERVIEW_PAGE_LIMIT}`),
        get("/documents"),
      ]);

      const milestones =
        milestonesResult.status === "fulfilled"
          ? countMilestones(milestonesResult.value)
          : { count: failedCount(milestonesResult.reason), next: null };
      const blocked =
        workOrdersResult.status === "fulfilled" ? countWorkOrders(workOrdersResult.value) : failedCount(workOrdersResult.reason);
      const schedule =
        scheduleResult.status === "fulfilled"
          ? countSchedule(scheduleResult.value)
          : { unscheduled: failedCount(scheduleResult.reason), missingEstimate: failedCount(scheduleResult.reason) };
      const awaitingReview =
        documentsResult.status === "fulfilled" ? countAwaitingReview(documentsResult.value) : failedCount(documentsResult.reason);

      const counts = [
        milestones.count,
        blocked,
        schedule.unscheduled,
        schedule.missingEstimate,
        awaitingReview,
      ];
      const empty = counts.every((count) => count.state === "ok" && (count.value ?? 0) === 0);

      return {
        projectId,
        milestones: milestones.count,
        blocked,
        unscheduled: schedule.unscheduled,
        missingEstimate: schedule.missingEstimate,
        awaitingReview,
        nextMilestone: milestones.next,
        empty,
      };
    },
  };
}

/* ================================================================== */
/* The screen                                                           */
/* ================================================================== */

export interface ProjectOverviewProps {
  projectId: string;
  loader: OverviewLoader;
  /** Optional heading; the shell usually supplies the project name. */
  title?: string;
}

export interface ProjectOverviewRouteProps extends ProjectOverviewProps {
  path?: string;
  label?: string;
  order?: number;
}

export function ProjectOverview(props: ProjectOverviewProps): ReactElement {
  const { projectId, loader } = props;
  const query = useQuery({
    queryKey: [...OVERVIEW_QUERY_KEY, projectId],
    queryFn: () => loader.load(),
    staleTime: 30_000,
  });

  const reload = useCallback(() => {
    void query.refetch();
  }, [query]);

  if (query.isPending) {
    return (
      <section className="project-overview" data-testid="project-overview">
        <p data-testid="overview-loading">正在读取项目概况…</p>
      </section>
    );
  }

  if (query.isError || query.data === undefined) {
    const failure = classifyOverviewFailure(query.error);
    return (
      <section className="project-overview" data-testid="project-overview">
        <p role="alert" data-testid="overview-error">
          {failure.message}
        </p>
        {failure.retryable ? (
          <button type="button" onClick={reload}>
            重试
          </button>
        ) : null}
      </section>
    );
  }

  const snapshot = query.data;
  const summary = overviewSummary(snapshot);
  const tiles = overviewTiles(snapshot, props.projectId);

  return (
    <section className="project-overview" data-testid="project-overview">
      <header>
        <h1>{props.title ?? "项目概况"}</h1>
        <p data-testid="overview-summary" data-tone={summary.tone}>
          {summary.text}
        </p>
      </header>

      <ul className="overview-tiles" data-testid="overview-tiles">
        {tiles.map((tile) => {
          const message = countMessage(tile.count, tile.title);
          return (
            <li key={tile.key} data-testid={`overview-tile-${tile.key}`} data-tone={countTone(tile.count)}>
              <h2>{tile.title}</h2>
              <Link to={tile.href} data-testid={`overview-link-${tile.key}`}>
                <span className="overview-count" data-testid={`overview-count-${tile.key}`}>
                  {countText(tile.count)}
                </span>
              </Link>
              {message === null ? (
                <p data-testid={`overview-note-${tile.key}`}>{tile.explanation}</p>
              ) : (
                <p role="alert" data-testid={`overview-note-${tile.key}`}>
                  {message}
                </p>
              )}
            </li>
          );
        })}
      </ul>

      {OVERVIEW_SOURCES.some((source) => sourceFailed(snapshot, source)) ? (
        <button type="button" onClick={reload} data-testid="overview-retry">
          重试
        </button>
      ) : null}
    </section>
  );
}

export function createProjectOverviewRoute(options: ProjectOverviewRouteProps): ShellRoute {
  return {
    path: options.path ?? "/projects/:projectId/overview",
    label: options.label ?? "项目概况",
    ...(options.order === undefined ? {} : { order: options.order }),
    element: <ProjectOverview projectId={options.projectId} loader={options.loader} {...(options.title === undefined ? {} : { title: options.title })} />,
  };
}

/** Convenience for tests and shells: the tiles for a snapshot, in order. */
export function tileKeys(snapshot: OverviewSnapshot): OverviewTile["key"][] {
  return overviewTiles(snapshot).map((tile) => tile.key);
}

/** How many sources answered: what a caller needs to say "the picture is whole". */
export function answeredSources(snapshot: OverviewSnapshot): number {
  return OVERVIEW_SOURCES.filter((source) => !sourceFailed(snapshot, source)).length;
}
