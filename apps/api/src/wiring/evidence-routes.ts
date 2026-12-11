/**
 * The evidence and acceptance surface: upload, report, candidate, review, sign.
 *
 * RP-I03 is the first place where every "did it actually work?" command is
 * mounted next to the reads that justify it. The path runs
 *
 *     artifact → closure → candidate evidence → delivery review → acceptance
 *
 * and integration sits beside it, because "what got merged" is the other half of
 * "what got verified".
 *
 * Five rules shape this file.
 *
 *  1. **One prefix, one identity path.** Everything lives under
 *     `/api/v1/projects/{projectId}` and reads its principal through
 *     `requirePrincipal`. No route reads an actor out of a body or a header.
 *  2. **No policy here.** A route shapes an argument and picks a status code. Who
 *     is allowed is decided by `requireProjectRole` inside each module, before any
 *     body is trusted. A check repeated here would be a second, weaker copy.
 *  3. **The path's project wins.** Several modules take only the id they own (an
 *     intent, a run, a feature), because the id is globally unique. A route that
 *     carries `projectId` must not let a caller reach something in another
 *     project by pasting a foreign id, so the scope is re-derived from the row and
 *     compared here. That comparison is cheap and it is the only place it can be
 *     done without every module growing a project argument it does not need.
 *  4. **Bytes go out raw, never through JSON.** A download returns a buffer with
 *     its own headers so the `Content-Disposition` and digest headers survive.
 *  5. **201 means "a row was created"; 200 means "here is what already existed".**
 *     The modules already tell us which happened (`replayed`, `reused`), so the
 *     route does not guess.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";

import { apiError } from "../http/errors.ts";
import { requirePrincipal } from "../auth/identity-plugin.ts";
import type { Principal } from "../auth/principal.ts";
import type { IntegrationBinding, ProjectGuardDeps, ServiceGrant } from "../auth/project-guard.ts";
import { requireProjectRole } from "../auth/project-guard.ts";
import { DOCUMENT_READ_PERMISSION } from "../documents/revision.ts";

import { PROJECT_API_PREFIX, assertUniqueRoutes, type ProjectRoute } from "./project-routes.ts";

import {
  createLocalArtifactStore,
  ingestRunArtifact,
  listArtifacts,
  readArtifact,
  type ArtifactDeps,
  type ArtifactStore,
  type IngestDeps,
} from "../artifacts/ingest.ts";
import { downloadArtifact, type DownloadDeps } from "../artifacts/download.ts";

import {
  attachHumanArtifact,
  listHumanArtifacts,
  type HumanArtifactDeps,
} from "../work-orders/human-artifact.ts";
import {
  listHumanSubmissions,
  readHumanSubmission,
  submitHumanWork,
  type HumanSubmitDeps,
} from "../work-orders/human-submit.ts";
import { readWorkOrderBody, type WorkOrderBodyDeps } from "../work-orders/body-query.ts";
import {
  listReplacements,
  readReplacement,
  recordReplacement,
  type ReplaceDeps,
} from "../work-orders/replace-failed.ts";

import {
  finalizeRun,
  listClosureReports,
  readClosureReport,
  type FinalizeDeps,
} from "../reporting/finalize.ts";
import {
  recordProgress,
  readCurrentProgress,
  readProgressHistory,
  type RecordProgressDeps,
} from "../reporting/progress-receive.ts";
import { readRunEvents, reportRunEvents, type RunEventsDeps } from "../reporting/run-events.ts";
import {
  listRunReports,
  listWorkOrderRuns,
  type RunHistoryDeps,
} from "../reporting/history.ts";

import {
  listValidations,
  readValidation,
  recordValidation,
  type ValidationDeps,
} from "../quality/validation-receive.ts";
import {
  listCandidateEvidence,
  readCandidateEvidence,
  verifyCandidateEvidence,
  type CandidateEvidenceDeps,
} from "../quality/candidate-evidence.ts";
import {
  draftAcceptance,
  type AcceptanceDraftDeps,
} from "../quality/acceptance-draft.ts";
import {
  listAcceptanceSignatures,
  readAcceptanceSignature,
  revokeAcceptanceSignature,
  signAcceptance,
  type AcceptanceSignDeps,
} from "../quality/acceptance-sign.ts";
import {
  claimIntegration,
  listFeatureIntegrations,
  readIntegration,
  recordIntegrationReceipt,
  requestIntegration,
  resolveIntegration,
  type IntegrationDeps,
} from "../quality/integration-commands.ts";
import {
  reviewWorkOrder,
  listReviews,
  readReview,
  type ReviewDeps,
} from "../quality/review-order.ts";
import {
  getFeatureImplementationEvidence,
  type ImplementationEvidenceDeps,
} from "../features/implementation-evidence.ts";

/* ------------------------------------------------------------------ */
/* services                                                            */
/* ------------------------------------------------------------------ */

