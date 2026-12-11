/**
 * One feature, seen whole: what was agreed (requirement), how it was decided to
 * build it (plan), when it is planned for, which work orders carry it, and
 * everything else that has been signed off — plus empty slots for the sections
 * that other modules own.
 *
 * Five rules shape this page.
 *
 * 1. **The page is a container, not an implementation.** The implementation
 *    card, the schedule, the work-order list and the document reader all belong
 *    to other tickets. Each arrives as a *slot*: a caller-supplied element, or
 *    nothing at all. When a slot is absent the section still renders with an
 *    honest empty state, because "this build does not include the schedule
 *    panel" and "this feature has no schedule" must not look the same.
 *
 * 2. **Only approved content is ever linked.** The API hands back the revision
 *    pointer that was signed (`approved_rev`), and this module turns that into
 *    links carrying `?rev=N`. A document's `status` may already be `draft` again
 *    after a newer edit; a reader is still shown the *approved* revision, and is
 *    never offered a route into the working copy.
 *
 * 3. **A reader and a contributor see different affordances on the same data.**
 *    A reader sees `已批准 v2`. A contributor additionally sees `有更新的草稿`
 *    when the document has moved on since approval, because that is the person
 *    who can act on it. The rule is expressed as `canSeeDrafts`, one boolean,
 *    so no caller can accidentally hand a reader a draft hint by forgetting a
 *    flag.
 *
 * 4. **Missing plan is a first-class state, not an error.** The requirement and
 *    the empty plan state sit side by side; that combination *is* "this feature
 *    has been written down but not designed yet", which is the most common
 *    state early in a project.
 *
 * 5. **Switching sections keeps the keyboard where it was.** The section nav is
 *    a roving tablist; changing section moves focus to the newly selected tab
 *    and then to the panel, so a keyboard or screen-reader user is never dropped
 *    back at the top of the document after every switch.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useQuery, type QueryClient } from "@tanstack/react-query";

import { ApiRequestError, DEFAULT_BASE_PREFIX, isApiRequestError, toDisplayMessage,
  toStaticMessage,
} from "../lib/http.ts";
import type { ShellRoute } from "../shell.tsx";

/** Where a signed piece of text lives, pinned to the bytes that were signed. */
export interface FeatureDocumentRef {
  documentId: string;
  /** `requirement`, `plan`, `acceptance_report`, … */
  kind: string;
  title: string;
  /** The revision that carries the approval. */
  revision: number;
  sha256: string;
  /** The document's status *now*; may already be `draft` again. */
  status: string;
}

export interface FeatureIdentity {
  id: string;
  /** `FEAT-042`. Immutable, assigned under the project row lock. */
  key: string;
  number: number;
  title: string;
  summary: string;
  ownerId: string;
  milestoneId: string | null;
  parentId: string | null;
  version: number;
}

export interface FeatureDetail {
  feature: FeatureIdentity;
  /** `null` until something of that kind has been approved. */
  requirement: FeatureDocumentRef | null;
  plan: FeatureDocumentRef | null;
  acceptanceReport: FeatureDocumentRef | null;
  /** Every approved document of the feature, whatever its kind. */
  approvedDocuments: readonly FeatureDocumentRef[];
  parent: { id: string; key: string; title: string } | null;
  children: readonly { id: string; key: string; title: string }[];
  /** Highest event seq when the page was read; lets an SSE hook resume cleanly. */
  eventWatermark: string | null;
}

export type FeatureSectionKey = "documents" | "implementation" | "schedule" | "work-orders";

/** Fixed order, so the same page always reads the same way. */
export const FEATURE_SECTION_ORDER: readonly FeatureSectionKey[] = [
  "documents",
  "implementation",
  "schedule",
  "work-orders",
];

export const FEATURE_SECTION_TITLES: Readonly<Record<FeatureSectionKey, string>> = {
  documents: "证据与文档",
  implementation: "实现概览",
  schedule: "排期",
  "work-orders": "工单",
};

