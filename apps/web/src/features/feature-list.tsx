/**
 * The feature list: every feature in a project, filtered by keyword, owner and
 * milestone.
 *
 * Four rules shape this screen.
 *
 * 1. **The URL is the filter.** `q`, `owner`, `milestone` and `cursor` all live
 *    in the query string, so "测试相关的、alice 负责的、第一期里的功能" is a link
 *    someone can paste into a review. Filters held only in component state are
 *    filters that cannot be shared, and the first thing anyone does with a
 *    filtered list is send it to someone else.
 *
 * 2. **A filter change resets the cursor, always.** The cursor is a keyset
 *    position (`number > cursor`) valid only for the filter that produced it.
 *    Reusing it under a different filter either skips rows or repeats them, and
 *    the symptom is "one feature vanished from the list" — the hardest kind of
 *    bug to report. `change()` therefore clears `cursor` on *every* patch, and
 *    clearing is not something a caller can opt out of.
 *
 * 3. **Filtering is the server's job.** The keyword is matched by the API with
 *    `ILIKE` over title and key (RP-D08), including its `%`/`_` escaping. Doing
 *    it here would disagree with the counts on the next page and with the
 *    milestone filter's own `none` semantics.
 *
 * 4. **"No features yet" and "nothing matched" are different screens.** The
 *    first tells a new project owner to create a feature; the second tells
 *    someone their filter is too narrow and offers to clear it. Rendering both
 *    as an empty list is how people conclude the product is broken.
 */
import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { Link } from "react-router-dom";
import { useInfiniteQuery, type QueryClient } from "@tanstack/react-query";

import { ApiRequestError, DEFAULT_BASE_PREFIX, isApiRequestError, toDisplayMessage,
  toStaticMessage,
} from "../lib/http.ts";
import type { ShellRoute } from "../shell.tsx";

/** One row, reduced to what the list shows. Unknown JSON fields are ignored. */
export interface FeatureListRow {
  id: string;
  /** `FEAT-042`. Immutable, assigned under the project row lock. */
  key: string;
  number: number;
  title: string;
  summary: string;
  ownerId: string;
  milestoneId: string | null;
  version: number;
}

export interface FeatureListPage {
  features: readonly FeatureListRow[];
  nextCursor: string | null;
  hasMore: boolean;
  /** Highest event seq when the page was read; lets an SSE hook resume cleanly. */
  eventWatermark: string | null;
}

export interface FeatureListQuery {
  /** Keyword matched against title and key. Empty string means "no keyword". */
  q: string;
  ownerId: string | null;
  /** `null` = any, `"none"` = only unassigned, otherwise a milestone id. */
  milestoneId: string | null;
  cursor: string | null;
  limit: number;
}

export type FeatureListLoader = (query: FeatureListQuery) => Promise<FeatureListPage>;

export interface FeatureListOption {
  id: string;
  label: string;
}

export const FEATURE_LIST_PAGE_SIZE = 20;
/** Longest keyword accepted; longer is a paste, not a search. */
export const MAX_SEARCH_LENGTH = 200;
/** How many ignored URL values to report before summarising the rest. */
export const MAX_IGNORED_NOTICES = 3;

export const FEATURE_LIST_QUERY_KEY = ["features", "list"] as const;

/** The milestone value that selects features with no milestone. */
export const NO_MILESTONE = "none";

/** Where a feature is opened. Stable id only — a rename must not break a link. */
export function featurePath(featureId: string): string {
  return `/features/${encodeURIComponent(featureId)}`;
}