/**
 * What the evidence surface needs that is not a request.
 *
 * `store` is required, not optional: every upload route would otherwise have to
 * invent a default location, and two defaults are how a file gets written
 * somewhere nobody backs up.
 */
export interface EvidenceRouteServices extends ProjectGuardDeps {
  pool: Pool;
  store: ArtifactStore;
  /** Injected so a test can pin ids and the clock end to end. */
  newId?: () => string;
  now?: () => Date;
}

/**
 * What every module here accepts, plus this surface's two extras.
 *
 * Deliberately one flat shape rather than an intersection of eighteen `*Deps`
 * interfaces: those interfaces differ only in `readonly` and optionality, so an
 * intersection of them is not even constructible (`pool: Pool` and
 * `readonly pool: Pool` are "not identical" to the compiler). One object that
 * structurally satisfies each of them is both simpler and honest about the fact
 * that this surface passes exactly the same thing everywhere.
 */
interface EvidenceDeps {
  pool: Pool;
  store: ArtifactStore;
  services?: readonly ServiceGrant[];
  integrations?: readonly IntegrationBinding[];
  newId?: () => string;
  now?: () => Date;
}

function evidenceDeps(services: EvidenceRouteServices): EvidenceDeps {
  return {
    pool: services.pool,
    store: services.store,
    services: services.services ?? [],
    integrations: services.integrations ?? [],
    newId: services.newId,
    now: services.now,
  };
}

/** A store built from an env var, so a composition root has one obvious default. */
export function storeFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  root = process.cwd(),
): ArtifactStore {
  const configured = env["ROTARYPHONE_ARTIFACT_ROOT"];
  return createLocalArtifactStore({
    root:
      typeof configured === "string" && configured.trim() !== ""
        ? configured.trim()
        : `${root}/var/artifacts`,
  });
}

/* ------------------------------------------------------------------ */
/* reading the request                                                 */
/* ------------------------------------------------------------------ */

function pathParams(request: FastifyRequest): Record<string, string> {
  const raw = request.params;
  return typeof raw === "object" && raw !== null ? (raw as Record<string, string>) : {};
}

function pathOf(request: FastifyRequest, name: string): string {
  const value = pathParams(request)[name];
  if (typeof value !== "string" || value === "") {
    // A route that declares `:projectId` cannot reach here without one. This is a
    // wiring bug, not a client error, so it must not look like a 4xx.
    throw apiError.internal(`路由缺少路径参数 ${name}`);
  }
  return value;
}

function queryValue(request: FastifyRequest, name: string): string | undefined {
  const raw = request.query;
  if (typeof raw !== "object" || raw === null) return undefined;
  const value = (raw as Record<string, unknown>)[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw apiError.validation(`查询参数 ${name} 必须是一个字符串`, { field: name });
  }
  return value;
}

function queryNumber(request: FastifyRequest, name: string): number | undefined {
  const raw = queryValue(request, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw apiError.validation(`查询参数 ${name} 必须是数字`, { field: name });
  }
  return value;
}

function queryFlag(request: FastifyRequest, name: string): boolean | undefined {
  const raw = queryValue(request, name);
  if (raw === undefined) return undefined;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw apiError.validation(`查询参数 ${name} 只能是 true 或 false`, { field: name });
}

function bodyOf(request: FastifyRequest): Record<string, unknown> {
  const raw = request.body;
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw apiError.validation("请求体必须是一个对象");
  }
  return raw as Record<string, unknown>;
}


/**
 * The body as a module input, with this surface's own fields folded in.
 *
 * The modules validate every field themselves and say which one was wrong; the
 * cast is only because a route cannot know a module's input type better than the
 * module does. Fields the route owns (a path id, a header key) win over the body,
 * because a body must not be able to point an upload at a different order than
 * the one in the URL.
 */
function inputOf<T>(body: Record<string, unknown>, extra: Record<string, unknown> = {}): T {
  return { ...body, ...extra } as T;
}