/** Human names for the document kinds the API returns. Unknown kinds fall back to the raw value. */
export const DOCUMENT_KIND_LABELS: Readonly<Record<string, string>> = {
  requirement: "需求说明",
  plan: "实施方案",
  acceptance_report: "验收报告",
  design: "设计说明",
};

export const FEATURE_DETAIL_QUERY_KEY = ["features", "detail"] as const;

/** Section ids are used for DOM ids, so they must be stable and slug-like. */
export function sectionDomId(key: FeatureSectionKey, suffix: string): string {
  return `feature-${key}-${suffix}`;
}

export function kindLabel(kind: string): string {
  return DOCUMENT_KIND_LABELS[kind] ?? kind;
}

/** Where a document is opened, pinned to the revision that was approved. */
export function documentPath(documentId: string, revision: number): string {
  return `/documents/${encodeURIComponent(documentId)}?rev=${revision}`;
}

/**
 * How one approved document is presented.
 *
 * `badge` is what a reader is allowed to read; `showDraftHint` is what only a
 * contributor may be told. Keeping them in one returned record makes the
 * reader/contributor split impossible to forget at a call site.
 */
export interface DocumentView {
  documentId: string;
  kind: string;
  kindLabel: string;
  title: string;
  revision: number;
  revisionLabel: string;
  badge: string;
  /** True only when the caller may act on the newer draft. */
  showDraftHint: boolean;
  href: string;
}

export function describeDocument(ref: FeatureDocumentRef, options: { canSeeDrafts: boolean }): DocumentView {
  const revisionLabel = `v${ref.revision}`;
  const movedOn = ref.status !== "approved";
  return {
    documentId: ref.documentId,
    kind: ref.kind,
    kindLabel: kindLabel(ref.kind),
    title: ref.title,
    revision: ref.revision,
    revisionLabel,
    badge: options.canSeeDrafts && movedOn ? `已批准 ${revisionLabel} · 有更新的草稿` : `已批准 ${revisionLabel}`,
    showDraftHint: options.canSeeDrafts && movedOn,
    href: documentPath(ref.documentId, ref.revision),
  };
}

/** One section as it will be rendered. */
export interface FeatureSection {
  key: FeatureSectionKey;
  title: string;
  /** Element supplied by the wiring ticket; `null` when this build has no such panel. */
  slot: ReactNode | null;
  /** True when the section's own content is known to be empty. */
  empty: boolean;
  /** What to say when `empty`. Never blank: an empty section still explains itself. */
  emptyReason: string;
  /** Documents to list, already reduced to what this caller may see. */
  documents: readonly DocumentView[];
  /** Work orders to list — the detail page never invents rows of its own. */
  workOrderIds: readonly string[];
}

export interface FeatureSectionsOptions {
  canSeeDrafts: boolean;
  slots?: Partial<Record<FeatureSectionKey, ReactNode>>;
  /** Work order ids that belong to the feature; the page itself does not fetch them. */
  workOrderIds?: readonly string[];
}

/**
 * Decides what each section shows — the whole reader/contributor and
 * present/absent matrix, as one pure function so it can be asserted directly.
 */
