/**
 * RP-I08 — production page wiring.
 *
 * Every page component in this app is deliberately dumb about routing: it takes
 * its ids as props and never reads `useParams`. That was the right call for the
 * pages (each one is testable with no router) but it leaves one job for somebody:
 * reading the URL, building the loaders from the ids in it, and deciding which
 * actions this person may see. That job is this file, and nowhere else.
 *
 * Three rules it follows:
 *
 *   1. **The URL is the state.** Every page has an absolute path and renders from
 *      the ids in that path, so a link pasted into a chat still works after a
 *      refresh. A page that only exists because something was clicked is
 *      unreachable, and an unreachable page cannot be reviewed.
 *   2. **Role decides actions, not layout.** A reader sees the same page with the
 *      same numbers; what disappears is the button. Hiding a whole section would
 *      make a reader believe the project has no acceptance process.
 *   3. **The server owns the verdict.** Nothing here recomputes a status; the
 *      wiring only passes through what the API said.
 *
 * Paths all sit under `/projects/<id>/…` rather than at the root (`/features`,
 * `/schedule`) as the standalone routes default to: with more than one project on
 * screen, root-level paths collide, and a link to "the schedule" would silently
 * mean whichever project happened to load first.
 */

import { useEffect, useMemo } from "react";
import type { ReactElement, ReactNode } from "react";
import { Link, Navigate, useLocation, useNavigate, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { DEFAULT_BASE_PREFIX } from "../lib/http.ts";

/**
 * The loaders all take a real `fetch` (they feed it to the HTTP client, which
 * unwraps status codes and JSON). `FetchLike` from `lib/http` is the narrower
 * `(string, init)` shape those clients build internally, so it is the wrong type
 * to accept here — a caller that has `window.fetch` should just pass it.
 */
type PageFetch = typeof globalThis.fetch;
import type { ShellRoute } from "../shell.tsx";

import { createProjectListLoader, createProjectListRoute } from "../projects/project-list.tsx";
import { createOverviewLoader, createProjectOverviewRoute } from "../projects/project-overview.tsx";
import {
  createFeatureListLoader,
  createFeatureListRoute,
  featureListSearch,
  parseFeatureListQuery,
  type FeatureListQuery,
} from "../features/feature-list.tsx";
import {
  createFeatureDetailLoader,
  createFeatureDetailRoute,
  type FeatureDetail,
  type FeatureSectionKey,
} from "../features/feature-detail.tsx";
import {
  ImplementationCard,
  type ApprovedCardSource,
  type VerifiedEvidenceInput,
} from "../features/implementation-card.tsx";
import { FeatureScheduleCardLive } from "../features/schedule-card.tsx";
import { createScheduleLoader, createScheduleRoute } from "../scheduling/schedule-page.tsx";
import { createBoardLoader, createBoardRoute } from "../work-orders/board.tsx";
import { createDocumentReaderLoader, createDocumentReaderRoute } from "../documents/document-reader.tsx";
import {
  createAcceptanceRoute,
  createHistoryLoader,
  createReportLoader,
  type AcceptanceReport,
} from "../quality/acceptance-page.tsx";
import { SignAcceptanceAction } from "../quality/sign-acceptance-action.tsx";
import {
  IntegrationAction,
  createIntegrationTransport,
  type IntegrationIntentRecord,
} from "../quality/integrate-action.tsx";

/* ================================================================== */
/* 角色                                                                */
/* ================================================================== */

/**
 * A deliberate, minimal mirror of `ROLE_PERMISSIONS` in
 * `apps/api/src/auth/project-guard.ts` — the web bundle may not import server
 * code (that would drag `pg` into the browser).
 *
 * The server is the authority. If the two ever disagree the server wins: a page
 * that shows a button the API refuses is ugly, a page that hides a button the API
 * would allow is merely inconvenient. That asymmetry is why nothing here grants
 * anything — it only decides what to render.
 */
export const PROJECT_ROLES = ["owner", "admin", "author", "viewer"] as const;
export type ProjectRole = (typeof PROJECT_ROLES)[number];

export const ROLE_LABELS: Readonly<Record<ProjectRole, string>> = {
  owner: "负责人",
  admin: "管理员",
  author: "作者",
  viewer: "读者",
};

/** Only these two may sign an acceptance (RP-V07's guard agrees). */
const SIGNING_ROLES: readonly ProjectRole[] = ["owner", "admin"];
/** `integration.request` is human-only and **not** granted to admins. */
const INTEGRATION_REQUEST_ROLES: readonly ProjectRole[] = ["owner"];
/** Who writes documents; everyone else reads approved revisions only. */
const WRITING_ROLES: readonly ProjectRole[] = ["owner", "admin", "author"];

export function isProjectRole(value: unknown): value is ProjectRole {
  return typeof value === "string" && (PROJECT_ROLES as readonly string[]).includes(value);
}

export type WiredPermission = "acceptance.sign" | "integration.request" | "document.write";

export function roleCan(role: ProjectRole, permission: WiredPermission): boolean {
  switch (permission) {
    case "acceptance.sign":
      return SIGNING_ROLES.includes(role);
    case "integration.request":
      return INTEGRATION_REQUEST_ROLES.includes(role);
    case "document.write":
      return WRITING_ROLES.includes(role);
  }
}

/* ================================================================== */
/* 路径                                                                */
/* ================================================================== */

export function projectBasePath(projectId: string): string {
  return `/projects/${encodeURIComponent(projectId)}`;
}
export function projectOverviewPath(projectId: string): string {
  return `${projectBasePath(projectId)}/overview`;
}
export function projectFeatureListPath(projectId: string): string {
  return `${projectBasePath(projectId)}/features`;
}
export function projectFeaturePath(projectId: string, featureId: string): string {
  return `${projectFeatureListPath(projectId)}/${encodeURIComponent(featureId)}`;
}
export function projectSchedulePath(projectId: string): string {
  return `${projectBasePath(projectId)}/schedule`;
}
export function projectBoardPath(projectId: string): string {
  return `${projectBasePath(projectId)}/work-orders`;
}
export function projectWorkOrderPath(projectId: string, workOrderId: string): string {
  return `${projectBoardPath(projectId)}/${encodeURIComponent(workOrderId)}`;
}
export function projectAcceptancePath(projectId: string, featureId: string): string {
  return `${projectFeaturePath(projectId, featureId)}/acceptance`;
}
export function projectDocumentPath(projectId: string, documentId: string, revision?: number): string {
  const base = `${projectBasePath(projectId)}/documents/${encodeURIComponent(documentId)}`;
  return revision === undefined ? base : `${base}?rev=${revision}`;
}

/* ================================================================== */
/* 实现证据（RP-D09 的读数）                                            */
/* ================================================================== */

/** `GET …/implementation-evidence`, reduced to what the card needs. */
export interface ImplementationEvidence {
  approved: ApprovedCardSource | null;
  verified: VerifiedEvidenceInput | null;
  /** Field-level problems the server reported while building the card. */
  cardErrors: Readonly<Record<string, string>>;
  plannedPaths: readonly string[];
}

export interface EvidenceLoaderOptions {
  projectId: string;
  featureId: string;
  basePrefix?: string;
  fetch?: PageFetch;
  getAccessToken?: () => string | null | undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function asErrorRecord(value: unknown): Record<string, string> {
  const record = asRecord(value);
  if (record === null) return {};
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(record)) {
    if (typeof item === "string") out[key] = item;
  }
  return out;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Builds the evidence loader. `null` on 404: a feature whose plan was never
 * approved legitimately has no evidence, and a red error box would claim
 * something is broken when nothing is.
 */
export function createImplementationEvidenceLoader(
  options: EvidenceLoaderOptions,
): (signal?: AbortSignal) => Promise<ImplementationEvidence | null> {
  const projectId = typeof options.projectId === "string" ? options.projectId.trim() : "";
  const featureId = typeof options.featureId === "string" ? options.featureId.trim() : "";
  if (projectId === "" || featureId === "") {
    throw new TypeError("实现证据加载器需要 projectId 与 featureId");
  }
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const url = `${basePrefix}/projects/${encodeURIComponent(projectId)}/features/${encodeURIComponent(featureId)}/implementation-evidence`;

  return async (signal?: AbortSignal): Promise<ImplementationEvidence | null> => {
    const headers: Record<string, string> = { accept: "application/json" };
    const token = options.getAccessToken?.();
    if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;
    const response = await fetchImpl(url, {
      method: "GET",
      headers,
      credentials: "same-origin",
      ...(signal === undefined ? {} : { signal }),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`实现证据没取到（HTTP ${response.status}）。`);
    const text = await response.text();
    let body: unknown = null;
    if (text.trim() !== "") {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    return normaliseEvidence(body);
  };
}

/** Pure, so the tests can feed it a fixture instead of a server. */
export function normaliseEvidence(raw: unknown): ImplementationEvidence {
  const root = asRecord(raw);
  if (root === null) return { approved: null, verified: null, cardErrors: {}, plannedPaths: [] };

  const plan = asRecord(root.plan);
  let approved: ApprovedCardSource | null = null;
  let cardErrors: Record<string, string> = {};
  let plannedPaths: string[] = [];
  if (plan !== null) {
    const documentId = asString(plan.documentId);
    const rev = asNumber(plan.rev);
    if (documentId !== null && rev !== null && Number.isInteger(rev)) {
      const title = asString(plan.title);
      approved = {
        documentId,
        rev,
        sha256: asString(plan.sha256) ?? "",
        structured: { implementationCard: plan.card ?? null },
        ...(title === null ? {} : { title }),
      };
    }
    cardErrors = asErrorRecord(plan.cardErrors);
    plannedPaths = asStringArray(plan.plannedPaths);
  }

  const sources = Array.isArray(root.sources) ? root.sources : [];
  const verified: VerifiedEvidenceInput = {
    schema: asNumber(root.schema) ?? 1,
    deliverySha: asString(root.deliverySha),
    requestedCandidate: asString(root.requestedCandidate),
    targetSha: asString(root.targetSha),
    verified: root.verified === true,
    historical: root.historical === true,
    sources: sources.map((item) => {
      const row = asRecord(item) ?? {};
      const evidence = asRecord(row.evidence);
      return {
        workOrderId: asString(row.workOrderId) ?? "",
        workOrderKey: asString(row.workOrderKey) ?? "",
        ...(asString(row.workOrderType) === null ? {} : { workOrderType: asString(row.workOrderType) as string }),
        ...(asString(row.orderState) === null ? {} : { orderState: asString(row.orderState) as string }),
        candidateSha: asString(row.candidateSha),
        link: asString(row.link) ?? "",
        evidence: evidence === null ? null : normaliseDelivered(evidence),
      };
    }),
  };

  return { approved, verified, cardErrors, plannedPaths };
}

function normaliseDelivered(row: Record<string, unknown>) {
  const paths = asRecord(row.paths);
  return {
    closureId: asString(row.closureId) ?? "",
    candidateSha: asString(row.candidateSha),
    implementationSummary: row.implementationSummary ?? null,
    observedPaths: asStringArray(row.observedPaths),
    claimedPaths: asStringArray(row.claimedPaths),
    noCodeReason: asString(row.noCodeReason),
    paths:
      paths === null
        ? null
        : {
            planned: asStringArray(paths.planned),
            actual: asStringArray(paths.actual),
            matched: asStringArray(paths.matched),
            missing: asStringArray(paths.missing),
            unplanned: asStringArray(paths.unplanned),
          },
    reviewer: asString(row.reviewer),
    decision: asString(row.decision),
    decidedAt: asString(row.decidedAt),
    recordedAt: asString(row.recordedAt) ?? "",
    packageRevision: asNumber(row.packageRevision),
  };
}

/* ================================================================== */
/* 装配上下文                                                          */
/* ================================================================== */

export interface ProjectPagesOptions {
  projectId: string;
  /**
   * The signed-in person's role in *this* project. Supplied by the caller (the
   * session), never read from the URL: a role in a query string is a permission
   * escalation anyone can type.
   */
  role: ProjectRole;
  basePrefix?: string;
  fetch?: PageFetch;
  getAccessToken?: () => string | null | undefined;
  /** Mount the project list at `/`. Off for an embedded single-project shell. */
  includeProjectList?: boolean;
}

interface PageContext {
  projectId: string;
  role: ProjectRole;
  basePrefix: string;
  fetchImpl: PageFetch;
  getAccessToken?: () => string | null | undefined;
}

function optionsOf(ctx: PageContext): {
  basePrefix: string;
  fetch: PageFetch;
  getAccessToken?: () => string | null | undefined;
} {
  return {
    basePrefix: ctx.basePrefix,
    fetch: ctx.fetchImpl,
    ...(ctx.getAccessToken === undefined ? {} : { getAccessToken: ctx.getAccessToken }),
  };
}

/**
 * Routes here are literal (`/projects/p-1000/features`), not parameterised, so
 * `useParams` has nothing to give: the project was fixed when the route table was
 * built, and letting a URL segment override it would let a link point one
 * project's page at another project's data. The param branch exists only for the
 * embedded case where a host mounts these routes under its own `:projectId`.
 */
function useProjectId(ctx: PageContext): string {
  const params = useParams<{ projectId?: string }>();
  const fromUrl = params.projectId;
  return fromUrl !== undefined && fromUrl !== "" ? fromUrl : ctx.projectId;
}

function Notice({ testId, children }: { testId: string; children: ReactNode }): ReactElement {
  return (
    <p className="wiring-notice" data-testid={testId} role="status">
      {children}
    </p>
  );
}

/* ================================================================== */
/* 项目概况                                                            */
/* ================================================================== */

function OverviewPage({ ctx }: { ctx: PageContext }): ReactElement {
  const projectId = useProjectId(ctx);
  const loader = useMemo(() => createOverviewLoader({ projectId, ...optionsOf(ctx) }), [projectId, ctx]);
  const route = useMemo(() => createProjectOverviewRoute({ projectId, loader }), [projectId, loader]);
  return route.element as ReactElement;
}

/* ================================================================== */
/* 功能列表                                                            */
/* ================================================================== */

function FeatureListPage({ ctx }: { ctx: PageContext }): ReactElement {
  const projectId = useProjectId(ctx);
  const location = useLocation();
  const navigate = useNavigate();
  const parsed = useMemo(() => parseFeatureListQuery(location.search), [location.search]);
  const loader = useMemo(
    () => createFeatureListLoader({ projectId, ...optionsOf(ctx) }),
    [projectId, ctx],
  );
  const route = useMemo(
    () =>
      createFeatureListRoute({
        path: projectFeatureListPath(projectId),
        label: "功能",
        order: 2,
        query: parsed.query,
        loader,
        ignoredParams: parsed.ignored,
        toPath: (feature: { id: string }) => projectFeaturePath(projectId, feature.id),
        onQueryChange: (next: FeatureListQuery) => {
          navigate({ pathname: projectFeatureListPath(projectId), search: featureListSearch(next) }, { replace: true });
        },
      }),
    [projectId, parsed, loader, navigate],
  );
  return route.element as ReactElement;
}

/* ================================================================== */
/* 功能详情                                                            */
/* ================================================================== */

function FeatureDetailPage({ ctx }: { ctx: PageContext }): ReactElement {
  const projectId = useProjectId(ctx);
  const { featureId = "" } = useParams<{ featureId?: string }>();
  const canSeeDrafts = roleCan(ctx.role, "document.write");
  const loader = useMemo(
    () => createFeatureDetailLoader({ projectId, featureId, ...optionsOf(ctx) }),
    [projectId, featureId, ctx],
  );
  const slots = useMemo<Partial<Record<FeatureSectionKey, ReactNode>>>(
    () => ({
      documents: <ApprovedDocumentsSlot projectId={projectId} featureId={featureId} tx={ctx} />,
      implementation: <ImplementationSlot projectId={projectId} featureId={featureId} tx={ctx} />,
      schedule: <FeatureScheduleCardLive projectId={projectId} featureId={featureId} />,
    }),
    [projectId, featureId, ctx],
  );
  const route = useMemo(
    () => createFeatureDetailRoute({ featureId, loader, canSeeDrafts, slots }),
    [featureId, loader, canSeeDrafts, slots],
  );
  return route.element as ReactElement;
}

/**
 * 已批准文档入口。
 *
 * The body of the approved plan is already rendered by `feature-detail` itself
 * (it did the visibility culling). What this adds is the one link that page cannot
 * produce: an entry that always opens the *latest* revision rather than a pinned
 * one.
 */
function ApprovedDocumentsSlot({
  projectId,
  featureId,
  tx,
}: {
  projectId: string;
  featureId: string;
  tx: PageContext;
}): ReactElement {
  const loader = useMemo(
    () => createFeatureDetailLoader({ projectId, featureId, ...optionsOf(tx) }),
    [projectId, featureId, tx],
  );
  const query = useQuery<FeatureDetail>({
    queryKey: ["features", "detail", projectId, featureId],
    queryFn: () => loader(),
    staleTime: 15_000,
  });
  if (query.isPending) return <Notice testId="wiring-documents-loading">正在读取已批准文档…</Notice>;
  if (query.isError) return <Notice testId="wiring-documents-error">已批准文档没取到。</Notice>;
  const rows = [query.data.requirement, query.data.plan, query.data.acceptanceReport].filter(
    (row): row is NonNullable<typeof row> => row !== null,
  );
  if (rows.length === 0) return <Notice testId="wiring-documents-empty">还没有批准的文档。</Notice>;
  return (
    <nav aria-label="已批准文档" data-testid="wiring-approved-documents">
      <ul>
        {rows.map((row) => (
          <li key={row.documentId}>
            <Link to={projectDocumentPath(projectId, row.documentId, row.revision)}>
              {row.title === "" ? row.kind : row.title}（第 {row.revision} 版）
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/**
 * 实现概览插槽：实现卡 + 集成记录。
 *
 * The integration list reads RP-V08's `listIntents`. After a resolve lands, the
 * evidence query is invalidated first — otherwise a reader sees "已集成" while the
 * delivered SHA beside it is still the old one.
 */
function ImplementationSlot({
  projectId,
  featureId,
  tx,
}: {
  projectId: string;
  featureId: string;
  tx: PageContext;
}): ReactElement {
  const queryClient = useQueryClient();
  const loadEvidence = useMemo(
    () => createImplementationEvidenceLoader({ projectId, featureId, ...optionsOf(tx) }),
    [projectId, featureId, tx],
  );
  const evidenceKey = useMemo(
    () => ["features", "implementation-evidence", projectId, featureId] as const,
    [projectId, featureId],
  );
  const evidence = useQuery<ImplementationEvidence | null>({
    queryKey: [...evidenceKey],
    queryFn: ({ signal }) => loadEvidence(signal),
    staleTime: 15_000,
  });

  const links = useMemo(
    () => ({
      document: (ref: { documentId: string; rev: number }) =>
        projectDocumentPath(projectId, ref.documentId, ref.rev),
      workOrder: (ref: { workOrderId: string }) => projectWorkOrderPath(projectId, ref.workOrderId),
    }),
    [projectId],
  );

  const canRequest = roleCan(tx.role, "integration.request");

  return (
    <div data-testid="wiring-implementation-slot">
      {evidence.isPending ? <Notice testId="wiring-evidence-loading">正在读取实现证据…</Notice> : null}
      {evidence.isError ? <Notice testId="wiring-evidence-error">实现证据没取到。</Notice> : null}
      {!evidence.isPending && evidence.data === null ? (
        <Notice testId="wiring-evidence-empty">
          这个功能还没有批准过的实施方案，所以没有实现说明可读。
        </Notice>
      ) : null}
      {evidence.data == null ? null : (
        <>
          <ImplementationCard approved={evidence.data.approved} verified={evidence.data.verified} links={links} />
          {Object.keys(evidence.data.cardErrors).length === 0 ? null : (
            <div data-testid="wiring-card-errors" role="alert">
              <p>实现卡有字段没能读出来：</p>
              <ul>
                {Object.entries(evidence.data.cardErrors).map(([field, message]) => (
                  <li key={field} data-field={field}>
                    {message}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
      <IntegrationSlot
        projectId={projectId}
        featureId={featureId}
        tx={tx}
        onSettled={() => {
          void queryClient.invalidateQueries({ queryKey: ["features"] });
          void queryClient.invalidateQueries({ queryKey: ["integrations"] });
        }}
      />
    </div>
  );
}

/** 集成记录：读者看状态；发起人还能对未结的意图裁决。 */
function IntegrationSlot({
  projectId,
  featureId,
  tx,
  onSettled,
}: {
  projectId: string;
  featureId: string;
  tx: PageContext;
  onSettled: () => void;
}): ReactElement {
  const transport = useMemo(
    () => createIntegrationTransport({ projectId, featureId, fetch: tx.fetchImpl }),
    [projectId, featureId, tx.fetchImpl],
  );
  const intents = useQuery<readonly IntegrationIntentRecord[]>({
    queryKey: ["integrations", "list", projectId, featureId],
    queryFn: () => transport.list(),
    staleTime: 15_000,
  });

  const canRequest = roleCan(tx.role, "integration.request");

  if (intents.isPending) return <Notice testId="wiring-integrations-loading">正在读取集成记录…</Notice>;
  if (intents.isError) return <Notice testId="wiring-integrations-error">集成记录没取到。</Notice>;
  const rows = intents.data ?? [];
  if (rows.length === 0) {
    return (
      <Notice testId="wiring-integrations-empty">
        {canRequest ? "这个功能还没有集成记录。确认交付后从交付审核页发起集成。" : "这个功能还没有集成记录。"}
      </Notice>
    );
  }

  const latest = rows[0] as IntegrationIntentRecord;
  const unsettled = rows.find((row) => row.state === "unknown" || row.state === "pending");

  return (
    <section aria-label="集成记录" data-testid="wiring-integrations">
      <h3>集成记录</h3>
      <ul>
        {rows.map((row) => (
          <li key={row.intentId} data-testid={`wiring-integration-${row.intentId}`} data-state={row.state}>
            {row.ref} · {row.state}
            {row.observedSha === null ? null : ` · 读回 ${row.observedSha.slice(0, 12)}`}
          </li>
        ))}
      </ul>
      {unsettled !== undefined && canRequest ? (
        <IntegrationAction
          projectId={projectId}
          featureId={featureId}
          target={{ repositoryId: unsettled.repositoryId, repositoryName: unsettled.repositoryId, ref: unsettled.ref }}
          candidate={{
            candidateSha: unsettled.newSha,
            approvalId: unsettled.approvalId,
            approvalVersion: unsettled.approvalVersion,
            evidenceHash: "",
          }}
          expectedTargetSha={unsettled.oldSha ?? ""}
          canRequest={canRequest}
          intents={rows}
          onResolved={() => {
            onSettled();
          }}
        />
      ) : null}
      {latest.state === "applied" ? (
        <p data-testid="wiring-integration-confirmed">这条交付已经确认落在目标分支上。</p>
      ) : null}
    </section>
  );
}

/* ================================================================== */
/* 排期 / 看板 / 文档                                                   */
/* ================================================================== */

function SchedulePage({ ctx }: { ctx: PageContext }): ReactElement {
  const projectId = useProjectId(ctx);
  const loader = useMemo(() => createScheduleLoader({ projectId, ...optionsOf(ctx) }), [projectId, ctx]);
  const route = useMemo(
    () => createScheduleRoute({ path: projectSchedulePath(projectId), label: "排期", order: 3, loader }),
    [projectId, loader],
  );
  return route.element as ReactElement;
}

function BoardPage({ ctx }: { ctx: PageContext }): ReactElement {
  const projectId = useProjectId(ctx);
  const navigate = useNavigate();
  const loader = useMemo(() => createBoardLoader({ projectId, ...optionsOf(ctx) }), [projectId, ctx]);
  const route = useMemo(
    () =>
      createBoardRoute({
        path: projectBoardPath(projectId),
        query: { states: [], types: [], featureId: null, milestoneId: null, cursor: null, limit: 50 },
        loader,
        onOpen: (card) => {
          navigate(projectWorkOrderPath(projectId, card.id));
        },
      }),
    [projectId, loader, navigate],
  );
  return route.element as ReactElement;
}

function DocumentReaderPage({ ctx }: { ctx: PageContext }): ReactElement {
  const projectId = useProjectId(ctx);
  const { documentId = "" } = useParams<{ documentId?: string }>();
  const location = useLocation();
  const requestedRev = useMemo(() => {
    const value = new URLSearchParams(location.search).get("rev");
    if (value === null || value.trim() === "") return null;
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  }, [location.search]);
  const loader = useMemo(
    () => createDocumentReaderLoader({ projectId, documentId, ...optionsOf(ctx) }),
    [projectId, documentId, ctx],
  );
  const canWrite = roleCan(ctx.role, "document.write");
  const route = useMemo(
    () => createDocumentReaderRoute({ documentId, requestedRev, loader, canWrite, projectId }),
    [documentId, requestedRev, loader, canWrite, projectId],
  );
  return route.element as ReactElement;
}

/* ================================================================== */
/* 验收                                                                */
/* ================================================================== */

function AcceptancePage({ ctx }: { ctx: PageContext }): ReactElement {
  const projectId = useProjectId(ctx);
  const { featureId = "" } = useParams<{ featureId?: string }>();
  const canSign = roleCan(ctx.role, "acceptance.sign");
  const reportLoader = useMemo(
    () => createReportLoader({ projectId, featureId, ...optionsOf(ctx) }),
    [projectId, featureId, ctx],
  );
  const historyLoader = useMemo(
    () => createHistoryLoader({ projectId, featureId, ...optionsOf(ctx) }),
    [projectId, featureId, ctx],
  );
  const signingSlot = useMemo(
    () =>
      canSign ? (
        <SignaturePanel projectId={projectId} featureId={featureId} reportLoader={reportLoader} tx={ctx} />
      ) : null,
    [canSign, projectId, featureId, reportLoader, ctx],
  );
  const route = useMemo(
    () =>
      createAcceptanceRoute({
        path: projectAcceptancePath(projectId, featureId),
        projectId,
        featureId,
        reportLoader,
        historyLoader,
        canSign,
        ...(signingSlot === null ? {} : { signingSlot }),
      }),
    [projectId, featureId, reportLoader, historyLoader, canSign, signingSlot],
  );
  return route.element as ReactElement;
}

/**
 * The signing panel re-reads the report itself, on purpose: a signature binds
 * those three numbers (revision, candidate SHA, evidence hash), so the panel must
 * hold the copy it is about to sign, not a copy passed down from an earlier render.
 */
function SignaturePanel({
  projectId,
  featureId,
  reportLoader,
  tx,
}: {
  projectId: string;
  featureId: string;
  reportLoader: () => Promise<AcceptanceReport | null>;
  tx: PageContext;
}): ReactElement {
  const queryClient = useQueryClient();
  const report = useQuery<AcceptanceReport | null>({
    queryKey: ["acceptance", "report", projectId, featureId],
    queryFn: () => reportLoader(),
  });
  if (report.isPending) return <Notice testId="wiring-sign-pending">正在读取要签的那一版…</Notice>;
  if (report.isError) return <Notice testId="wiring-sign-error">签署区没能读到报告。</Notice>;
  const data = report.data;
  if (data === null) return <Notice testId="wiring-sign-empty">还没有报告可签。</Notice>;
  return (
    <SignAcceptanceAction
      revision={data.revision}
      sha={data.candidateSha}
      evidenceHash={data.evidenceHash}
      allowed
      criteria={data.criteria.map((row) => ({
        stableId: row.stableId,
        description: row.description,
        required: row.required,
        outcome: row.outcome,
      }))}
      projectId={projectId}
      featureId={featureId}
      {...optionsOf(tx)}
      onSigned={() => {
        void queryClient.invalidateQueries({ queryKey: ["acceptance"] });
      }}
    />
  );
}

/* ================================================================== */
/* 路由表                                                              */
/* ================================================================== */

/** The project list at `/` — the only route that exists before a project is chosen. */
export function createProjectListPageRoute(options: {
  basePrefix?: string;
  fetch?: PageFetch;
  getAccessToken?: () => string | null | undefined;
  path?: string;
  label?: string;
  order?: number;
}): ShellRoute {
  const loader = createProjectListLoader({
    ...(options.basePrefix === undefined ? {} : { basePrefix: options.basePrefix }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.getAccessToken === undefined ? {} : { getAccessToken: options.getAccessToken }),
  });
  return createProjectListRoute({
    loader,
    ...(options.path === undefined ? {} : { path: options.path }),
    ...(options.label === undefined ? {} : { label: options.label }),
    ...(options.order === undefined ? {} : { order: options.order }),
  });
}

/**
 * Every project-scoped page, in menu order.
 *
 * Order is what `menuItems()` sorts by, so it is also the reading order of the
 * project: 概况 → 功能 → 排期 → 看板. Detail routes (feature detail, acceptance,
 * work order, document) carry no `label` and therefore stay out of the menu —
 * they are reached from the thing they are about.
 */
export function createProjectRoutes(pages: ProjectPagesOptions): ShellRoute[] {
  const projectId = typeof pages.projectId === "string" ? pages.projectId.trim() : "";
  if (projectId === "") throw new TypeError("项目页面需要 projectId");
  if (!isProjectRole(pages.role)) throw new TypeError(`认不出的项目角色：${String(pages.role)}`);

  const ctx: PageContext = {
    projectId,
    role: pages.role,
    basePrefix: (pages.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/",
    fetchImpl: pages.fetch ?? ((input, init) => globalThis.fetch(input, init)),
    ...(pages.getAccessToken === undefined ? {} : { getAccessToken: pages.getAccessToken }),
  };

  const routes: ShellRoute[] = [];
  if (pages.includeProjectList !== false) {
    routes.push(
      createProjectListPageRoute({
        ...(pages.basePrefix === undefined ? {} : { basePrefix: pages.basePrefix }),
        ...(pages.fetch === undefined ? {} : { fetch: pages.fetch }),
        ...(pages.getAccessToken === undefined ? {} : { getAccessToken: pages.getAccessToken }),
        path: "/",
        label: "项目",
        order: 0,
      }),
    );
  }

  routes.push(
    // A project link with no page named should land on "how is it going", not 404.
    {
      path: projectBasePath(projectId),
      element: <Navigate to={projectOverviewPath(projectId)} replace />,
    },
    {
      path: projectOverviewPath(projectId),
      label: "项目概况",
      order: 1,
      element: <OverviewPage ctx={ctx} />,
    },
    {
      path: projectFeatureListPath(projectId),
      label: "功能",
      order: 2,
      element: <FeatureListPage ctx={ctx} />,
    },
    {
      path: `${projectFeatureListPath(projectId)}/:featureId`,
      element: <FeatureDetailPage ctx={ctx} />,
    },
    {
      path: `${projectFeatureListPath(projectId)}/:featureId/acceptance`,
      element: <AcceptancePage ctx={ctx} />,
    },
    {
      path: projectSchedulePath(projectId),
      label: "排期",
      order: 3,
      element: <SchedulePage ctx={ctx} />,
    },
    {
      path: projectBoardPath(projectId),
      label: "工单看板",
      order: 7,
      element: <BoardPage ctx={ctx} />,
    },
    {
      path: `${projectBasePath(projectId)}/documents/:documentId`,
      element: <DocumentReaderPage ctx={ctx} />,
    },
  );

  return routes;
}

/** Convenience for a caller that has just switched projects. */
export function navigateToProject(navigate: (to: string) => void, projectId: string): void {
  navigate(projectOverviewPath(projectId));
}
