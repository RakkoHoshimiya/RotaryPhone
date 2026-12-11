/**
 * The work-order board: every order in a project, grouped by what it is doing.
 *
 * Three rules shape this module.
 *
 * 1. **The URL is the filter.** Every filter lives in the query string, so a
 *    board someone assembled ("受阻的开发单，功能 FEAT-003") can be sent to
 *    another person as a link. Component state that the URL does not know about
 *    is a board that cannot be shared, and the first thing anyone does with a
 *    board is share it.
 *
 * 2. **Grouping is presentation; the server does the filtering.** The board asks
 *    the API for a filtered page and then buckets those rows by state. Bucketing
 *    locally is fine; *filtering* locally would quietly disagree with the counts
 *    the API reports and with whatever the next page contains.
 *
 * 3. **A state is words, not a colour.** `queued`, `running`, `waiting_input`
 *    and `review` each carry their own visible label and their own group heading.
 *    A coloured dot is unreadable for a third of the people who will use this,
 *    and "waiting for you" is not the same message as "in progress".
 *
 * Changing state is deliberately not on the board. Dragging a card between
 * columns is a two-second gesture and an irreversible transition; the first
 * version makes people use an explicit action on the order itself (RP-W10).
 */
import { useCallback, useMemo, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import { Link } from "react-router-dom";
import { useQuery, type QueryClient } from "@tanstack/react-query";

import {
  ApiRequestError,
  DEFAULT_BASE_PREFIX,
  isApiRequestError,
  toDisplayMessage,
  toStaticMessage,
} from "../lib/http.ts";
import type { ShellRoute } from "../shell.tsx";

/** The eleven states of a work order, in board order. */
export const WORK_ORDER_STATES = [
  "draft",
  "ready",
  "queued",
  "running",
  "waiting_input",
  "canceling",
  "review",
  "blocked",
  "failed",
  "done",
  "canceled",
] as const;
export type WorkOrderState = (typeof WORK_ORDER_STATES)[number];

export const BOARD_STATE_LABELS: Readonly<Record<WorkOrderState, string>> = {
  draft: "草稿",
  ready: "已就绪",
  queued: "排队中",
  running: "运行中",
  waiting_input: "等待输入",
  canceling: "取消中",
  review: "待审核",
  blocked: "受阻",
  failed: "失败",
  done: "已完成",
  canceled: "已取消",
};

/** Short marks for a card, distinct for every state a person must tell apart. */
export const STATE_MARKS: Readonly<Record<WorkOrderState, string>> = {
  draft: "草稿",
  ready: "就绪",
  queued: "已排入队列",
  running: "执行中",
  waiting_input: "等你回答",
  canceling: "正在取消",
  review: "等你审核",
  blocked: "受阻",
  failed: "失败",
  done: "完成",
  canceled: "取消",
};

/**
 * Column order. Live work first, then things needing a human, then the archive.
 *
 * `done` and `canceled` both exist as columns rather than one "finished" bin:
 * "we did it" and "we gave up" are different facts, and folding them makes
 * throughput impossible to read off the board.
 */
export const BOARD_COLUMNS: ReadonlyArray<{ key: string; title: string; states: readonly WorkOrderState[] }> = [
  { key: "backlog", title: "待开始", states: ["draft", "ready"] },
  { key: "queue", title: "排队中", states: ["queued"] },
  { key: "active", title: "运行中", states: ["running"] },
  { key: "attention", title: "需要你", states: ["waiting_input", "review"] },
  { key: "stuck", title: "受阻与失败", states: ["blocked", "failed", "canceling"] },
  { key: "closed", title: "已完成", states: ["done", "canceled"] },
];

export const WORK_ORDER_TYPES = ["design", "development", "test", "acceptance"] as const;
export type WorkOrderType = (typeof WORK_ORDER_TYPES)[number];

export const TYPE_LABELS: Readonly<Record<WorkOrderType, string>> = {
  design: "需求设计单",
  development: "开发单",
  test: "测试单",
  acceptance: "验收单",
};

export const BOARD_PAGE_SIZE = 50;
export const MAX_FILTER_ITEMS = 20;

export interface BoardCard {
  readonly id: string;
  readonly key: string;
  readonly number: number;
  readonly title: string;
  readonly type: WorkOrderType | null;
  readonly state: WorkOrderState;
  readonly featureId: string | null;
  readonly featureKey: string | null;
  readonly ownerId: string | null;
  readonly prerequisites: number;
  readonly blocking: number;
}

export interface BoardPage {
  readonly orders: readonly BoardCard[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly eventWatermark: string | null;
}

export interface BoardQuery {
  readonly states: readonly WorkOrderState[];
  readonly types: readonly WorkOrderType[];
  readonly featureId: string | null;
  /** Client-side only: the API filters orders, not features. */
  readonly milestoneId: string | null;
  readonly cursor: string | null;
  readonly limit: number;
}

export type BoardLoader = (query: BoardQuery) => Promise<BoardPage>;

export const BOARD_QUERY_KEY = ["work-orders", "board"] as const;

export function isWorkOrderState(value: unknown): value is WorkOrderState {
  return typeof value === "string" && (WORK_ORDER_STATES as readonly string[]).includes(value);
}

export function isWorkOrderType(value: unknown): value is WorkOrderType {
  return typeof value === "string" && (WORK_ORDER_TYPES as readonly string[]).includes(value);
}

/**
 * Read filters from the URL.
 *
 * Unknown values are dropped rather than rejected: a link with a typo should
 * open the board, not an error page. The catch is that a typo looks like "no
 * filter", so `parseBoardQuery` reports what it ignored and the header says so.
 */
export function parseBoardQuery(search: string): { query: BoardQuery; ignored: string[] } {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const ignored: string[] = [];

  const states: WorkOrderState[] = [];
  for (const raw of (params.get("states") ?? "").split(",")) {
    const value = raw.trim();
    if (value === "") continue;
    if (isWorkOrderState(value)) {
      if (!states.includes(value)) states.push(value);
    } else {
      ignored.push(value);
    }
  }

  const types: WorkOrderType[] = [];
  for (const raw of (params.get("types") ?? "").split(",")) {
    const value = raw.trim();
    if (value === "") continue;
    if (isWorkOrderType(value)) {
      if (!types.includes(value)) types.push(value);
    } else {
      ignored.push(value);
    }
  }

  const featureId = emptyToNull(params.get("feature"));
  const milestoneId = emptyToNull(params.get("milestone"));
  const cursor = emptyToNull(params.get("cursor"));
  const parsedLimit = Number.parseInt(params.get("limit") ?? "", 10);
  const limit =
    Number.isInteger(parsedLimit) && parsedLimit > 0 && parsedLimit <= 200 ? parsedLimit : BOARD_PAGE_SIZE;

  return {
    query: {
      states: states.slice(0, MAX_FILTER_ITEMS),
      types: types.slice(0, MAX_FILTER_ITEMS),
      featureId,
      milestoneId,
      cursor,
      limit,
    },
    ignored,
  };
}

function emptyToNull(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/** The inverse: a query object back to a shareable string. Omits defaults. */
export function boardSearch(query: BoardQuery): string {
  const params = new URLSearchParams();
  if (query.states.length > 0) params.set("states", query.states.join(","));
  if (query.types.length > 0) params.set("types", query.types.join(","));
  if (query.featureId !== null) params.set("feature", query.featureId);
  if (query.milestoneId !== null) params.set("milestone", query.milestoneId);
  if (query.cursor !== null) params.set("cursor", query.cursor);
  if (query.limit !== BOARD_PAGE_SIZE) params.set("limit", String(query.limit));
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
}

/** Toggle one value in a filter list, keeping the canonical order. */
export function toggleFilter<T extends string>(current: readonly T[], value: T, order: readonly T[]): T[] {
  const next = current.includes(value) ? current.filter((item) => item !== value) : [...current, value];
  return order.filter((item) => next.includes(item));
}

/**
 * Group cards into columns.
 *
 * A card whose state we do not recognise is kept, in an extra column, rather
 * than dropped: a state added by a newer server should look like "we do not know
 * this yet", not like a vanished work order.
 */
export function groupCards(
  cards: readonly BoardCard[],
): Array<{ key: string; title: string; cards: BoardCard[]; unknownStates: string[] }> {
  const columns = BOARD_COLUMNS.map((column) => ({
    key: column.key,
    title: column.title,
    cards: [] as BoardCard[],
    unknownStates: [] as string[],
  }));
  const byState = new Map<string, string>();
  for (const column of BOARD_COLUMNS) {
    for (const state of column.states) byState.set(state, column.key);
  }
  const leftovers = new Map<string, BoardCard[]>();

  for (const card of cards) {
    const key = byState.get(card.state);
    if (key === undefined) {
      const bucket = leftovers.get(card.state) ?? [];
      bucket.push(card);
      leftovers.set(card.state, bucket);
      continue;
    }
    const column = columns.find((entry) => entry.key === key);
    if (column) column.cards.push(card);
  }

  for (const [state, bucket] of [...leftovers.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    columns.push({
      key: `unknown-${state}`,
      title: `未知状态：${state}`,
      cards: bucket,
      unknownStates: [state],
    });
  }
  return columns;
}

/** Normalise one row; a malformed row is skipped rather than rendered as blanks. */
export function normalizeBoardPage(raw: unknown): BoardPage {
  if (typeof raw !== "object" || raw === null) {
    throw new TypeError("work-order board response must be an object");
  }
  const record = raw as Record<string, unknown>;
  const rows = Array.isArray(record.workOrders) ? record.workOrders : [];
  const orders: BoardCard[] = [];

  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const entry = row as Record<string, unknown>;
    if (typeof entry.id !== "string" || entry.id === "") continue;
    const state = isWorkOrderState(entry.state) ? entry.state : String(entry.state ?? "unknown");
    orders.push({
      id: entry.id,
      key: typeof entry.key === "string" && entry.key !== "" ? entry.key : String(entry.number ?? entry.id),
      number: typeof entry.number === "number" ? entry.number : 0,
      title: typeof entry.title === "string" && entry.title !== "" ? entry.title : "（无标题）",
      type: isWorkOrderType(entry.type) ? entry.type : null,
      state: state as WorkOrderState,
      featureId: typeof entry.featureId === "string" ? entry.featureId : null,
      featureKey: typeof entry.featureKey === "string" ? entry.featureKey : null,
      ownerId: typeof entry.ownerId === "string" ? entry.ownerId : null,
      prerequisites: typeof entry.prerequisites === "number" ? entry.prerequisites : 0,
      blocking: typeof entry.blocking === "number" ? entry.blocking : 0,
    });
  }

  return {
    orders,
    nextCursor: typeof record.nextCursor === "string" && record.nextCursor !== "" ? record.nextCursor : null,
    hasMore: record.hasMore === true,
    eventWatermark: typeof record.eventWatermark === "string" ? record.eventWatermark : null,
  };
}

export interface BoardLoaderOptions {
  projectId: string;
  basePrefix?: string;
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  getAccessToken?: () => string | null | undefined;
}

/**
 * The default loader: `GET /api/v1/projects/{id}/work-orders?states=&types=…`.
 *
 * The milestone filter is not sent: `work_orders` has no milestone of its own,
 * it inherits the feature's. Sending a parameter the server ignores would make
 * the filter look applied when it is not.
 */
export function createBoardLoader(options: BoardLoaderOptions): BoardLoader {
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  return async (query) => {
    const params = new URLSearchParams({ limit: String(query.limit) });
    if (query.states.length > 0) params.set("states", query.states.join(","));
    if (query.types.length > 0) params.set("types", query.types.join(","));
    if (query.featureId !== null) params.set("featureId", query.featureId);
    if (query.cursor !== null) params.set("cursor", query.cursor);

    const headers: Record<string, string> = { accept: "application/json" };
    const token = options.getAccessToken?.();
    if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;

    const url = `${basePrefix}/projects/${encodeURIComponent(options.projectId)}/work-orders?${params.toString()}`;
    const response = await fetchImpl(url, { method: "GET", headers, credentials: "same-origin" });
    const requestId = response.headers.get("x-request-id");
    const text = await response.text();
    let body: unknown;
    try {
      body = text.trim() === "" ? undefined : JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (!response.ok) {
      const record = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
      const kind =
        response.status === 401
          ? "unauthenticated"
          : response.status === 403
            ? "forbidden"
            : response.status >= 500
              ? "server"
              : "unknown";
      throw new ApiRequestError({
        code: typeof record.code === "string" ? (record.code as never) : "INTERNAL",
        status: response.status,
        kind,
        message: typeof record.message === "string" && record.message !== "" ? record.message : toStaticMessage(kind),
        requestId: typeof record.requestId === "string" ? record.requestId : requestId,
        retryable: response.status >= 500,
      });
    }
    return normalizeBoardPage(body);
  };
}

/** Where one work order lives. Stable id only. */
export function workOrderPath(workOrderId: string): string {
  return `/work-orders/${encodeURIComponent(workOrderId)}`;
}

export type BoardPanel = "loading" | "error" | "empty" | "filtered-empty" | "board";

export interface BoardFailure {
  readonly message: string;
  readonly kind: "offline" | "forbidden" | "signed-out" | "server" | "unknown";
  readonly retryable: boolean;
}

/** Distinguish "nothing here" from "we could not ask". */
export function classifyBoardFailure(error: unknown): BoardFailure {
  if (!isApiRequestError(error)) {
    return { message: toDisplayMessage(error), kind: "unknown", retryable: false };
  }
  if (error.kind === "network" || error.kind === "timeout") {
    return {
      message:
        error.kind === "timeout"
          ? "请求超时，看板没能取到数据。请检查网络后重试。"
          : "网络不可达，看板没能取到数据。请检查网络后重试。",
      kind: "offline",
      retryable: true,
    };
  }
  if (error.code === "FORBIDDEN" || error.kind === "forbidden") {
    return { message: "你的项目角色看不到这些工单。", kind: "forbidden", retryable: false };
  }
  if (error.code === "UNAUTHENTICATED" || error.kind === "unauthenticated") {
    return { message: "登录状态已失效，请重新登录。", kind: "signed-out", retryable: false };
  }
  if (error.kind === "server" || error.status >= 500) {
    return { message: "服务暂时不可用，看板数据没取到。稍后重试。", kind: "server", retryable: true };
  }
  return { message: toDisplayMessage(error), kind: "unknown", retryable: error.retryable };
}

export function isFiltered(query: BoardQuery): boolean {
  return query.states.length > 0 || query.types.length > 0 || query.featureId !== null || query.milestoneId !== null;
}

export interface BoardOption {
  readonly id: string;
  readonly label: string;
  /** Set for features so the milestone filter can be applied locally. */
  readonly milestoneId?: string | null;
}

export interface WorkOrderBoardProps {
  query: BoardQuery;
  loader: BoardLoader;
  /** Called with the next query when a filter changes; the caller owns the URL. */
  onQueryChange?: (query: BoardQuery) => void;
  onOpen?: (card: BoardCard) => void;
  features?: readonly BoardOption[];
  milestones?: readonly BoardOption[];
  queryClient?: QueryClient;
  /** Skip the request, e.g. while the project is still loading. */
  enabled?: boolean;
  /**
   * Filter values the caller had to drop while reading the URL.
   *
   * The board cannot work this out for itself: by the time it holds a
   * `BoardQuery` the unknown values are already gone, so re-deriving them from
   * the query would always report "nothing ignored" — the one case where the
   * reader most needs to be told.
   */
  ignoredParams?: readonly string[];
}

const COLUMN_DOM_IDS = (key: string) => `board-column-${key}`;

/**
 * Roving focus across a grid of cards.
 *
 * One tab stop for the whole board. Arrows move between cards, between columns
 * and back again; Enter opens the focused order. Fifty tabbable cards is a
 * keyboard trap, and a board is exactly the surface where someone wants to walk
 * a column quickly.
 */
function useBoardFocus() {
  const columns = useRef<Map<string, BoardCard[]>>(new Map());
  const nodes = useRef<Map<string, HTMLAnchorElement>>(new Map());
  const [focusKey, setFocusKey] = useState<{ column: string; index: number } | null>(null);

  const register = useCallback((column: string, index: number, card: BoardCard) => {
    return (node: HTMLAnchorElement | null) => {
      const list = columns.current.get(column) ?? [];
      if (!columns.current.has(column)) columns.current.set(column, list);
      list[index] = card;
      if (node === null) nodes.current.delete(`${column}:${index}`);
      else nodes.current.set(`${column}:${index}`, node);
    };
  }, []);

  const move = useCallback((column: string, index: number, direction: "up" | "down" | "left" | "right") => {
    const order = [...columns.current.keys()];
    const here = order.indexOf(column);
    const rows = columns.current.get(column) ?? [];
    let nextColumn = column;
    let nextIndex = index;

    if (direction === "up") nextIndex = Math.max(0, index - 1);
    if (direction === "down") nextIndex = Math.min(rows.length - 1, index + 1);
    if (direction === "left" || direction === "right") {
      const step = direction === "left" ? -1 : 1;
      for (let cursor = here + step; cursor >= 0 && cursor < order.length; cursor += step) {
        const candidate = order[cursor];
        if (candidate === undefined) continue;
        const candidateRows = columns.current.get(candidate) ?? [];
        if (candidateRows.length === 0) continue;
        nextColumn = candidate;
        nextIndex = Math.min(index, candidateRows.length - 1);
        break;
      }
    }

    const node = nodes.current.get(`${nextColumn}:${nextIndex}`);
    if (node === undefined) return;
    setFocusKey({ column: nextColumn, index: nextIndex });
    node.focus();
  }, []);

  return { register, move, focusKey, setFocusKey };
}

export function WorkOrderBoard({
  query,
  loader,
  onQueryChange,
  onOpen,
  features = [],
  milestones = [],
  queryClient,
  enabled = true,
  ignoredParams = [],
}: WorkOrderBoardProps): ReactElement {
  const { data, error, isLoading, refetch } = useQuery({
    queryKey: [...BOARD_QUERY_KEY, query],
    queryFn: () => loader(query),
    enabled,
    retry: false,
    staleTime: 0,
  });

  const focus = useBoardFocus();

  // The milestone filter is applied here because the API has no milestone on a
  // work order; the feature carries it. Applied *after* the server filter, so
  // the two never disagree about what was excluded why.
  const milestoneFeatures = useMemo(() => {
    if (query.milestoneId === null) return null;
    const ids = new Set(features.filter((feature) => feature.milestoneId === query.milestoneId).map((feature) => feature.id));
    return ids;
  }, [features, query.milestoneId]);

  const cards = useMemo(() => {
    const rows = data?.orders ?? [];
    if (milestoneFeatures === null) return [...rows];
    return rows.filter((card) => card.featureId !== null && milestoneFeatures.has(card.featureId));
  }, [data, milestoneFeatures]);

  const columns = useMemo(() => groupCards(cards), [cards]);
  // The single tab stop belongs to the first column that actually has cards.
  // Picking the first column by position means a board whose "待开始" column is
  // empty has no tab stop at all and cannot be entered from the keyboard.
  const entryColumn = useMemo(() => columns.find((column) => column.cards.length > 0)?.key ?? null, [columns]);

  const change = (patch: Partial<BoardQuery>) => {
    onQueryChange?.({ ...query, ...patch, cursor: null });
  };

  let panel: BoardPanel = "board";
  if (isLoading) panel = "loading";
  else if (error !== null && error !== undefined) panel = "error";
  else if (cards.length === 0) panel = isFiltered(query) ? "filtered-empty" : "empty";

  const failure = error === null || error === undefined ? null : classifyBoardFailure(error);

  return (
    <section className="board" aria-labelledby="board-heading" data-testid="board">
      <header className="board-header">
        <h2 id="board-heading">工单看板</h2>
        <p className="board-counts" data-testid="board-counts">
          共 {cards.length} 张工单
          {data?.hasMore === true ? "（还有更多页）" : ""}
        </p>
      </header>

      <div className="board-filters" data-testid="board-filters">
        <fieldset className="board-filter">
          <legend>状态</legend>
          {WORK_ORDER_STATES.map((state) => (
            <label key={state} className="board-filter-option">
              <input
                type="checkbox"
                name="states"
                value={state}
                checked={query.states.includes(state)}
                onChange={() => {
                  change({ states: toggleFilter(query.states, state, WORK_ORDER_STATES) });
                }}
              />
              <span>{BOARD_STATE_LABELS[state]}</span>
            </label>
          ))}
        </fieldset>

        <fieldset className="board-filter">
          <legend>类型</legend>
          {WORK_ORDER_TYPES.map((type) => (
            <label key={type} className="board-filter-option">
              <input
                type="checkbox"
                name="types"
                value={type}
                checked={query.types.includes(type)}
                onChange={() => {
                  change({ types: toggleFilter(query.types, type, WORK_ORDER_TYPES) });
                }}
              />
              <span>{TYPE_LABELS[type]}</span>
            </label>
          ))}
        </fieldset>

        {features.length === 0 ? null : (
          <div className="board-filter">
            <label htmlFor="board-feature">功能</label>
            <select
              id="board-feature"
              value={query.featureId ?? ""}
              onChange={(event) => {
                change({ featureId: event.target.value === "" ? null : event.target.value });
              }}
            >
              <option value="">全部功能</option>
              {features.map((feature) => (
                <option key={feature.id} value={feature.id}>
                  {feature.label}
                </option>
              ))}
            </select>
          </div>
        )}

        {milestones.length === 0 ? null : (
          <div className="board-filter">
            <label htmlFor="board-milestone">里程碑</label>
            <select
              id="board-milestone"
              value={query.milestoneId ?? ""}
              onChange={(event) => {
                change({ milestoneId: event.target.value === "" ? null : event.target.value });
              }}
            >
              <option value="">全部里程碑</option>
              {milestones.map((milestone) => (
                <option key={milestone.id} value={milestone.id}>
                  {milestone.label}
                </option>
              ))}
            </select>
          </div>
        )}

        {isFiltered(query) ? (
          <button
            type="button"
            className="board-clear"
            data-testid="board-clear"
            onClick={() => {
              change({ states: [], types: [], featureId: null, milestoneId: null });
            }}
          >
            清除筛选
          </button>
        ) : null}
      </div>

      {ignoredParams.length === 0 ? null : (
        <p className="board-ignored" data-testid="board-ignored" role="status">
          这个链接里有无法识别的筛选值，已忽略：{ignoredParams.join("、")}
        </p>
      )}

      {panel === "loading" ? (
        <p className="board-panel" data-testid="board-loading" role="status">
          正在载入工单…
        </p>
      ) : null}

      {panel === "error" && failure !== null ? (
        <div className="board-panel" data-testid="board-error" role="alert">
          <p>{failure.message}</p>
          {failure.retryable ? (
            <button
              type="button"
              data-testid="board-retry"
              onClick={() => {
                void refetch();
                void queryClient?.invalidateQueries({ queryKey: BOARD_QUERY_KEY });
              }}
            >
              重试
            </button>
          ) : null}
        </div>
      ) : null}

      {panel === "empty" ? (
        <p className="board-panel" data-testid="board-empty" role="status">
          这个项目还没有工单。工单从功能的需求与实施方案批准后起草。
        </p>
      ) : null}

      {panel === "filtered-empty" ? (
        <div className="board-panel" data-testid="board-filtered-empty" role="status">
          <p>当前筛选条件下没有工单。</p>
          <button
            type="button"
            data-testid="board-clear-empty"
            onClick={() => {
              change({ states: [], types: [], featureId: null, milestoneId: null });
            }}
          >
            清除筛选
          </button>
        </div>
      ) : null}

      {panel === "board" ? (
        <div className="board-columns" data-testid="board-columns">
          {columns.map((column) => (
            <section
              key={column.key}
              className="board-column"
              id={COLUMN_DOM_IDS(column.key)}
              aria-labelledby={`board-column-title-${column.key}`}
              data-testid={`board-column-${column.key}`}
            >
              <h3 id={`board-column-title-${column.key}`}>
                {column.title}
                <span className="board-column-count">{column.cards.length}</span>
              </h3>
              {column.cards.length === 0 ? (
                <p className="board-column-empty">这一列没有工单</p>
              ) : (
                <ul className="board-cards">
                  {column.cards.map((card, index) => {
                    const focused =
                      focus.focusKey === null
                        ? index === 0 && column.key === entryColumn
                        : focus.focusKey.column === column.key && focus.focusKey.index === index;
                    return (
                      <li key={card.id}>
                        <Link
                          ref={focus.register(column.key, index, card)}
                          to={workOrderPath(card.id)}
                          className="board-card"
                          data-testid={`board-card-${card.id}`}
                          data-state={card.state}
                          tabIndex={focused ? 0 : -1}
                          onFocus={() => {
                            focus.setFocusKey({ column: column.key, index });
                          }}
                          onClick={(event) => {
                            if (onOpen === undefined) return;
                            event.preventDefault();
                            onOpen(card);
                          }}
                          onKeyDown={(event: KeyboardEvent<HTMLAnchorElement>) => {
                            const handled = handleCardKey(event, column.key, index, focus.move, card, onOpen);
                            if (handled) event.preventDefault();
                          }}
                        >
                          <span className="board-card-key">{card.key}</span>
                          <span className="board-card-title">{card.title}</span>
                          <span className="board-card-meta">
                            <span className={`board-card-state board-state-${card.state}`} data-testid={`board-state-${card.id}`}>
                              {STATE_MARKS[card.state] ?? card.state}
                            </span>
                            {card.type === null ? null : <span className="board-card-type">{TYPE_LABELS[card.type]}</span>}
                            {card.featureKey === null ? null : <span className="board-card-feature">{card.featureKey}</span>}
                          </span>
                          {card.blocking > 0 ? (
                            <span className="board-card-blocking" data-testid={`board-blocking-${card.id}`}>
                              还有 {card.blocking} 个前置未完成
                            </span>
                          ) : null}
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              )}
              {column.unknownStates.length === 0 ? null : (
                <p className="board-column-note">这些状态是当前界面还不认识的，请升级页面。</p>
              )}
            </section>
          ))}
        </div>
      ) : null}
    </section>
  );
}

function handleCardKey(
  event: KeyboardEvent<HTMLAnchorElement>,
  column: string,
  index: number,
  move: (column: string, index: number, direction: "up" | "down" | "left" | "right") => void,
  card: BoardCard,
  onOpen?: (card: BoardCard) => void,
): boolean {
  switch (event.key) {
    case "ArrowDown":
      move(column, index, "down");
      return true;
    case "ArrowUp":
      move(column, index, "up");
      return true;
    case "ArrowRight":
      move(column, index, "right");
      return true;
    case "ArrowLeft":
      move(column, index, "left");
      return true;
    case "Enter":
      if (onOpen === undefined) return false;
      onOpen(card);
      return true;
    default:
      return false;
  }
}

export function createBoardRoute(deps: {
  path?: string;
  query: BoardQuery;
  loader: BoardLoader;
  onQueryChange?: (query: BoardQuery) => void;
  onOpen?: (card: BoardCard) => void;
  features?: readonly BoardOption[];
  milestones?: readonly BoardOption[];
}): ShellRoute {
  const { path = "/work-orders", ...rest } = deps;
  return { path, label: "工单看板", order: 7, element: <WorkOrderBoard {...rest} /> };
}