function emptyToNull(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Reads the filter out of a query string.
 *
 * Unknown or malformed values are dropped rather than rejected: a pasted link
 * with a stale milestone id should still open the list. Because a dropped value
 * looks exactly like "no filter", the caller is told what was dropped and the
 * header shows it — silence would make a typo look like an empty result.
 */
export function parseFeatureListQuery(search: string): { query: FeatureListQuery; ignored: string[] } {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const ignored: string[] = [];

  let q = (params.get("q") ?? "").trim();
  if (q.length > MAX_SEARCH_LENGTH) {
    // Truncated rather than rejected: the user pasted a paragraph, the useful
    // part of which is still the beginning of it.
    q = q.slice(0, MAX_SEARCH_LENGTH);
  }

  const ownerId = emptyToNull(params.get("owner"));
  const milestoneRaw = emptyToNull(params.get("milestone"));
  const milestoneId = milestoneRaw === null ? null : milestoneRaw === NO_MILESTONE ? NO_MILESTONE : milestoneRaw;

  const parsedLimit = Number.parseInt(params.get("limit") ?? "", 10);
  const limit =
    Number.isInteger(parsedLimit) && parsedLimit > 0 && parsedLimit <= 100
      ? parsedLimit
      : FEATURE_LIST_PAGE_SIZE;

  const cursor = emptyToNull(params.get("cursor"));

  // Report parameters this screen does not use, so a shared link with extra
  // filters (`?state=open`) is not silently applied as "nothing".
  for (const key of params.keys()) {
    if (!["q", "owner", "milestone", "cursor", "limit"].includes(key)) {
      if (!ignored.includes(key)) ignored.push(key);
    }
  }

  return { query: { q, ownerId, milestoneId, cursor, limit }, ignored };
}

/** The inverse: a query object back to a shareable string, omitting defaults. */
export function featureListSearch(query: FeatureListQuery): string {
  const params = new URLSearchParams();
  if (query.q !== "") params.set("q", query.q);
  if (query.ownerId !== null) params.set("owner", query.ownerId);
  if (query.milestoneId !== null) params.set("milestone", query.milestoneId);
  if (query.cursor !== null) params.set("cursor", query.cursor);
  if (query.limit !== FEATURE_LIST_PAGE_SIZE) params.set("limit", String(query.limit));
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
}

/**
 * Whether anything narrows the list.
 *
 * The cursor is deliberately not part of this: paging through an unfiltered list
 * is still an unfiltered list, and using it here would show "no results for your
 * filter" to someone who simply reached the end.
 */
export function isFeatureListFiltered(query: FeatureListQuery): boolean {
  return query.q !== "" || query.ownerId !== null || query.milestoneId !== null;
}

const EMPTY_QUERY: FeatureListQuery = {
  q: "",
  ownerId: null,
  milestoneId: null,
  cursor: null,
  limit: FEATURE_LIST_PAGE_SIZE,
};

/**
 * A filter change, whatever it is, invalidates the cursor.
 *
 * The one exception is a caller that names a cursor explicitly: paging is not a
 * filter change, and the next page's cursor must survive the patch that carries
 * it. Anything else — including an empty patch — clears it.
 */
export function withFilterPatch(query: FeatureListQuery, patch: Partial<FeatureListQuery>): FeatureListQuery {
  const next = { ...query, ...patch, cursor: patch.cursor === undefined ? null : patch.cursor };
  // Trimming here keeps `" alice"` and `"alice"` from producing two different
  // URLs for the same filter.
  next.q = next.q.trim();
  if (next.ownerId === "") next.ownerId = null;
  if (next.milestoneId === "") next.milestoneId = null;
  return next;
}

export function clearFeatureListFilters(query: FeatureListQuery): FeatureListQuery {
  return { ...EMPTY_QUERY, limit: query.limit };
}

/**
 * Normalises one page of JSON.
 *
 * A row without an id is dropped rather than rendered as `undefined`: a
 * half-broken page should still tell the truth about the rows it does have.
 */
export function normalizeFeatureListPage(raw: unknown): FeatureListPage {
  if (typeof raw !== "object" || raw === null) {
    throw new TypeError("feature list response must be an object");
  }
  const record = raw as Record<string, unknown>;
  const rows = Array.isArray(record.features) ? record.features : [];
  const features: FeatureListRow[] = [];
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const entry = row as Record<string, unknown>;
    if (typeof entry.id !== "string" || entry.id === "") continue;
    const key = typeof entry.key === "string" && entry.key !== "" ? entry.key : entry.id;
    const number = typeof entry.number === "number" && Number.isFinite(entry.number) ? entry.number : 0;
    features.push({
      id: entry.id,
      key,
      number,
      title: typeof entry.title === "string" && entry.title !== "" ? entry.title : key,
      summary: typeof entry.summary === "string" ? entry.summary : "",
      ownerId: typeof entry.ownerId === "string" ? entry.ownerId : "",
      milestoneId: typeof entry.milestoneId === "string" && entry.milestoneId !== "" ? entry.milestoneId : null,
      version: typeof entry.version === "number" && Number.isFinite(entry.version) ? entry.version : 0,
    });
  }
  const nextCursor = emptyToNull(typeof record.nextCursor === "string" ? record.nextCursor : null);
  return {
    features,
    nextCursor,
    hasMore: record.hasMore === true && nextCursor !== null,
    eventWatermark: typeof record.eventWatermark === "string" && record.eventWatermark !== "" ? record.eventWatermark : null,
  };
}