export function featureSections(detail: FeatureDetail, options: FeatureSectionsOptions): FeatureSection[] {
  const slots = options.slots ?? {};
  const canSeeDrafts = options.canSeeDrafts;
  const documents = detail.approvedDocuments.map((ref) => describeDocument(ref, { canSeeDrafts }));
  const workOrderIds = options.workOrderIds ?? [];

  return FEATURE_SECTION_ORDER.map((key) => {
    const slot = slots[key] ?? null;
    const title = FEATURE_SECTION_TITLES[key];

    if (key === "documents") {
      const empty = documents.length === 0;
      return {
        key,
        title,
        slot,
        empty,
        emptyReason: canSeeDrafts
          ? "这个功能还没有批准的文档。可以先写需求草稿，批准后才会出现在这里。"
          : "这个功能还没有批准的文档。",
        documents,
        workOrderIds: [],
      };
    }

    if (key === "implementation") {
      // The plan *is* the implementation overview's anchor. No approved plan
      // means nothing to draw, whether or not a panel was supplied.
      const empty = detail.plan === null;
      return {
        key,
        title,
        slot: empty ? null : slot,
        empty,
        emptyReason:
          detail.requirement === null
            ? "还没有批准的需求，也没有批准的实施方案。先确认要解决什么问题。"
            : "需求已批准，实施方案还没有批准。方案通过后这里会显示实现说明、伪代码与计划入口。",
        documents: [],
        workOrderIds: [],
      };
    }

    if (key === "schedule") {
      // The page never computes dates (RP-P07 owns that); it only reports
      // whether a panel was mounted and whether anything is scheduled.
      const empty = slot === null;
      return {
        key,
        title,
        slot,
        empty,
        emptyReason: "这一版没有装配排期面板。排期数据请按 RP-P07 的接口接入。",
        documents: [],
        workOrderIds: [],
      };
    }

    const empty = workOrderIds.length === 0 && slot === null;
    return {
      key,
      title,
      slot,
      empty,
      emptyReason: "这个功能还没有拆出工单。",
      documents: [],
      workOrderIds,
    };
  });
}

/** Sections that render something; used for the tab count and the focus ring. */
export function visibleSections(sections: readonly FeatureSection[]): FeatureSection[] {
  return sections.filter((section) => !section.empty);
}

/**
 * The section reached by an arrow key.
 *
 * Wraps around on purpose: a four-item tablist should not dead-end, and the
 * alternative (stop at the edge) makes `End` and repeated arrow presses behave
 * differently for no reason the user can observe.
 */
export function nextSectionKey(
  current: FeatureSectionKey,
  direction: 1 | -1,
  sections: readonly FeatureSection[],
): FeatureSectionKey {
  const keys = sections.map((section) => section.key);
  if (keys.length === 0) return current;
  const index = keys.indexOf(current);
  if (index === -1) return keys[0] as FeatureSectionKey;
  const next = (index + direction + keys.length) % keys.length;
  return keys[next] as FeatureSectionKey;
}

/**
 * The section a page opens on: the first one that is not empty, falling back to
 * deadlines-first order. Opening on an empty section wastes the first screen.
 */
export function initialSection(sections: readonly FeatureSection[]): FeatureSectionKey {
  const first = sections.find((section) => !section.empty);
  return first?.key ?? (FEATURE_SECTION_ORDER[0] as FeatureSectionKey);
}

const KINDS_ORDER = ["requirement", "plan", "acceptance_report"] as const;

/**
 * Normalises the detail payload.
 *
 * A malformed document is dropped rather than rendered as a dead link: a link
 * to `undefined` is worse than one fewer row. A payload without a feature is
 * not recoverable and throws.
 */