/**
 * Which candidate the acceptance draft is about.
 *
 * `candidate` and `candidateSha` are both accepted because the RP-V06 body key is
 * `candidate` and the RP-V07 signing body key is `candidateSha`; one page reads
 * both, and an operator who copies a SHA from the signature screen into the draft
 * screen should not get "no candidate" for spelling it the same way.
 */
function candidateOf(request: FastifyRequest, body: Record<string, unknown>): string | null {
  const raw = body["candidate"] ?? body["candidateSha"] ?? queryValue(request, "candidate");
  return typeof raw === "string" && raw !== "" ? raw : null;
}

/** The key the command will be deduplicated on: header first, body as fallback. */
function keyOf(request: FastifyRequest, body: Record<string, unknown>): string | undefined {
  const fromBody = body["commandKey"];
  return commandKeyOf(request) ?? (typeof fromBody === "string" && fromBody !== "" ? fromBody : undefined);
}

/** The `Idempotency-Key` header, which the contract says retries must reuse. */
function commandKeyOf(request: FastifyRequest): string | undefined {
  const raw = request.headers["idempotency-key"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/* ------------------------------------------------------------------ */
/* bytes in, bytes out                                                 */
/* ------------------------------------------------------------------ */

/**
 * The upload body, as a stream.
 *
 * Two shapes are accepted because two callers exist: the web form posts JSON with
 * `contentBase64` (it has no multipart encoder and one dependency is one too
 * many), while a runner has the bytes and should not pay for base64. Accepting
 * both is not a fork in the logic — both end as the same `AsyncIterable` and the
 * digest is rechecked downstream either way.
 */
async function* uploadStream(request: FastifyRequest): AsyncIterable<Uint8Array> {
  const contentType = String(request.headers["content-type"] ?? "");
  if (contentType.startsWith("application/octet-stream")) {
    const raw = request.body;
    if (Buffer.isBuffer(raw)) {
      yield raw;
      return;
    }
    if (raw instanceof Uint8Array) {
      yield raw;
      return;
    }
    throw apiError.validation("二进制上传的请求体没有被解析成字节", { field: "body" });
  }

  const body = bodyOf(request);
  const encoded = body["contentBase64"];
  if (typeof encoded !== "string" || encoded.trim() === "") {
    throw apiError.validation("上传需要 contentBase64（或改用 application/octet-stream）", {
      field: "contentBase64",
    });
  }
  const bytes = Buffer.from(encoded, "base64");
  // An empty decode of a non-empty string means the client sent something that is
  // not base64; saying so here beats a digest mismatch three layers down.
  if (bytes.byteLength === 0 && encoded.trim() !== "") {
    throw apiError.validation("contentBase64 不是合法的 base64", { field: "contentBase64" });
  }
  yield new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function rawReply(
  status: number,
  headers: Record<string, string>,
  body: Buffer | string,
): { status: number; raw: true; headers: Record<string, string>; body: Buffer | string } {
  return { status, raw: true, headers, body };
}

async function drain(stream: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/* ------------------------------------------------------------------ */
/* scope checks                                                        */
/* ------------------------------------------------------------------ */

/**
 * The project a feature belongs to, or `NOT_FOUND`.
 *
 * Used only where the module's own signature cannot carry the project (an intent
 * id, a feature id). `NOT_FOUND` rather than `FORBIDDEN` on purpose: saying "that
 * feature exists but is not yours" is the same disclosure as the guard's own
 * answer for a non-member.
 */
async function featureProject(pool: Pool, featureId: string): Promise<string> {
  const result = await pool.query<{ project_id: string }>(
    "SELECT project_id FROM features WHERE id = $1::uuid",
    [featureId],
  );
  const row = result.rows[0];
  if (row === undefined) throw apiError.notFound("功能不存在或无权访问");
  return row.project_id;
}

async function intentProject(pool: Pool, intentId: string): Promise<string> {
  const result = await pool.query<{ project_id: string }>(
    "SELECT project_id FROM integration_intents WHERE id = $1::uuid",
    [intentId],
  );
  const row = result.rows[0];
  if (row === undefined) throw apiError.notFound("集成意图不存在或无权访问");
  return row.project_id;
}

function sameScope(projectId: string, actual: string): void {
  if (projectId.toLowerCase() !== actual.toLowerCase()) {
    throw apiError.notFound("不存在或无权访问");
  }
}

/* ------------------------------------------------------------------ */
/* the report revisions a reader can open                              */
/* ------------------------------------------------------------------ */

interface ReportRevisionRow {
  revision: number;
  sha256: string;
  structured: unknown;
  author: string;
  created_at: Date;
}

/**
 * Every saved acceptance report for a feature, newest first.
 *
 * Read straight from `document_revisions` rather than through the document
 * module: the page needs the *draft payload* of each revision, and the document
 * module's read path returns bodies meant for editing. The candidate and evidence
 * hash live in `structured.acceptanceDraft`, written by RP-V06.
 */
async function readReportRevisions(
  pool: Pool,
  projectId: string,
  featureId: string,
): Promise<unknown[]> {
  const document = await pool.query<{ id: string; current_rev: number }>(
    "SELECT id, current_rev FROM documents WHERE project_id = $1::uuid AND feature_id = $2::uuid AND kind = 'acceptance_report'",
    [projectId, featureId],
  );
  const doc = document.rows[0];
  if (doc === undefined) return [];

  const revisions = await pool.query<ReportRevisionRow>(
    `SELECT rev AS revision, sha256, structured, author, created_at
       FROM document_revisions
      WHERE document_id = $1::uuid
      ORDER BY rev DESC`,
    [doc.id],
  );

  return revisions.rows.map((row) => {
    const structured =
      typeof row.structured === "object" && row.structured !== null
        ? (row.structured as Record<string, unknown>)
        : {};
    const draft =
      typeof structured["acceptanceDraft"] === "object" && structured["acceptanceDraft"] !== null
        ? (structured["acceptanceDraft"] as Record<string, unknown>)
        : {};
    return {
      revision: row.revision,
      sha256: row.sha256,
      candidateSha: textOr(draft["candidateSha"], ""),
      evidenceHash: textOr(draft["evidenceHash"], ""),
      generatedAt: textOr(draft["generatedAt"], row.created_at.toISOString()),
      generatedBy: textOr(draft["generatedBy"], row.author),
      summary: draft["summary"] ?? {},
      current: row.revision === doc.current_rev,
    };
  });
}

/**
 * 去掉只在模块内部有意义的字段。
 *
 * 现在只有 `storageKey` 一个，但把它做成显式投影而不是「记得别返回那个字段」：
 * 后者每加一个读接口就要重新想一次。
 */
function publicArtifact<T extends { storageKey?: unknown }>(record: T): Omit<T, "storageKey"> {
  const { storageKey: _omitted, ...rest } = record;
  void _omitted;
  return rest;
}

function textOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value !== "" ? value : fallback;
}

/* ------------------------------------------------------------------ */
/* the route table                                                     */
/* ------------------------------------------------------------------ */

type Handler = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

export function buildEvidenceRoutes(services: EvidenceRouteServices): ProjectRoute[] {
  const deps = evidenceDeps(services);

  const projectId = (request: FastifyRequest): string => pathOf(request, "projectId");
  const workOrderId = (request: FastifyRequest): string => pathOf(request, "workOrderId");
  const runId = (request: FastifyRequest): string => pathOf(request, "runId");
  const featureId = (request: FastifyRequest): string => pathOf(request, "featureId");

  async function scopedFeature(request: FastifyRequest): Promise<string> {
    const id = featureId(request);
    sameScope(projectId(request), await featureProject(services.pool, id));
    return id;
  }

  async function scopedIntent(request: FastifyRequest): Promise<string> {
    const id = pathOf(request, "intentId");
    sameScope(projectId(request), await intentProject(services.pool, id));
    return id;
  }

  const routes: ProjectRoute[] = [
    /* ---------------- artifacts: human evidence ---------------- */
    {
      method: "POST",
      path: "/projects/:projectId/work-orders/:workOrderId/artifacts",
      purpose: "人工上传本单证据",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const body = bodyOf(request);
        const result = await attachHumanArtifact(
          deps,
          principal,
          projectId(request),
          uploadStream(request),
          inputOf<Record<string, unknown>>(body, { workOrderId: workOrderId(request) }) as never,
        );
        return {
          status: result.reused || result.replayed ? 200 : 201,
          result: {
            artifact: result.artifact,
            duplicate: result.reused,
            reused: result.reused,
            replayed: result.replayed,
            discardedBytes: result.discardedBytes,
            projectBytesRemaining: result.projectBytesRemaining,
            orderBytesRemaining: result.orderBytesRemaining,
          },
        };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/work-orders/:workOrderId/artifacts",
      purpose: "本单的人工证据",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return listHumanArtifacts(deps, principal, projectId(request), workOrderId(request));
      },
    },

    /* ---------------- artifacts: runner evidence ---------------- */
    {
      method: "POST",
      path: "/projects/:projectId/runs/:runId/artifacts",
      purpose: "执行者上传运行制品",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const body = bodyOf(request);
        const result = await ingestRunArtifact(
          deps,
          principal,
          uploadStream(request),
          inputOf<Record<string, unknown>>(body, { runId: runId(request) }) as never,
        );
        return {
          status: result.reused ? 200 : 201,
          result: {
            artifact: result.artifact,
            duplicate: result.reused,
            reused: result.reused,
            discardedBytes: result.discardedBytes,
          },
        };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/artifacts",
      purpose: "制品清单",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const artifacts = await listArtifacts(deps, principal, projectId(request), {
          runId: queryValue(request, "runId"),
          workOrderId: queryValue(request, "workOrderId"),
          kind: queryValue(request, "kind") as never,
          state: queryValue(request, "state") as never,
          limit: queryNumber(request, "limit"),
        });
        // 对外的制品记录不含内部存储键。那是受控存储里的布局信息，
        // `download.ts` 一开头就写明「HTTP 层拿到这个对象就够了」；把键送出去
        // 会把内部命名规则变成可利用的线索。
        return { artifacts: artifacts.map(publicArtifact) };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/artifacts/:artifactId",
      purpose: "单个制品的台账信息（不含字节）",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return publicArtifact(
          await readArtifact(deps, principal, projectId(request), pathOf(request, "artifactId")),
        );
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/artifacts/:artifactId/content",
      purpose: "下载制品字节",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const download = await downloadArtifact(
          deps,
          principal,
          projectId(request),
          pathOf(request, "artifactId"),
          { inline: queryFlag(request, "inline") ?? false },
        );
        const bytes = await drain(download.open());
        return rawReply(200, { ...download.headers }, bytes);
      },
    },

    /* ---------------- closures ---------------- */
    {
      method: "POST",
      path: "/projects/:projectId/runs/:runId/finalize",
      purpose: "执行者提交结单",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const body = bodyOf(request);
        const result = await finalizeRun(deps, principal, runId(request), body as never);
        return { status: 201, result };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/runs/:runId/closure",
      purpose: "本运行的结单",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const closure = await readClosureReport(deps, principal, runId(request));
        return { closure };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/work-orders/:workOrderId/closures",
      purpose: "本单的各次结单",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const closures = await listClosureReports(
          deps,
          principal,
          projectId(request),
          workOrderId(request),
          {
            limit: queryNumber(request, "limit"),
            state: queryValue(request, "state") as never,
          },
        );
        return { closures };
      },
    },

    /* ---------------- run activity and progress ---------------- */
    {
      method: "POST",
      path: "/projects/:projectId/runs/:runId/events",
      purpose: "执行者上报运行活动",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const result = await reportRunEvents(
          deps,
          principal,
          runId(request),
          bodyOf(request) as never,
        );
        return { status: 201, result };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/runs/:runId/events",
      purpose: "运行活动",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return readRunEvents(deps, principal, runId(request), {
          after: queryValue(request, "after"),
          limit: queryNumber(request, "limit"),
        });
      },
    },
    {
      method: "POST",
      path: "/projects/:projectId/runs/:runId/progress",
      purpose: "执行者上报进度",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const result = await recordProgress(deps, principal, runId(request), bodyOf(request) as never);
        return { status: 201, result };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/work-orders/:workOrderId/progress",
      purpose: "本单当前进度",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const progress = await readCurrentProgress(
          deps,
          principal,
          projectId(request),
          workOrderId(request),
        );
        return { progress };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/work-orders/:workOrderId/progress/history",
      purpose: "本单进度历史",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return readProgressHistory(deps, principal, workOrderId(request), {
          limit: queryNumber(request, "limit"),
          runId: queryValue(request, "runId"),
        });
      },
    },

    /* ---------------- runs and reports ---------------- */
    {
      method: "GET",
      path: "/projects/:projectId/work-orders/:workOrderId/runs",
      purpose: "本单各次运行",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const raw = queryValue(request, "states") ?? queryValue(request, "state");
        return listWorkOrderRuns(deps, principal, projectId(request), workOrderId(request), {
          states: raw === undefined ? undefined : (raw.split(",").map((s) => s.trim()) as never),
          cursor: queryValue(request, "cursor"),
          limit: queryNumber(request, "limit"),
        });
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/runs/:runId/reports",
      purpose: "本次运行的历史报告",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return listRunReports(deps, principal, runId(request), {
          cursor: queryValue(request, "cursor"),
          limit: queryNumber(request, "limit"),
          projectId: projectId(request),
        });
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/runs/:runId/changes",
      purpose: "本次运行的文件变更清单",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const closure = await readClosureReport(deps, principal, runId(request));
        // The list is the *observed* paths, never the agent's own claim: the claim
        // is stored beside it and shown as a claim, because "I changed these files"
        // and "these files changed" are different sentences.
        const changes = (closure?.observedPaths ?? []).map((path) => ({ path }));
        return {
          runId: runId(request),
          baseSha: closure?.baseSha ?? null,
          candidateSha: closure?.candidateSha ?? null,
          changes,
          claimedOnly: closure?.pathDiscrepancy.claimedOnly ?? [],
          observedOnly: closure?.pathDiscrepancy.observedOnly ?? [],
          source: "observed",
        };
      },
    },

    /* ---------------- human work: body, submission, review ---------------- */
    {
      method: "GET",
      path: "/projects/:projectId/work-orders/:workOrderId/body",
      purpose: "工单正文三段投影",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return readWorkOrderBody(deps, principal, projectId(request), workOrderId(request));
      },
    },
    {
      method: "POST",
      path: "/projects/:projectId/work-orders/:workOrderId/human-submit",
      purpose: "人工交付提交审核",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const body = bodyOf(request);
        const result = await submitHumanWork(
          deps,
          principal,
          projectId(request),
          workOrderId(request),
          inputOf<Record<string, unknown>>(body, { commandKey: keyOf(request, body) }) as never,
        );
        return { status: result.duplicate || result.replayed ? 200 : 201, result };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/work-orders/:workOrderId/submissions",
      purpose: "本单的人工交付提交记录",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const submissions = await listHumanSubmissions(
          deps,
          principal,
          projectId(request),
          workOrderId(request),
          { limit: queryNumber(request, "limit") },
        );
        return { submissions };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/work-orders/:workOrderId/submissions/:submissionId",
      purpose: "单次人工提交",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const submission = await readHumanSubmission(
          deps,
          principal,
          projectId(request),
          pathOf(request, "submissionId"),
        );
        return { submission };
      },
    },
    {
      method: "POST",
      path: "/projects/:projectId/work-orders/:workOrderId/review",
      purpose: "交付审核",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const body = bodyOf(request);
        const result = await reviewWorkOrder(
          deps,
          principal,
          projectId(request),
          workOrderId(request),
          inputOf<Record<string, unknown>>(body, { commandKey: keyOf(request, body) }) as never,
        );
        return { status: result.replayed ? 200 : 201, result };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/work-orders/:workOrderId/reviews",
      purpose: "本单的审核记录",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return listReviews(deps, principal, projectId(request), workOrderId(request), {
          limit: queryNumber(request, "limit"),
        });
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/work-orders/:workOrderId/reviews/:reviewId",
      purpose: "单条审核记录",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const review = await readReview(
          deps,
          principal,
          projectId(request),
          pathOf(request, "reviewId"),
        );
        return { review };
      },
    },

    /* ---------------- replacements ---------------- */
    {
      method: "POST",
      path: "/projects/:projectId/work-orders/:workOrderId/replacement",
      purpose: "登记失败单的替代关系",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const body = bodyOf(request);
        const result = await recordReplacement(
          deps,
          principal,
          projectId(request),
          workOrderId(request),
          inputOf<Record<string, unknown>>(body, { commandKey: keyOf(request, body) }) as never,
        );
        return { status: result.duplicate || result.replayed ? 200 : 201, result };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/work-orders/:workOrderId/replacement",
      purpose: "本单的替代关系",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return readReplacement(deps, principal, projectId(request), workOrderId(request));
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/replacements",
      purpose: "项目内的替代关系",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const replacements = await listReplacements(deps, principal, projectId(request), {
          limit: queryNumber(request, "limit"),
        });
        return { replacements };
      },
    },

    /* ---------------- validation results ---------------- */
    {
      method: "POST",
      path: "/projects/:projectId/runs/:runId/validations",
      purpose: "受信验证器登记测试结果",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const result = await recordValidation(deps, principal, runId(request), bodyOf(request) as never);
        return { status: result.replayed ? 200 : 201, result };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/runs/:runId/validations",
      purpose: "本次运行的测试结果",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const validation = await readValidation(deps, principal, runId(request));
        return { validation };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/work-orders/:workOrderId/validations",
      purpose: "本单的测试结果",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const validations = await listValidations(
          deps,
          principal,
          projectId(request),
          workOrderId(request),
          {
            runId: queryValue(request, "runId"),
            candidateSha: queryValue(request, "candidateSha"),
            limit: queryNumber(request, "limit"),
          },
        );
        return { validations };
      },
    },

    /* ---------------- candidate evidence ---------------- */
    {
      method: "POST",
      path: "/projects/:projectId/closures/:closureId/evidence",
      purpose: "校验结单候选并登记证据",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const body = bodyOf(request);
        const result = await verifyCandidateEvidence(deps, principal, projectId(request), {
          ...(body as Record<string, never>),
          closureId: pathOf(request, "closureId"),
          commandKey: commandKeyOf(request) ?? (body["commandKey"] as string | undefined),
        });
        return { status: result.status, result };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/closures/:closureId/evidence",
      purpose: "某次结单的候选证据",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const evidence = await readCandidateEvidence(
          deps,
          principal,
          projectId(request),
          pathOf(request, "closureId"),
        );
        return { evidence };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/work-orders/:workOrderId/evidence",
      purpose: "本单的候选证据清单",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        return listCandidateEvidence(deps, principal, projectId(request), workOrderId(request), {
          limit: queryNumber(request, "limit"),
        });
      },
    },

    /* ---------------- acceptance ---------------- */
    {
      method: "POST",
      path: "/projects/:projectId/features/:featureId/acceptance/draft",
      purpose: "生成验收报告草稿",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const body = bodyOf(request);
        const feature = await scopedFeature(request);
        const draft = await draftAcceptance(deps, principal, projectId(request), feature, {
          candidate: candidateOf(request, body),
          commandKey: commandKeyOf(request) ?? (body["commandKey"] as string | undefined),
        });
        return { status: draft.reused ? 200 : 201, draft };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/features/:featureId/acceptance/draft",
      purpose: "当前验收报告",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const feature = await scopedFeature(request);
        const draft = await draftAcceptance(deps, principal, projectId(request), feature, {
          candidate: queryValue(request, "candidate"),
        });
        return draft;
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/features/:featureId/acceptance/revisions",
      purpose: "历史验收报告",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const feature = await scopedFeature(request);
        // Rule 2 of this module says the module decides who may look. This one
        // took only a pool, so any authenticated caller could read every
        // project's acceptance reports by name — `featureId` is a UUID, but
        // enumeration is not the barrier, authorisation is.
        await requireProjectRole(deps, principal, projectId(request), DOCUMENT_READ_PERMISSION);
        const revisions = await readReportRevisions(services.pool, projectId(request), feature);
        return { revisions };
      },
    },
    {
      method: "POST",
      path: "/projects/:projectId/features/:featureId/acceptance/sign",
      purpose: "签署验收报告",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const body = bodyOf(request);
        const feature = await scopedFeature(request);
        const result = await signAcceptance(
          deps,
          principal,
          projectId(request),
          feature,
          inputOf<Record<string, unknown>>(body, { commandKey: keyOf(request, body) }) as never,
        );
        return { status: result.replayed ? 200 : 201, result };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/features/:featureId/acceptance/signatures",
      purpose: "本功能的签署记录",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const feature = await scopedFeature(request);
        return listAcceptanceSignatures(deps, principal, projectId(request), feature, {
          candidateSha: queryValue(request, "candidateSha"),
        });
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/acceptance/signatures/:signatureId",
      purpose: "单条签署记录",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const signature = await readAcceptanceSignature(
          deps,
          principal,
          projectId(request),
          pathOf(request, "signatureId"),
        );
        return { signature };
      },
    },
    {
      method: "POST",
      path: "/projects/:projectId/acceptance/signatures/:signatureId/revoke",
      purpose: "撤销签署",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const body = bodyOf(request);
        const result = await revokeAcceptanceSignature(
          deps,
          principal,
          projectId(request),
          pathOf(request, "signatureId"),
          inputOf<Record<string, unknown>>(body, { commandKey: keyOf(request, body) }) as never,
        );
        return { status: 201, result };
      },
    },

    /* ---------------- implementation evidence ---------------- */
    {
      method: "GET",
      path: "/projects/:projectId/features/:featureId/implementation-evidence",
      purpose: "已核验的实现入口",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const feature = await scopedFeature(request);
        return getFeatureImplementationEvidence(deps, principal, projectId(request), feature, {
          candidate: queryValue(request, "candidate"),
          limit: queryNumber(request, "limit"),
        });
      },
    },

    /* ---------------- integration ---------------- */
    {
      method: "POST",
      path: "/projects/:projectId/features/:featureId/integrations",
      purpose: "申请集成",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const body = bodyOf(request);
        const feature = await scopedFeature(request);
        const result = await requestIntegration(
          deps,
          principal,
          feature,
          inputOf<Record<string, unknown>>(body, { commandKey: keyOf(request, body) }) as never,
        );
        return { status: result.replayed ? 200 : 202, result };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/features/:featureId/integrations",
      purpose: "本功能的集成意图",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const feature = await scopedFeature(request);
        const intents = await listFeatureIntegrations(deps, principal, feature, {
          state: queryValue(request, "state") as never,
          limit: queryNumber(request, "limit"),
        });
        return { intents };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/integrations/:intentId",
      purpose: "单条集成意图",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const intent = await scopedIntent(request);
        return readIntegration(deps, principal, intent);
      },
    },
    {
      method: "POST",
      path: "/projects/:projectId/integrations/:intentId/resolve",
      purpose: "人工裁决待定意图",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const body = bodyOf(request);
        const intent = await scopedIntent(request);
        const result = await resolveIntegration(
          deps,
          principal,
          intent,
          inputOf<Record<string, unknown>>(body, { commandKey: keyOf(request, body) }) as never,
        );
        return { status: result.replayed ? 200 : 201, result };
      },
    },
    {
      method: "POST",
      path: "/projects/:projectId/runner/integrations/claim",
      purpose: "受信服务领取集成执行",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const result = await claimIntegration(deps, principal, bodyOf(request) as never);
        // An empty queue is a normal round for a polling service, so it is a 200
        // with `claim: null`, never a 4xx that would look like a failure in logs.
        return { status: result.claim === null ? 200 : 201, result };
      },
    },
    {
      method: "POST",
      path: "/projects/:projectId/runner/integrations/:intentId/receipt",
      purpose: "受信服务上报集成回执",
      handler: async (request) => {
        const principal = requirePrincipal(request);
        const intent = await scopedIntent(request);
        const result = await recordIntegrationReceipt(deps, principal, intent, bodyOf(request) as never);
        return { status: 201, result };
      },
    },
  ];

  return routes;
}