export interface FeatureListLoaderOptions {
  /** The project the list belongs to. Required: features are project-scoped. */
  projectId: string;
  basePrefix?: string;
  /** Injected so tests never touch the network. */
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  getAccessToken?: () => string | null | undefined;
  limit?: number;
}

/**
 * The default loader: `GET /api/v1/projects/{projectId}/features?…`.
 *
 * Built on plain `fetch` rather than `createHttpClient` so the query string is
 * assembled here, next to the parser that produced it — the two must agree on
 * `milestone=none` and on which parameters are omitted, and splitting them
 * across two modules is how they drift apart.
 */
export function createFeatureListLoader(options: FeatureListLoaderOptions): FeatureListLoader {
  const projectId = typeof options.projectId === "string" ? options.projectId.trim() : "";
  if (projectId === "") throw new TypeError("feature list loader needs a projectId");
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const defaultLimit = options.limit ?? FEATURE_LIST_PAGE_SIZE;

  return async (query) => {
    // Every page of one infinite query must use the same size, or the keyset
    // cursor skips rows; the caller's size therefore wins and the loader's is
    // only the fallback.
    const size = Number.isInteger(query.limit) && query.limit > 0 ? query.limit : defaultLimit;
    const search = new URLSearchParams({ limit: String(size) });
    if (query.q !== "") search.set("q", query.q);
    if (query.ownerId !== null) search.set("ownerId", query.ownerId);
    if (query.milestoneId !== null) search.set("milestoneId", query.milestoneId);
    if (query.cursor !== null) search.set("cursor", query.cursor);

    const headers: Record<string, string> = { accept: "application/json" };
    const token = options.getAccessToken?.();
    if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;

    const response = await fetchImpl(
      `${basePrefix}/projects/${encodeURIComponent(projectId)}/features?${search.toString()}`,
      { method: "GET", headers, credentials: "same-origin" },
    );
    const headerRequestId = response.headers.get("x-request-id");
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
    return normalizeFeatureListPage(body);
  };
}

export interface FeatureListFailure {
  message: string;
  kind: "signed-out" | "forbidden" | "offline" | "server" | "invalid" | "unknown";
  retryable: boolean;
}

export function classifyFeatureListFailure(error: unknown): FeatureListFailure {
  if (!isApiRequestError(error)) {
    return { message: toDisplayMessage(error), kind: "unknown", retryable: false };
  }
  if (error.kind === "unauthenticated") {
    return { message: "登录状态已失效，请重新登录。", kind: "signed-out", retryable: false };
  }
  if (error.kind === "forbidden") {
    return { message: "你的项目角色看不到功能列表。", kind: "forbidden", retryable: false };
  }
  if (error.kind === "network" || error.kind === "timeout") {
    return {
      message:
        error.kind === "timeout"
          ? "请求超时，功能列表没取到。请检查网络后重试。"
          : "网络不可达，功能列表没取到。请检查网络后重试。",
      kind: "offline",
      retryable: true,
    };
  }
  if (error.kind === "invalid") {
    // A 422 means the filter itself was refused (a malformed milestone id, say).
    // Showing it verbatim is the only way the user learns to fix the link.
    return { message: error.message, kind: "invalid", retryable: false };
  }
  if (error.kind === "server" || error.status >= 500) {
    return { message: "服务暂时不可用，功能列表没取到。稍后重试。", kind: "server", retryable: true };
  }
  return { message: toDisplayMessage(error), kind: "unknown", retryable: error.retryable };
}

export interface FeatureListProps {
  query: FeatureListQuery;
  loader: FeatureListLoader;
  /** Called with the next query when a filter changes; the caller owns the URL. */
  onQueryChange?: (query: FeatureListQuery) => void;
  /** Owner choices for the picker. Empty renders no picker rather than a dead one. */
  owners?: readonly FeatureListOption[];
  milestones?: readonly FeatureListOption[];
  queryClient?: QueryClient;
  /** Skip the request, e.g. while the project is still loading. */
  enabled?: boolean;
  /** URL values the caller had to ignore while parsing, reported to the user. */
  ignoredParams?: readonly string[];
  /** Override where a row navigates; defaults to `featurePath`. */
  toPath?: (feature: FeatureListRow) => string;
}