export function normalizeFeatureDetail(raw: unknown): FeatureDetail {
  if (typeof raw !== "object" || raw === null) {
    throw new TypeError("feature detail response must be an object");
  }
  const record = raw as Record<string, unknown>;
  const featureRaw = record.feature;
  if (typeof featureRaw !== "object" || featureRaw === null) {
    throw new TypeError("feature detail response is missing its feature");
  }
  const feature = featureRaw as Record<string, unknown>;
  if (typeof feature.id !== "string" || feature.id === "") {
    throw new TypeError("feature detail response is missing the feature id");
  }

  const refOf = (value: unknown): FeatureDocumentRef | null => {
    if (typeof value !== "object" || value === null) return null;
    const entry = value as Record<string, unknown>;
    if (typeof entry.documentId !== "string" || entry.documentId === "") return null;
    if (typeof entry.revision !== "number" || !Number.isInteger(entry.revision) || entry.revision < 1) {
      // Without a revision there is nothing to pin a link to, and an unpinned
      // link would silently show a *different* revision later.
      return null;
    }
    return {
      documentId: entry.documentId,
      kind: typeof entry.kind === "string" && entry.kind !== "" ? entry.kind : "unknown",
      title: typeof entry.title === "string" && entry.title !== "" ? entry.title : entry.documentId,
      revision: entry.revision,
      sha256: typeof entry.sha256 === "string" ? entry.sha256 : "",
      status: typeof entry.status === "string" && entry.status !== "" ? entry.status : "unknown",
    };
  };

  const approvedRaw = Array.isArray(record.approvedDocuments) ? record.approvedDocuments : [];
  const seen = new Set<string>();
  const approvedDocuments: FeatureDocumentRef[] = [];
  for (const entry of approvedRaw) {
    const ref = refOf(entry);
    if (ref === null || seen.has(ref.documentId)) continue;
    seen.add(ref.documentId);
    approvedDocuments.push(ref);
  }
  // Stable order: requirement, plan, acceptance report, then the rest by kind.
  approvedDocuments.sort((a, b) => {
    const ai = KINDS_ORDER.indexOf(a.kind as (typeof KINDS_ORDER)[number]);
    const bi = KINDS_ORDER.indexOf(b.kind as (typeof KINDS_ORDER)[number]);
    const an = ai === -1 ? KINDS_ORDER.length : ai;
    const bn = bi === -1 ? KINDS_ORDER.length : bi;
    if (an !== bn) return an - bn;
    return a.kind.localeCompare(b.kind);
  });

  const childrenRaw = Array.isArray(record.children) ? record.children : [];
  const children: { id: string; key: string; title: string }[] = [];
  for (const entry of childrenRaw) {
    if (typeof entry !== "object" || entry === null) continue;
    const child = entry as Record<string, unknown>;
    if (typeof child.id !== "string" || child.id === "") continue;
    children.push({
      id: child.id,
      key: typeof child.key === "string" && child.key !== "" ? child.key : child.id,
      title: typeof child.title === "string" && child.title !== "" ? child.title : child.id,
    });
  }

  const parentRaw = record.parent;
  const parent =
    typeof parentRaw === "object" &&
    parentRaw !== null &&
    typeof (parentRaw as Record<string, unknown>).id === "string"
      ? {
          id: (parentRaw as Record<string, unknown>).id as string,
          key:
            typeof (parentRaw as Record<string, unknown>).key === "string"
              ? ((parentRaw as Record<string, unknown>).key as string)
              : ((parentRaw as Record<string, unknown>).id as string),
          title:
            typeof (parentRaw as Record<string, unknown>).title === "string"
              ? ((parentRaw as Record<string, unknown>).title as string)
              : ((parentRaw as Record<string, unknown>).id as string),
        }
      : null;

  const number = typeof feature.number === "number" && Number.isFinite(feature.number) ? feature.number : 0;
  const key =
    typeof feature.key === "string" && feature.key !== ""
      ? feature.key
      : typeof feature.number === "number"
        ? `FEAT-${feature.number}`
        : feature.id;

  return {
    feature: {
      id: feature.id,
      key,
      number,
      title: typeof feature.title === "string" && feature.title !== "" ? feature.title : key,
      summary: typeof feature.summary === "string" ? feature.summary : "",
      ownerId: typeof feature.ownerId === "string" ? feature.ownerId : "",
      milestoneId: typeof feature.milestoneId === "string" && feature.milestoneId !== "" ? feature.milestoneId : null,
      parentId: typeof feature.parentId === "string" && feature.parentId !== "" ? feature.parentId : null,
      version: typeof feature.version === "number" && Number.isFinite(feature.version) ? feature.version : 0,
    },
    requirement: refOf(record.requirement),
    plan: refOf(record.plan),
    acceptanceReport: refOf(record.acceptanceReport),
    approvedDocuments,
    parent,
    children,
    eventWatermark:
      typeof record.eventWatermark === "string" && record.eventWatermark !== "" ? record.eventWatermark : null,
  };
}

