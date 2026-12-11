/**
 * The landing list: every project the caller can see, and nothing else.
 *
 * Two rules drive the shape of this module:
 *
 * 1. **The list *is* the authorization result.** The API builds it from
 *    `project_members` for the calling principal (RP-F12), so this component
 *    never filters anything out. It renders what it was given.
 * 2. **"No projects" and "not allowed" are different screens.** A 403 rendered
 *    as an empty list is the classic way an access problem gets mistaken for a
 *    new-account problem, and the user then goes looking for a "create" button
 *    that would also fail. They get separate, distinguishable panels.
 *
 * Navigation is by stable project id, never by name or slug: a rename must not
 * break a bookmark, and slugs are display metadata.
 */
import { useCallback, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useInfiniteQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";

import {
  ApiRequestError,
  DEFAULT_BASE_PREFIX,
  isApiRequestError,
  toDisplayMessage,
  toStaticMessage,
} from "../lib/http.ts";
import type { ShellRoute } from "../shell.tsx";

/** One row, reduced to what the list shows. Extra JSON fields are ignored. */
export interface VisibleProject {
  id: string;
  name: string;
  slug: string | null;
  role: string | null;
}

export interface ProjectListPage {
  projects: VisibleProject[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface ProjectListQuery {
  cursor: string | null;
  limit: number;
}

export type ProjectListLoader = (input: ProjectListQuery) => Promise<ProjectListPage>;

export const DEFAULT_PAGE_SIZE = 20;
export const PROJECT_LIST_QUERY_KEY = ["projects", "list"] as const;

/** Fixed order so the same role always reads the same way. */
export const ROLE_LABELS: Readonly<Record<string, string>> = {
  owner: "负责人",
  admin: "管理员",
  author: "作者",
  viewer: "读者",
};

export function roleLabel(role: string | null): string {
  if (role === null || role === "") return "无角色";
  return ROLE_LABELS[role] ?? role;
}

/** Where a project is entered. Stable id only. */
export function projectPath(projectId: string): string {
  return `/projects/${encodeURIComponent(projectId)}`;
}

/**
 * Normalises one page of JSON. A malformed row is dropped rather than rendered
 * as "undefined": a half-broken list still tells the truth about what exists.
 */
export function normalizePage(raw: unknown): ProjectListPage {
  if (typeof raw !== "object" || raw === null) {
    throw new TypeError("project list response must be an object");
  }
  const record = raw as Record<string, unknown>;
  const rows = Array.isArray(record.projects) ? record.projects : [];
  const projects: VisibleProject[] = [];
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const entry = row as Record<string, unknown>;
    if (typeof entry.id !== "string" || entry.id === "") continue;
    projects.push({
      id: entry.id,
      name: typeof entry.name === "string" && entry.name !== "" ? entry.name : entry.id,
      slug: typeof entry.slug === "string" ? entry.slug : null,
      role: typeof entry.role === "string" ? entry.role : null,
    });
  }
  const nextCursor = typeof record.nextCursor === "string" && record.nextCursor !== "" ? record.nextCursor : null;
  return { projects, nextCursor, hasMore: record.hasMore === true && nextCursor !== null };
}

export interface ProjectListLoaderOptions {
  basePrefix?: string;
  /** Injected so tests never touch the network. */
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  getAccessToken?: () => string | null | undefined;
  limit?: number;
}

/**
 * The default loader: `GET /api/v1/projects`.
 *
 * It is deliberately not routed through `createHttpClient`, which only speaks
 * project-scoped paths — this is the one read that happens before a project is
 * chosen. Failure mapping still goes through the same `ApiRequestError`, so the
 * UI cannot tell (and must not care) which client produced it.
 */
export function createProjectListLoader(options: ProjectListLoaderOptions = {}): ProjectListLoader {
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const limit = options.limit ?? DEFAULT_PAGE_SIZE;

  return async ({ cursor, limit: requested }) => {
    // The page size belongs to the caller (it is a query parameter, and every
    // page of one infinite query must use the same size or cursors skip rows),
    // with the loader's own value as the fallback for direct calls.
    const size = Number.isInteger(requested) && requested > 0 ? requested : limit;
    const search = new URLSearchParams({ limit: String(size) });
    if (cursor !== null && cursor !== "") search.set("cursor", cursor);
    const headers: Record<string, string> = { accept: "application/json" };
    const token = options.getAccessToken?.();
    if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;

    const response = await fetchImpl(`${basePrefix}/projects?${search.toString()}`, {
      method: "GET",
      headers,
      credentials: "same-origin",
    });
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
        message:
          typeof record.message === "string" && record.message !== ""
            ? record.message
            : toStaticMessage(kind),
        requestId: typeof record.requestId === "string" ? record.requestId : requestId,
        retryable: response.status >= 500,
      });
    }
    return normalizePage(body);
  };
}

export interface ProjectListProps {
  loader: ProjectListLoader;
  queryClient?: QueryClient;
  pageSize?: number;
}

interface PanelProps {
  testId: string;
  title: string;
  detail: string;
  action?: { label: string; onClick: () => void };
}

function Panel({ testId, title, detail, action }: PanelProps) {
  return (
    <section className="project-list-panel" data-testid={testId} role="status" aria-live="polite">
      <h2>{title}</h2>
      <p>{detail}</p>
      {action === undefined ? null : (
        <button type="button" className="project-list-action" onClick={action.onClick}>
          {action.label}
        </button>
      )}
    </section>
  );
}