/**
 * Mount the evidence surface.
 *
 * Separate plugin scope from the project surface on purpose: two plugins each
 * mounting `/api/v1` is fine, and it keeps "which file owns this path" answerable
 * by looking at one registration call.
 */
export function registerEvidenceRoutes(app: FastifyInstance, services: EvidenceRouteServices): void {
  const routes = buildEvidenceRoutes(services);
  assertUniqueRoutes(routes);

  void app.register(
    async (instance: FastifyInstance) => {
      for (const route of routes) {
        instance.route({
          method: route.method,
          url: `${PROJECT_API_PREFIX}${route.path}`,
          handler: async (request, reply) =>
            sendHandlerResult(reply, await route.handler(request, reply)),
        });
      }
    },
    { name: "evidence-routes" },
  );
}

export function describeEvidenceRoutes(services: EvidenceRouteServices): string[] {
  return buildEvidenceRoutes(services).map((route) => `${route.method} ${PROJECT_API_PREFIX}${route.path}`);
}

/* ------------------------------------------------------------------ */
/* sending                                                             */
/* ------------------------------------------------------------------ */

interface RawReplyShape {
  status: number;
  raw: true;
  headers: Record<string, string>;
  body: Buffer | string;
}

function isRawReply(value: unknown): value is RawReplyShape {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { raw?: unknown }).raw === true &&
    typeof (value as { body?: unknown }).body !== "undefined"
  );
}

/**
 * Same contract as the project surface: `status` is lifted out of the body.
 *
 * A body carrying its own HTTP status is the kind of thing a client starts
 * trusting instead of the status line, and then a proxy rewrites one of them.
 */
function sendHandlerResult(reply: FastifyReply, result: unknown): unknown {
  if (isRawReply(result)) {
    for (const [name, value] of Object.entries(result.headers)) reply.header(name, value);
    return reply.code(result.status).send(result.body);
  }
  if (typeof result === "object" && result !== null && "status" in result) {
    const record = result as Record<string, unknown>;
    const status = record.status;
    if (typeof status === "number") {
      const { status: _ignored, ...rest } = record;
      return reply.code(status).send(rest);
    }
  }
  return result;
}

/** Re-exported so a composition root does not reach into the artifacts module for one type. */
export type { ArtifactStore };
export type EvidenceHandler = Handler;