type Panel = "list" | "loading" | "error" | "empty" | "filtered-empty";

function Notice({ children, testId }: { children: unknown; testId: string }) {
  return (
    <p className="feature-list-notice" data-testid={testId} role="status" aria-live="polite">
      {children as ReactElement | string}
    </p>
  );
}

export function FeatureListRoute({
  query,
  loader,
  onQueryChange,
  owners = [],
  milestones = [],
  queryClient,
  enabled = true,
  ignoredParams = [],
  toPath = (feature) => featurePath(feature.id),
}: FeatureListProps): ReactElement {
  // The keyword lives in a local draft so typing does not fire one request per
  // keystroke; submitting (or clicking 搜索) moves it into the URL.
  const [draft, setDraft] = useState(query.q);
  const searchRef = useRef<HTMLInputElement | null>(null);

  // Back/forward or an external link changes `q` under us; the box must follow,
  // otherwise it shows a keyword the results do not reflect.
  useEffect(() => {
    setDraft(query.q);
  }, [query.q]);

  const data = useInfiniteQuery({
    queryKey: [...FEATURE_LIST_QUERY_KEY, query],
    queryFn: ({ pageParam }) => loader({ ...query, cursor: pageParam as string | null }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => (last.hasMore && last.nextCursor !== null ? last.nextCursor : undefined),
    enabled,
    // A 403 retried is just a slower 403; the message is already correct.
    retry: false,
  });

  const features = useMemo(() => (data.data?.pages ?? []).flatMap((page) => page.features), [data.data]);
  const filtered = isFeatureListFiltered(query);

  const change = (patch: Partial<FeatureListQuery>) => {
    onQueryChange?.(withFilterPatch(query, patch));
  };

  const submitKeyword = () => {
    const next = draft.trim().slice(0, MAX_SEARCH_LENGTH);
    if (next === query.q) return;
    change({ q: next });
  };

  let panel: Panel = "list";
  if (data.isPending) panel = "loading";
  else if (data.error !== null && data.error !== undefined) panel = "error";
  else if (features.length === 0) panel = filtered ? "filtered-empty" : "empty";

  const failure = data.error === null || data.error === undefined ? null : classifyFeatureListFailure(data.error);
  const ownerLabel = (id: string) => owners.find((option) => option.id === id)?.label ?? id;
  // The filter value `none` and the row value `null` both mean "not scheduled",
  // and both must read the same way — otherwise a filtered list shows the raw
  // sentinel `none` in its own condition summary.
  const milestoneLabel = (id: string | null) => {
    if (id === null || id === NO_MILESTONE) return "未排期";
    return milestones.find((option) => option.id === id)?.label ?? id;
  };

  return (
    <section className="feature-list" aria-labelledby="feature-list-heading" data-testid="feature-list">
      <header className="feature-list-header">
        <h2 id="feature-list-heading">功能</h2>
        <p className="feature-list-counts" data-testid="feature-list-counts">
          {panel === "list" ? `共 ${features.length} 个功能` : null}
          {panel === "list" && data.data?.pages[0]?.hasMore === true ? "（还有更多页）" : null}
        </p>
      </header>

      <form
        className="feature-list-filters"
        data-testid="feature-list-filters"
        onSubmit={(event) => {
          event.preventDefault();
          submitKeyword();
        }}
        role="search"
      >
        <label className="feature-list-field">
          <span>关键字</span>
          <input
            ref={searchRef}
            type="search"
            name="q"
            value={draft}
            maxLength={MAX_SEARCH_LENGTH}
            placeholder="标题或 FEAT 编号"
            data-testid="feature-search"
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && draft !== "") {
                event.preventDefault();
                setDraft("");
                if (query.q !== "") change({ q: "" });
              }
            }}
          />
        </label>
        <button type="submit" data-testid="feature-search-submit">
          搜索
        </button>

        {owners.length === 0 ? null : (
          <label className="feature-list-field">
            <span>负责人</span>
            <select
              name="owner"
              value={query.ownerId ?? ""}
              data-testid="feature-owner"
              onChange={(event) => change({ ownerId: event.target.value === "" ? null : event.target.value })}
            >
              <option value="">全部</option>
              {owners.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        )}

        {milestones.length === 0 ? null : (
          <label className="feature-list-field">
            <span>里程碑</span>
            <select
              name="milestone"
              value={query.milestoneId ?? ""}
              data-testid="feature-milestone"
              onChange={(event) => change({ milestoneId: event.target.value === "" ? null : event.target.value })}
            >
              <option value="">全部</option>
              <option value={NO_MILESTONE}>未排期</option>
              {milestones.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        )}

        {filtered ? (
          <button
            type="button"
            data-testid="feature-clear-filters"
            onClick={() => onQueryChange?.(clearFeatureListFilters(query))}
          >
            清除筛选
          </button>
        ) : null}
      </form>

      {ignoredParams.length === 0 ? null : (
        <Notice testId="feature-list-ignored">
          {`已忽略无法识别的筛选：${ignoredParams.slice(0, MAX_IGNORED_NOTICES).join("、")}${
            ignoredParams.length > MAX_IGNORED_NOTICES ? " 等" : ""
          }`}
        </Notice>
      )}

      {panel === "loading" ? (
        <Notice testId="feature-list-loading">正在加载功能…</Notice>
      ) : null}

      {panel === "error" && failure !== null ? (
        <section className="feature-list-panel" data-testid="feature-list-error" role="alert">
          <h3>{failure.kind === "signed-out" ? "登录已失效" : "功能列表加载失败"}</h3>
          <p>{failure.message}</p>
          {failure.retryable ? (
            <button type="button" onClick={() => void data.refetch()} data-testid="feature-list-retry">
              重试
            </button>
          ) : null}
        </section>
      ) : null}

      {panel === "empty" ? (
        <section className="feature-list-panel" data-testid="feature-list-empty" role="status">
          <h3>这个项目还没有功能</h3>
          <p>先建立第一个功能，再给它拆工单和排期。</p>
        </section>
      ) : null}

      {panel === "filtered-empty" ? (
        <section className="feature-list-panel" data-testid="feature-list-filtered-empty" role="status">
          <h3>没有符合筛选条件的功能</h3>
          <p>
            当前条件：
            {[
              query.q === "" ? null : `关键字「${query.q}」`,
              query.ownerId === null ? null : `负责人 ${ownerLabel(query.ownerId)}`,
              query.milestoneId === null ? null : `里程碑 ${milestoneLabel(query.milestoneId)}`,
            ]
              .filter((part): part is string => part !== null)
              .join("、")}
          </p>
          <button
            type="button"
            onClick={() => onQueryChange?.(clearFeatureListFilters(query))}
            data-testid="feature-list-clear-from-empty"
          >
            清除筛选
          </button>
        </section>
      ) : null}

      {panel === "list" ? (
        <>
          <ul className="feature-list-items" role="list">
            {features.map((feature) => (
              <li key={feature.id} className="feature-list-item" data-feature-id={feature.id}>
                <Link to={toPath(feature)} className="feature-list-link" data-testid={`feature-link-${feature.id}`}>
                  <span className="feature-list-key">{feature.key}</span>
                  <span className="feature-list-title">{feature.title}</span>
                  <span className="feature-list-owner">{ownerLabel(feature.ownerId)}</span>
                  <span className="feature-list-milestone">{milestoneLabel(feature.milestoneId)}</span>
                </Link>
                {feature.summary === "" ? null : <p className="feature-list-summary">{feature.summary}</p>}
              </li>
            ))}
          </ul>
          {data.hasNextPage ? (
            <button
              type="button"
              className="feature-list-more"
              data-testid="feature-list-more"
              disabled={data.isFetchingNextPage}
              onClick={() => {
                void data.fetchNextPage();
              }}
            >
              {data.isFetchingNextPage ? "正在加载…" : "加载更多"}
            </button>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

/**
 * The route object, for the shell to mount. Exported separately so the wiring
 * ticket (RP-I08) decides where it lives; this module never claims a path for
 * itself beyond the default.
 */
export function createFeatureListRoute(
  options: Omit<FeatureListProps, "query"> &
    Partial<Pick<FeatureListProps, "query">> & {
      path?: string;
      label?: string;
      order?: number;
    },
): ShellRoute {
  const { path = "/features", label = "功能", order = 2, ...props } = options;
  return { path, label, order, element: <FeatureListRoute query={props.query ?? EMPTY_QUERY} {...props} /> };
}