/**
 * Roving focus: exactly one row is tabbable at a time, arrows move between rows,
 * and Enter opens the focused one.
 *
 * The alternative — every row tabbable — makes a fifty-project list a fifty-stop
 * keyboard trap. Links keep their native activation as well, so a screen reader
 * user who activates directly is not forced through the key handler.
 */
function useRovingFocus(count: number) {
  const [activeIndex, setActiveIndex] = useState(0);
  const refs = useRef<Array<HTMLAnchorElement | null>>([]);

  const clamp = useCallback(
    (index: number) => (count === 0 ? 0 : Math.min(Math.max(index, 0), count - 1)),
    [count],
  );

  const register = useCallback((index: number) => {
    return (node: HTMLAnchorElement | null) => {
      refs.current[index] = node;
    };
  }, []);

  const focusAt = useCallback((index: number) => {
    const node = refs.current[index];
    if (node === null || node === undefined) return;
    setActiveIndex(index);
    node.focus();
  }, []);

  const onKeyDown = useCallback(
    (index: number) => (event: React.KeyboardEvent<HTMLAnchorElement>) => {
      switch (event.key) {
        case "ArrowDown":
          event.preventDefault();
          focusAt(clamp(index + 1));
          return;
        case "ArrowUp":
          event.preventDefault();
          focusAt(clamp(index - 1));
          return;
        case "Home":
          event.preventDefault();
          focusAt(0);
          return;
        case "End":
          event.preventDefault();
          focusAt(clamp(count - 1));
          return;
        default:
      }
    },
    [clamp, count, focusAt],
  );

  return { activeIndex, register, onKeyDown, focusAt };
}

export function ProjectListRoute({ loader, pageSize = DEFAULT_PAGE_SIZE }: ProjectListProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const query = useInfiniteQuery({
    queryKey: PROJECT_LIST_QUERY_KEY,
    queryFn: ({ pageParam }) => loader({ cursor: pageParam as string | null, limit: pageSize }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => (last.hasMore && last.nextCursor !== null ? last.nextCursor : undefined),
    // A 403 must be shown, not retried: retrying an authorization failure just
    // delays the only correct message.
    retry: false,
  });

  const projects = useMemo(
    () => (query.data?.pages ?? []).flatMap((page) => page.projects),
    [query.data],
  );
  const { activeIndex, register, onKeyDown, focusAt } = useRovingFocus(projects.length);

  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: PROJECT_LIST_QUERY_KEY });
  }, [queryClient]);

  if (query.isPending) {
    return <Panel testId="project-list-loading" title="正在加载项目" detail="请稍候。" />;
  }

  const error: unknown = query.error;
  if (error !== null && error !== undefined) {
    // Four failures, four screens. Collapsing them would send a signed-out user
    // to look for projects they cannot see, or a user without membership to a
    // "create project" button that would also refuse them.
    if (isApiRequestError(error) && error.kind === "unauthenticated") {
      return (
        <Panel
          testId="project-list-signed-out"
          title="登录已失效"
          detail="请重新登录后再查看项目。"
          action={{ label: "重新登录", onClick: refresh }}
        />
      );
    }
    if (isApiRequestError(error) && error.kind === "forbidden") {
      return (
        <Panel
          testId="project-list-forbidden"
          title="你没有查看项目列表的权限"
          detail="请联系平台管理员为你的账号开通项目访问。"
        />
      );
    }
    return (
      <Panel
        testId="project-list-error"
        title="项目列表加载失败"
        detail={toDisplayMessage(error)}
        action={{ label: "重试", onClick: refresh }}
      />
    );
  }

  if (projects.length === 0) {
    return (
      <Panel
        testId="project-list-empty"
        title="你还没有被加入任何项目"
        detail="被邀请为项目成员之后，项目会出现在这里。"
      />
    );
  }

  return (
    <section className="project-list" aria-labelledby="project-list-heading">
      <h2 id="project-list-heading">项目</h2>
      <p className="project-list-hint">共 {projects.length} 个可见项目，使用上下方向键移动，回车进入。</p>
      <ul className="project-list-items" role="list">
        {projects.map((project, index) => {
          const path = projectPath(project.id);
          return (
            <li key={project.id} className="project-list-item">
              <Link
                to={path}
                data-project-item={project.id}
                data-project-role={project.role ?? ""}
                className="project-list-link"
                ref={register(index)}
                tabIndex={index === activeIndex ? 0 : -1}
                onKeyDown={(event) => {
                  onKeyDown(index)(event);
                  if (event.key === "Enter") {
                    // Explicit navigation: the list must be operable without a
                    // pointer even inside a router that does not synthesise a
                    // click for the Enter key.
                    event.preventDefault();
                    void navigate(path);
                  }
                }}
                onFocus={() => focusAt(index)}
              >
                <span className="project-list-name">{project.name}</span>
                <span className="project-list-role">{roleLabel(project.role)}</span>
                <span className="project-list-enter" aria-hidden="true">
                  进入 →
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
      {query.hasNextPage ? (
        <button
          type="button"
          className="project-list-more"
          disabled={query.isFetchingNextPage}
          onClick={() => {
            void query.fetchNextPage();
          }}
        >
          {query.isFetchingNextPage ? "正在加载…" : "加载更多"}
        </button>
      ) : null}
    </section>
  );
}

/**
 * The route object, for the shell / router to mount. Exported separately so the
 * formal entry point (RP-I08) decides where it lives; this module never claims a
 * path of its own.
 */
export function createProjectListRoute(options: ProjectListProps & { path?: string; label?: string; order?: number }) {
  const { path = "/", label = "项目", order = 0, ...props } = options;
  const route: ShellRoute = {
    path,
    label,
    order,
    element: <ProjectListRoute {...props} />,
  };
  return route;
}