export interface FeatureDetailLoaderOptions {
  projectId: string;
  featureId: string;
  basePrefix?: string;
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  getAccessToken?: () => string | null | undefined;
}

export type FeatureDetailLoader = () => Promise<FeatureDetail>;

/**
 * `GET /api/v1/projects/{projectId}/features/{featureId}`.
 *
 * Both ids are captured at construction: the loader is per feature, so a stale
 * closure cannot fetch a neighbour's page when the route parameter changes.
 */
export function createFeatureDetailLoader(options: FeatureDetailLoaderOptions): FeatureDetailLoader {
  const projectId = typeof options.projectId === "string" ? options.projectId.trim() : "";
  const featureId = typeof options.featureId === "string" ? options.featureId.trim() : "";
  if (projectId === "") throw new TypeError("feature detail loader needs a projectId");
  if (featureId === "") throw new TypeError("feature detail loader needs a featureId");
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  return async () => {
    const headers: Record<string, string> = { accept: "application/json" };
    const token = options.getAccessToken?.();
    if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;

    const response = await fetchImpl(
      `${basePrefix}/projects/${encodeURIComponent(projectId)}/features/${encodeURIComponent(featureId)}`,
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
    return normalizeFeatureDetail(body);
  };
}

export interface FeatureDetailFailure {
  message: string;
  kind: "signed-out" | "not-visible" | "offline" | "server" | "unknown";
  retryable: boolean;
}

export function classifyFeatureDetailFailure(error: unknown): FeatureDetailFailure {
  if (!isApiRequestError(error)) {
    return { message: toDisplayMessage(error), kind: "unknown", retryable: false };
  }
  if (error.kind === "unauthenticated") {
    return { message: "登录状态已失效，请重新登录。", kind: "signed-out", retryable: false };
  }
  if (error.kind === "forbidden" || error.kind === "not-found") {
    // 403 and 404 are deliberately indistinguishable: the API answers 404 for a
    // feature the caller cannot see, and telling them apart would leak existence.
    return {
      message: "这个功能不存在，或你的项目角色看不到它。",
      kind: "not-visible",
      retryable: false,
    };
  }
  if (error.kind === "network" || error.kind === "timeout") {
    return { message: "网络不可达，功能详情没取到。请检查网络后重试。", kind: "offline", retryable: true };
  }
  if (error.kind === "server" || error.status >= 500) {
    return { message: "服务暂时不可用，功能详情没取到。稍后重试。", kind: "server", retryable: true };
  }
  return { message: toDisplayMessage(error), kind: "unknown", retryable: error.retryable };
}

export interface FeatureDetailProps {
  featureId: string;
  loader: FeatureDetailLoader;
  /** Slots owned by other tickets. An absent slot renders the section's empty state. */
  slots?: Partial<Record<FeatureSectionKey, ReactNode>>;
  /** Work orders belonging to the feature; the page does not fetch them. */
  workOrderIds?: readonly string[];
  /** True for owner/admin/author. Readers get approved revisions and nothing more. */
  canSeeDrafts?: boolean;
  /** Which section opens first; defaults to the first non-empty one. */
  initialSectionKey?: FeatureSectionKey;
  /** Owner display names and milestone labels, supplied by the caller. */
  ownerLabel?: string;
  milestoneLabel?: string | null;
  queryClient?: QueryClient;
  enabled?: boolean;
}

function panelId(key: FeatureSectionKey): string {
  return sectionDomId(key, "panel");
}

function tabId(key: FeatureSectionKey): string {
  return sectionDomId(key, "tab");
}

export function FeatureDetailRoute({
  featureId,
  loader,
  slots = {},
  workOrderIds = [],
  canSeeDrafts = false,
  initialSectionKey,
  ownerLabel,
  milestoneLabel = null,
  queryClient,
  enabled = true,
}: FeatureDetailProps): ReactElement {
  const query = useQuery({
    queryKey: [...FEATURE_DETAIL_QUERY_KEY, featureId],
    queryFn: () => loader(),
    enabled,
    retry: false,
  });

  const detail = query.data ?? null;
  const sections = useMemo(
    () => (detail === null ? [] : featureSections(detail, { canSeeDrafts, slots, workOrderIds })),
    [detail, canSeeDrafts, slots, workOrderIds],
  );

  const [active, setActive] = useState<FeatureSectionKey | null>(null);
  const openedOn = useMemo(() => (sections.length === 0 ? null : initialSection(sections)), [sections]);
  const current = active !== null && sections.some((section) => section.key === active) ? active : (initialSectionKey ?? openedOn);

  const tabRefs = useRef<Map<FeatureSectionKey, HTMLButtonElement | null>>(new Map());
  // The panel is only refocused after the user actually moved between sections;
  // stealing focus on first paint would fight the browser's own focus handling.
  const movedByUser = useRef(false);

  useEffect(() => {
    if (!movedByUser.current || current === null) return;
    const node = tabRefs.current.get(current);
    if (node !== null && node !== undefined) node.focus();
    movedByUser.current = false;
  }, [current]);

  const select = useCallback((key: FeatureSectionKey) => {
    movedByUser.current = true;
    setActive(key);
  }, []);

  const section = current === null ? null : (sections.find((entry) => entry.key === current) ?? null);

  if (query.isPending) {
    return (
      <section className="feature-detail" data-testid="feature-detail" aria-busy="true">
        <p className="feature-detail-notice" data-testid="feature-detail-loading" role="status">
          正在加载功能详情…
        </p>
      </section>
    );
  }

  if (query.error !== null && query.error !== undefined) {
    const failure = classifyFeatureDetailFailure(query.error);
    return (
      <section className="feature-detail" data-testid="feature-detail">
        <section className="feature-detail-panel" data-testid="feature-detail-error" role="alert">
          <h2>{failure.kind === "signed-out" ? "登录已失效" : "功能详情加载失败"}</h2>
          <p>{failure.message}</p>
          {failure.retryable ? (
            <button type="button" data-testid="feature-detail-retry" onClick={() => void query.refetch()}>
              重试
            </button>
          ) : null}
        </section>
      </section>
    );
  }

  if (detail === null) {
    return (
      <section className="feature-detail" data-testid="feature-detail">
        <p className="feature-detail-notice" data-testid="feature-detail-empty" role="status">
          这个功能不存在，或已被删除。
        </p>
      </section>
    );
  }

  const feature = detail.feature;

  return (
    <article className="feature-detail" data-testid="feature-detail" data-feature-id={feature.id}>
      <header className="feature-detail-header">
        <p className="feature-detail-key" data-testid="feature-detail-key">
          {feature.key}
        </p>
        <h1 className="feature-detail-title" data-testid="feature-detail-title">
          {feature.title}
        </h1>
        {feature.summary === "" ? null : (
          <p className="feature-detail-summary" data-testid="feature-detail-summary">
            {feature.summary}
          </p>
        )}
        <dl className="feature-detail-meta" data-testid="feature-detail-meta">
          <div>
            <dt>负责人</dt>
            <dd data-testid="feature-detail-owner">{ownerLabel ?? (feature.ownerId === "" ? "未指派" : feature.ownerId)}</dd>
          </div>
          <div>
            <dt>里程碑</dt>
            <dd data-testid="feature-detail-milestone">{milestoneLabel ?? "未排期"}</dd>
          </div>
        </dl>
        {detail.parent === null ? null : (
          <p className="feature-detail-parent" data-testid="feature-detail-parent">
            上级功能：
            <Link to={`/features/${encodeURIComponent(detail.parent.id)}`}>
              {detail.parent.key} {detail.parent.title}
            </Link>
          </p>
        )}
        {detail.children.length === 0 ? null : (
          <p className="feature-detail-children" data-testid="feature-detail-children">
            下级功能：
            {detail.children.map((child, index) => (
              <span key={child.id}>
                {index === 0 ? null : "、"}
                <Link to={`/features/${encodeURIComponent(child.id)}`}>
                  {child.key} {child.title}
                </Link>
              </span>
            ))}
          </p>
        )}
      </header>

      <nav className="feature-detail-tabs" aria-label="功能详情分区">
        <div role="tablist" aria-orientation="horizontal" data-testid="feature-detail-tabs">
          {sections.map((entry) => (
            <button
              key={entry.key}
              ref={(node) => {
                tabRefs.current.set(entry.key, node);
              }}
              type="button"
              role="tab"
              id={tabId(entry.key)}
              aria-selected={entry.key === current}
              aria-controls={panelId(entry.key)}
              data-testid={`feature-tab-${entry.key}`}
              tabIndex={entry.key === current ? 0 : -1}
              onClick={() => select(entry.key)}
              onKeyDown={(event) => {
                if (event.key === "ArrowRight" || event.key === "ArrowDown") {
                  event.preventDefault();
                  select(nextSectionKey(entry.key, 1, sections));
                } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
                  event.preventDefault();
                  select(nextSectionKey(entry.key, -1, sections));
                } else if (event.key === "Home") {
                  event.preventDefault();
                  select(sections[0]?.key ?? entry.key);
                } else if (event.key === "End") {
                  event.preventDefault();
                  select(sections[sections.length - 1]?.key ?? entry.key);
                }
              }}
            >
              {entry.title}
              {entry.key === "documents" && entry.documents.length > 0 ? `（${entry.documents.length}）` : null}
            </button>
          ))}
        </div>
      </nav>

      {section === null ? null : (
        <section
          className="feature-detail-section"
          role="tabpanel"
          id={panelId(section.key)}
          aria-labelledby={tabId(section.key)}
          data-testid={`feature-panel-${section.key}`}
          tabIndex={-1}
        >
          <h2 className="feature-detail-section-title">{section.title}</h2>

          {section.empty ? (
            <div className="feature-detail-empty" data-testid={`feature-empty-${section.key}`} role="status">
              <p>{section.emptyReason}</p>
            </div>
          ) : null}

          {section.documents.length === 0 ? null : (
            <ul className="feature-documents" role="list" data-testid="feature-documents">
              {section.documents.map((document) => (
                <li key={document.documentId} data-document-id={document.documentId}>
                  <Link to={document.href} data-testid={`feature-document-${document.kind}`}>
                    {document.kindLabel} · {document.title}
                  </Link>{" "}
                  <span className="feature-document-badge" data-testid={`feature-document-badge-${document.kind}`}>
                    {document.badge}
                  </span>
                </li>
              ))}
            </ul>
          )}

          {section.workOrderIds.length === 0 ? null : (
            <ul className="feature-work-orders" role="list" data-testid="feature-work-orders">
              {section.workOrderIds.map((id) => (
                <li key={id}>
                  <Link to={`/work-orders/${encodeURIComponent(id)}`}>{id}</Link>
                </li>
              ))}
            </ul>
          )}

          {section.slot === null ? null : <div data-testid={`feature-slot-${section.key}`}>{section.slot}</div>}
        </section>
      )}
    </article>
  );
}

/**
 * The route object, for the shell to mount. RP-I08 decides the real path and
 * supplies the slots; this module never claims a project-scoped path for itself.
 */
export function createFeatureDetailRoute(
  options: Omit<FeatureDetailProps, "featureId"> & { featureId?: string; path?: string; label?: string; order?: number },
): ShellRoute {
  const { path = "/features/:featureId", label, order, featureId = "", ...props } = options;
  return { path, label, order, element: <FeatureDetailRoute featureId={featureId} {...props} /> };
}
