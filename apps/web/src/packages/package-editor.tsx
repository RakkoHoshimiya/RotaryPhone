/**
 * Editing and publishing a task package: pick the work orders of the current
 * feature, see exactly what publishing would freeze, then publish once.
 *
 * The six rules this page exists to get right:
 *
 * 1. **The preview is the thing being published.** Blockers are computed from
 *    the same selection that goes into the request, and the publish button is
 *    disabled while any blocker stands. The server re-checks all of it — this
 *    page exists so people find out *before* they press the button, not after.
 * 2. **A double click is one publication.** Publishing mints a command key once
 *    and keeps it across retries: the second press of the same intent replays
 *    the first, and the receipt returns the revision that already exists.
 *    Rotating the key on every click is how one package becomes two revisions.
 * 3. **The revision number is not ours to invent.** The server answers with the
 *    revision it wrote; the page shows that and refetches the history, rather
 *    than guessing "last + 1" and showing a number nobody wrote.
 * 4. **History stays reachable.** Published revisions are listed newest first
 *    with their digest; a package that has been published before still shows
 *    every earlier revision while the next one is being edited.
 * 5. **Missing documents are named, not summarised.** "缺少已批准文档" wastes
 *    the reader's time; "缺少已批准的实施方案" tells them which approval to go
 *    get. The mapping is mirrored from the server so the block appears before a
 *    round trip — the server stays the authority.
 * 6. **Superseded packages are read-only here.** A package that a newer revision
 *    replaced cannot be published again; the page says so instead of letting
 *    someone fill in a form that will be refused.
 */
import { useCallback, useMemo, useRef, useState, type ReactElement } from "react";
import { useQuery } from "@tanstack/react-query";

import {
  ApiRequestError,
  DEFAULT_BASE_PREFIX,
  isApiRequestError,
  toDisplayMessage,
} from "../lib/http.ts";
import type { ShellRoute } from "../shell.tsx";

// --- vocabulary ------------------------------------------------------------

export const PACKAGE_KINDS = ["planning", "delivery", "change"] as const;
export type PackageKind = (typeof PACKAGE_KINDS)[number];

export const PACKAGE_KIND_LABELS: Readonly<Record<PackageKind, string>> = {
  planning: "规划任务包",
  delivery: "交付任务包",
  change: "变更任务包",
};

export const PACKAGE_STATES = ["draft", "published", "superseded"] as const;
export type PackageState = (typeof PACKAGE_STATES)[number];

export const PACKAGE_STATE_LABELS: Readonly<Record<PackageState, string>> = {
  draft: "草稿",
  published: "已发布",
  superseded: "已被替代",
};

/** Which work-order types each kind may contain; mirrors the API's rule. */
export const KINDS_ACCEPT: Readonly<Record<PackageKind, readonly string[]>> = {
  planning: ["design"],
  delivery: ["development", "test", "acceptance"],
  change: ["development", "test", "acceptance"],
};

/** Document kinds a package cannot be published without — same table as the API. */
export const REQUIRED_DOCUMENTS: Readonly<Record<PackageKind, readonly string[]>> = {
  planning: ["requirement"],
  delivery: ["requirement", "plan"],
  change: ["requirement", "plan"],
};

export const DOCUMENT_KIND_LABELS: Readonly<Record<string, string>> = {
  requirement: "需求文档",
  plan: "实施方案",
  acceptance_report: "验收报告",
};

/** Kinds that freeze a verification profile, because they contain verification work. */
export const KINDS_WITH_VERIFICATION: readonly PackageKind[] = ["delivery", "change"];
/** Kinds that must record who maintains the cases and who approved the rule change. */
export const KINDS_REQUIRING_PILOT: readonly PackageKind[] = ["change"];

export const MAX_PACKAGE_ITEMS = 50;
export const PACKAGE_EDITOR_QUERY_KEY = ["packages", "editor"] as const;

/** Work-order states that may enter a package: drafts, or this package's own ready orders. */
export const PACKAGEABLE_STATES = ["draft", "ready"] as const;

// --- shapes ----------------------------------------------------------------

export interface PackageCandidate {
  workOrderId: string;
  key: string;
  number: number;
  type: string;
  title: string;
  state: string;
  /** True when an earlier revision of *this* package already published it. */
  publishedInPackage?: boolean;
}

export interface ApprovedDocument {
  documentId: string;
  kind: string;
  revision: number;
  sha256: string;
}

export interface VerificationProfile {
  profileRev: number;
  imageDigest: string;
  suiteRef: string;
  requiredAssertions: readonly string[];
}

export interface PackageDraft {
  id: string;
  projectId: string;
  featureId: string;
  kind: PackageKind;
  state: PackageState;
  revision: number;
  version: number;
  items: PackageCandidate[];
}

export interface PublicationSummary {
  id: string;
  packageId: string;
  revision: number;
  sha256: string;
  publishedBy: string;
  publishedAt: string;
  orderCount: number;
  documentCount: number;
  readyCount: number;
}

// --- the preview -----------------------------------------------------------

export interface Blocker {
  code:
    | "no-items"
    | "too-many-items"
    | "wrong-type"
    | "unpublishable-state"
    | "missing-document"
    | "missing-verification"
    | "missing-assertions"
    | "missing-pilot"
    | "superseded"
    | "package-needed";
  message: string;
  field?: string;
  workOrderId?: string;
}

export interface PreviewInput {
  kind: PackageKind;
  candidates: readonly PackageCandidate[];
  selected: readonly string[];
  approvedDocuments: readonly ApprovedDocument[];
  verification?: VerificationProfile | null;
  pilot?: { caseMaintainer: string; ruleChangeApprover: string } | null;
  packageState?: PackageState | null;
  /** True when the feature has no draft package yet — the first publish must create one. */
  hasDraft?: boolean;
}

export interface PackagePreview {
  kind: PackageKind;
  kindLabel: string;
  items: PackageCandidate[];
  blockers: Blocker[];
  /** Non-blocking notes worth showing beside the button. */
  notes: string[];
  missingDocuments: string[];
  requiredDocuments: readonly string[];
  needsVerification: boolean;
  needsPilot: boolean;
  canPublish: boolean;
  orderCount: number;
  documentCount: number;
}

/**
 * Work out what publishing this selection would do, and what stops it.
 *
 * Everything here mirrors a server rule on purpose: the same answer arrives from
 * the API, but a person who just approved the plan should not have to press a
 * button to learn the page was already fine.
 */
export function previewPackage(input: PreviewInput): PackagePreview {
  const kind = input.kind;
  const kindLabel = PACKAGE_KIND_LABELS[kind] ?? kind;
  const selectedSet = new Set(input.selected);
  const items = input.candidates.filter((candidate) => selectedSet.has(candidate.workOrderId));
  const blockers: Blocker[] = [];
  const notes: string[] = [];
  const accepted = KINDS_ACCEPT[kind] ?? [];

  if (input.packageState === "superseded") {
    blockers.push({
      code: "superseded",
      message: "这个任务包已被新修订替代，不能再发布；请从当前草稿重建。",
    });
  }

  if (items.length === 0) {
    blockers.push({ code: "no-items", message: "还没有选中任何工单。", field: "workOrderIds" });
  }
  if (items.length > MAX_PACKAGE_ITEMS) {
    blockers.push({
      code: "too-many-items",
      message: `一个任务包最多 ${MAX_PACKAGE_ITEMS} 张工单，当前选了 ${items.length} 张。`,
      field: "workOrderIds",
    });
  }

  for (const item of items) {
    if (!accepted.includes(item.type)) {
      blockers.push({
        code: "wrong-type",
        message: `${item.key} 是「${item.type}」工单，${kindLabel}只接收 ${accepted.join(" / ")}。`,
        field: "workOrderIds",
        workOrderId: item.workOrderId,
      });
      continue;
    }
    // A draft may enter for the first publication; a ready order only when this
    // same package already published it. Anything else is somebody else's move.
    const republished = item.state === "ready" && item.publishedInPackage === true;
    if (item.state !== "draft" && !republished) {
      blockers.push({
        code: "unpublishable-state",
        message: `${item.key} 处于「${item.state}」，只有草稿工单（或本包上一修订已发布的工单）可以被打包发布。`,
        field: "workOrderIds",
        workOrderId: item.workOrderId,
      });
    }
  }

  const present = new Set(input.approvedDocuments.map((document) => document.kind));
  const required = REQUIRED_DOCUMENTS[kind] ?? [];
  const missingDocuments = required.filter((documentKind) => !present.has(documentKind));
  for (const documentKind of missingDocuments) {
    blockers.push({
      code: "missing-document",
      message:
        kind === "planning"
          ? `缺少已批准的${DOCUMENT_KIND_LABELS[documentKind] ?? documentKind}，规划任务包不能发布。`
          : `缺少已批准的${DOCUMENT_KIND_LABELS[documentKind] ?? documentKind}，交付任务包需要需求与实施方案都批准过。`,
      field: "documents",
    });
  }

  const needsVerification = KINDS_WITH_VERIFICATION.includes(kind);
  if (needsVerification) {
    if (input.verification === null || input.verification === undefined) {
      blockers.push({
        code: "missing-verification",
        message:
          "这个任务包包含测试或验收工作，但项目还没有登记验证配置；没有配置就发布，等于声称有覆盖却没有任何检查。",
        field: "verification",
      });
    } else if (input.verification.requiredAssertions.length === 0) {
      blockers.push({
        code: "missing-assertions",
        message: "验证配置没有列出必选断言；空清单会让「全部覆盖」在没有检查的情况下成立。",
        field: "verification",
      });
    }
  }

  const needsPilot = KINDS_REQUIRING_PILOT.includes(kind);
  if (needsPilot) {
    const pilot = input.pilot ?? null;
    if (pilot === null || pilot.caseMaintainer.trim() === "" || pilot.ruleChangeApprover.trim() === "") {
      blockers.push({
        code: "missing-pilot",
        message: "变更任务包必须记录试点信息：独立用例维护人与测试规则变更批准人。",
        field: "pilot",
      });
    } else if (pilot.caseMaintainer.trim() === pilot.ruleChangeApprover.trim()) {
      notes.push("用例维护人与规则变更批准人是同一个人；试点要求两个角色分开。");
    }
  }

  const documents = input.approvedDocuments.filter((document) => required.includes(document.kind));
  if (items.length > 0) {
    notes.push(`本次发布将冻结 ${items.length} 张工单与 ${documents.length} 份已批准文档。`);
  }

  return {
    kind,
    kindLabel,
    items,
    blockers,
    notes,
    missingDocuments,
    requiredDocuments: required,
    needsVerification,
    needsPilot,
    canPublish: blockers.length === 0,
    orderCount: items.length,
    documentCount: documents.length,
  };
}

/** Work orders of a feature that this kind may offer at all, in board order. */
export function candidatesFor(kind: PackageKind, candidates: readonly PackageCandidate[]): PackageCandidate[] {
  const accepted = KINDS_ACCEPT[kind] ?? [];
  return [...candidates]
    .filter((candidate) => accepted.includes(candidate.type))
    .sort((left, right) => left.number - right.number);
}

/** Toggle one work order, refusing to grow past the cap. */
export function toggleSelection(selected: readonly string[], workOrderId: string): string[] {
  if (selected.includes(workOrderId)) return selected.filter((id) => id !== workOrderId);
  if (selected.length >= MAX_PACKAGE_ITEMS) return [...selected];
  return [...selected, workOrderId];
}

// --- history ---------------------------------------------------------------

export function describeHistory(publications: readonly PublicationSummary[]): Array<PublicationSummary & { revLabel: string; hashShort: string }> {
  return [...publications]
    .sort((left, right) => right.revision - left.revision)
    .map((publication) => ({
      ...publication,
      revLabel: `r${publication.revision}`,
      hashShort: publication.sha256.slice(0, 12),
    }));
}

// --- command keys ----------------------------------------------------------

/**
 * Mint a command key once per publishing intent.
 *
 * The key is what makes "press again" a replay instead of a second revision, so
 * it must survive a retry and only change after the server has answered.
 */
export function mintCommandKey(prefix = "pkg"): string {
  const crypto = globalThis.crypto as Crypto | undefined;
  if (crypto !== undefined && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// --- normalising -----------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}
function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}
function isPackageKind(value: unknown): value is PackageKind {
  return typeof value === "string" && (PACKAGE_KINDS as readonly string[]).includes(value);
}
function isPackageState(value: unknown): value is PackageState {
  return typeof value === "string" && (PACKAGE_STATES as readonly string[]).includes(value);
}

export function normalizeCandidate(raw: unknown): PackageCandidate | null {
  const record = asRecord(raw);
  const workOrderId = asString(record.workOrderId);
  if (workOrderId === "") return null;
  return {
    workOrderId,
    key: asString(record.key, "WO-???"),
    number: typeof record.number === "number" ? record.number : 0,
    type: asString(record.type, "development"),
    title: asString(record.title, "未命名工单"),
    state: asString(record.state, "draft"),
    publishedInPackage: record.publishedInPackage === true,
  };
}

export function normalizeDocument(raw: unknown): ApprovedDocument | null {
  const record = asRecord(raw);
  const documentId = asString(record.documentId);
  const kind = asString(record.kind);
  if (documentId === "" || kind === "") return null;
  return {
    documentId,
    kind,
    revision: typeof record.revision === "number" ? record.revision : 0,
    sha256: asString(record.sha256),
  };
}

export function normalizePackageDraft(raw: unknown): PackageDraft | null {
  const record = asRecord(raw);
  const id = asString(record.id);
  if (id === "") return null;
  const rawItems = Array.isArray(record.items) ? record.items : [];
  const items: PackageCandidate[] = [];
  for (const entry of rawItems) {
    const candidate = normalizeCandidate(entry);
    if (candidate !== null) items.push(candidate);
  }
  items.sort((left, right) => left.number - right.number);
  return {
    id,
    projectId: asString(record.projectId),
    featureId: asString(record.featureId),
    kind: isPackageKind(record.kind) ? record.kind : "delivery",
    state: isPackageState(record.state) ? record.state : "draft",
    revision: typeof record.revision === "number" ? record.revision : 0,
    version: typeof record.version === "number" ? record.version : 0,
    items,
  };
}

export function normalizePublication(raw: unknown): PublicationSummary | null {
  const record = asRecord(raw);
  const id = asString(record.id);
  const revision = record.revision;
  if (id === "" || typeof revision !== "number" || revision <= 0) return null;
  const snapshot = asRecord(record.snapshot);
  const orders = Array.isArray(snapshot.orders) ? snapshot.orders.length : 0;
  const documents = Array.isArray(snapshot.documents) ? snapshot.documents.length : 0;
  const readyIds = Array.isArray(record.readyIds) ? record.readyIds.length : 0;
  return {
    id,
    packageId: asString(record.packageId),
    revision,
    sha256: asString(record.sha256),
    publishedBy: asString(record.publishedBy, "未知"),
    publishedAt: asString(record.publishedAt),
    orderCount: orders,
    documentCount: documents,
    readyCount: readyIds,
  };
}

export function normalizePublicationList(raw: unknown): PublicationSummary[] {
  const rows = Array.isArray(raw) ? raw : Array.isArray(asRecord(raw).publications) ? (asRecord(raw).publications as unknown[]) : [];
  const result: PublicationSummary[] = [];
  const seen = new Set<number>();
  for (const row of rows) {
    const publication = normalizePublication(row);
    if (publication === null || seen.has(publication.revision)) continue;
    seen.add(publication.revision);
    result.push(publication);
  }
  return result.sort((left, right) => right.revision - left.revision);
}

// --- failures --------------------------------------------------------------

export interface PackageEditorFailure {
  message: string;
  kind: "signed-out" | "not-visible" | "not-ready" | "conflict" | "offline" | "server" | "unknown";
  retryable: boolean;
  /** What was missing, when the API says so — shown verbatim, it names the fix. */
  missing?: readonly string[];
}

export function classifyPackageEditorFailure(error: unknown): PackageEditorFailure {
  if (!isApiRequestError(error)) {
    return { message: toDisplayMessage(error), kind: "unknown", retryable: false };
  }
  if (error.kind === "unauthenticated") {
    return { message: "登录状态已失效，请重新登录。", kind: "signed-out", retryable: false };
  }
  if (error.kind === "forbidden" || error.kind === "not-found") {
    return { message: "这个功能不存在，或你的项目角色看不到它。", kind: "not-visible", retryable: false };
  }
  const details = asRecord(error.details);
  const missing = Array.isArray(details.missing) ? details.missing.filter((entry): entry is string => typeof entry === "string") : undefined;
  if (error.code === "DEPENDENCY_NOT_READY") {
    return { message: error.message, kind: "not-ready", retryable: false, missing };
  }
  if (error.code === "CONFLICT") {
    return { message: error.message, kind: "conflict", retryable: false };
  }
  if (error.kind === "network" || error.kind === "timeout") {
    return { message: "网络不可达，发布没有发出去。请检查网络后重试。", kind: "offline", retryable: true };
  }
  if (error.kind === "server" || error.status >= 500) {
    return { message: "服务暂时不可用，发布结果未知。重试会沿用同一次提交，不会产生第二个版本。", kind: "server", retryable: true };
  }
  return { message: toDisplayMessage(error), kind: "unknown", retryable: error.retryable };
}

// --- the loader ------------------------------------------------------------

export interface PackageEditorLoaderOptions {
  projectId: string;
  featureId: string;
  packageId?: string;
  basePrefix?: string;
  fetch?: typeof globalThis.fetch;
  getAccessToken?: () => string | null | undefined;
}

export interface PackageEditorData {
  /** `null` when the feature has no draft package yet. */
  draft: PackageDraft | null;
  candidates: PackageCandidate[];
  publications: PublicationSummary[];
  approvedDocuments: ApprovedDocument[];
  verification: VerificationProfile | null;
}

export interface PackageEditorLoader {
  load(): Promise<PackageEditorData>;
}

export function createPackageEditorLoader(options: PackageEditorLoaderOptions): PackageEditorLoader {
  const projectId = typeof options.projectId === "string" ? options.projectId.trim() : "";
  const featureId = typeof options.featureId === "string" ? options.featureId.trim() : "";
  if (projectId === "") throw new TypeError("package editor loader needs a projectId");
  if (featureId === "") throw new TypeError("package editor loader needs a featureId");
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const packagesRoot = `${basePrefix}/projects/${encodeURIComponent(projectId)}/features/${encodeURIComponent(featureId)}/packages`;

  async function get(url: string, allowMissing = false): Promise<unknown> {
    const headers: Record<string, string> = { accept: "application/json" };
    const token = options.getAccessToken?.();
    if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;
    const response = await fetchImpl(url, { method: "GET", headers, credentials: "same-origin" });
    const headerRequestId = response.headers.get("x-request-id");
    const text = await response.text();
    let body: unknown;
    try {
      body = text.trim() === "" ? undefined : JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (allowMissing && response.status === 404) return undefined;
    if (!response.ok) {
      const record = asRecord(body);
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
            : toDisplayMessage({ kind } as unknown),
        requestId: typeof record.requestId === "string" ? record.requestId : headerRequestId,
        details: record.details,
        retryable: response.status >= 500,
      });
    }
    return body;
  }

  return {
    async load() {
      // The draft is the first thing to look at: without it there is nothing to
      // select into, and the page has to say so before offering the form.
      const rawPackages = await get(`${packagesRoot}`);
      const drafts: PackageDraft[] = [];
      const rows = Array.isArray(rawPackages) ? rawPackages : [];
      for (const row of rows) {
        const draft = normalizePackageDraft(row);
        if (draft !== null && draft.state !== "superseded") drafts.push(draft);
      }
      const draft = options.packageId !== undefined ? (drafts.find((entry) => entry.id === options.packageId) ?? drafts[0] ?? null) : (drafts[0] ?? null);

      const candidateBody = await get(`${basePrefix}/projects/${encodeURIComponent(projectId)}/work-orders?featureId=${encodeURIComponent(featureId)}&limit=100`);
      const candidateRows = Array.isArray(asRecord(candidateBody).workOrders) ? (asRecord(candidateBody).workOrders as unknown[]) : [];
      const candidates: PackageCandidate[] = [];
      for (const row of candidateRows) {
        const candidate = normalizeCandidate(row);
        if (candidate !== null) candidates.push(candidate);
      }

      const publicationBody = draft === null ? [] : await get(`${packagesRoot}/${encodeURIComponent(draft.id)}/publications`, true);
      const publications = normalizePublicationList(publicationBody ?? []);

      const documentBody = await get(`${basePrefix}/projects/${encodeURIComponent(projectId)}/documents?featureId=${encodeURIComponent(featureId)}&scope=feature`);
      const documentRows = Array.isArray(documentBody) ? documentBody : Array.isArray(asRecord(documentBody).documents) ? (asRecord(documentBody).documents as unknown[]) : [];
      const approvedDocuments: ApprovedDocument[] = [];
      for (const row of documentRows) {
        const record = asRecord(row);
        if (record.approvedRev === null || record.approvedRev === undefined) continue;
        const document = normalizeDocument({
          documentId: record.id,
          kind: record.kind,
          revision: record.approvedRev,
          sha256: record.approvedSha256,
        });
        if (document !== null) approvedDocuments.push(document);
      }

      let verification: VerificationProfile | null = null;
      const verificationBody = await get(`${basePrefix}/projects/${encodeURIComponent(projectId)}/verification-profile`, true);
      if (verificationBody !== undefined) {
        const record = asRecord(verificationBody);
        if (typeof record.profileRev === "number") {
          verification = {
            profileRev: record.profileRev,
            imageDigest: asString(record.imageDigest),
            suiteRef: asString(record.suiteRef),
            requiredAssertions: Array.isArray(record.requiredAssertions)
              ? record.requiredAssertions.filter((entry): entry is string => typeof entry === "string")
              : [],
          };
        }
      }

      return { draft, candidates, publications, approvedDocuments, verification };
    },
  };
}

// --- publishing ------------------------------------------------------------

export interface PublishRequest {
  packageId: string;
  commandKey: string;
  pilot?: { caseMaintainer: string; ruleChangeApprover: string };
}

export interface PublishResponse {
  packageId: string;
  revision: number;
  sha256: string;
  readyIds: string[];
  reused: boolean;
}

export interface PublishTransport {
  publish(request: PublishRequest): Promise<PublishResponse>;
}

export function createPublishTransport(options: { projectId: string; basePrefix?: string; fetch?: typeof globalThis.fetch; getAccessToken?: () => string | null | undefined }): PublishTransport {
  const projectId = typeof options.projectId === "string" ? options.projectId.trim() : "";
  if (projectId === "") throw new TypeError("publish transport needs a projectId");
  const basePrefix = (options.basePrefix ?? DEFAULT_BASE_PREFIX).replace(/\/+$/, "") || "/";
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  return {
    async publish(request) {
      const headers: Record<string, string> = { accept: "application/json", "content-type": "application/json" };
      const token = options.getAccessToken?.();
      if (typeof token === "string" && token !== "") headers.authorization = `Bearer ${token}`;
      const response = await fetchImpl(
        `${basePrefix}/projects/${encodeURIComponent(projectId)}/packages/${encodeURIComponent(request.packageId)}/publications`,
        { method: "POST", headers, credentials: "same-origin", body: JSON.stringify({ ...(request.pilot === undefined ? {} : { pilot: request.pilot }), commandKey: request.commandKey }) },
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
        const record = asRecord(body);
        const kind =
          response.status === 401
            ? "unauthenticated"
            : response.status === 403 || response.status === 404
              ? "forbidden"
              : response.status === 409
                ? "conflict"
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
              : toDisplayMessage({ kind } as unknown),
          requestId: typeof record.requestId === "string" ? record.requestId : headerRequestId,
          details: record.details,
          retryable: response.status >= 500,
        });
      }
      const record = asRecord(body);
      return {
        packageId: asString(record.packageId, request.packageId),
        revision: typeof record.revision === "number" ? record.revision : 0,
        sha256: asString(record.sha256),
        readyIds: Array.isArray(record.readyIds) ? record.readyIds.filter((entry): entry is string => typeof entry === "string") : [],
        reused: record.reused === true,
      };
    },
  };
}

// --- the page --------------------------------------------------------------

export interface PackageEditorProps {
  featureId: string;
  loader: PackageEditorLoader;
  transport: PublishTransport;
  /** Called after a successful publish so the shell can refresh the board. */
  onPublished?: (response: PublishResponse) => void;
  /** Overrides the kind the draft claims; useful before the draft exists. */
  initialKind?: PackageKind;
  path?: string;
}

export function PackageEditorRoute({
  featureId,
  loader,
  transport,
  onPublished,
  initialKind = "delivery",
}: PackageEditorProps): ReactElement {
  const query = useQuery({
    queryKey: [...PACKAGE_EDITOR_QUERY_KEY, featureId],
    queryFn: () => loader.load(),
    retry: false,
  });

  const data = query.data ?? null;
  const [kind, setKind] = useState<PackageKind>(initialKind);
  const [selected, setSelected] = useState<string[] | null>(null);
  const [pilot, setPilot] = useState({ caseMaintainer: "", ruleChangeApprover: "" });
  const [publishing, setPublishing] = useState(false);
  const [result, setResult] = useState<PublishResponse | null>(null);
  const [failure, setFailure] = useState<PackageEditorFailure | null>(null);

  // One key per intent. The key is bound to *what* would be published, not to
  // the press: pressing twice is one publication, and changing the selection and
  // pressing again is a different one. Rotating it on success instead would make
  // the second half of a double click write a second revision.
  const intentRef = useRef<{ fingerprint: string; key: string } | null>(null);
  const publishedRef = useRef<string | null>(null);
  const inFlight = useRef(false);

  const effectiveKind = data?.draft?.kind ?? kind;
  const candidates = useMemo(
    () => (data === null ? [] : candidatesFor(effectiveKind, data.candidates)),
    [data, effectiveKind],
  );

  // Default selection: the draft's items when there is one, otherwise both empty
  // and "everything of the right type" — never a silent pre-selection that
  // publishes something nobody looked at.
  const chosen = selected ?? data?.draft?.items.map((item) => item.workOrderId) ?? [];

  const preview = useMemo(
    () =>
      data === null
        ? null
        : previewPackage({
            kind: effectiveKind,
            candidates: data.candidates,
            selected: chosen,
            approvedDocuments: data.approvedDocuments,
            verification: data.verification,
            pilot,
            packageState: data.draft?.state ?? null,
          }),
    [data, effectiveKind, chosen, pilot],
  );

  const intentFingerprint = useMemo(
    () =>
      JSON.stringify([
        effectiveKind,
        [...chosen].sort(),
        preview?.needsPilot ? [pilot.caseMaintainer.trim(), pilot.ruleChangeApprover.trim()] : null,
      ]),
    [effectiveKind, chosen, preview?.needsPilot, pilot],
  );

  const publish = useCallback(async () => {
    if (data === null || preview === null) return;
    if (!preview.canPublish) return;
    // The guard is synchronous: a second click in the same tick never reaches
    // the transport, whatever the browser does with the disabled attribute.
    if (inFlight.current) return;
    // The exact same intent has already been published: pressing again would
    // only replay it, so keep the answer already on screen.
    if (publishedRef.current === intentFingerprint) return;
    inFlight.current = true;
    setPublishing(true);
    setFailure(null);
    try {
      const draftId = data.draft?.id;
      if (draftId === undefined) {
        setFailure({
          message: "这个功能还没有可发布的任务包草稿；请先创建草稿并保存工单清单。",
          kind: "not-ready",
          retryable: false,
        });
        return;
      }
      // Reuse the key for as long as the intent is unchanged — a retry after a
      // timeout must replay the first attempt, not create a second revision.
      if (intentRef.current === null || intentRef.current.fingerprint !== intentFingerprint) {
        intentRef.current = { fingerprint: intentFingerprint, key: mintCommandKey() };
      }
      const commandKey = intentRef.current.key;
      const response = await transport.publish({
        packageId: draftId,
        commandKey,
        ...(preview.needsPilot ? { pilot } : {}),
      });
      publishedRef.current = intentFingerprint;
      setResult(response);
      onPublished?.(response);
      await query.refetch();
    } catch (error) {
      setFailure(classifyPackageEditorFailure(error));
    } finally {
      inFlight.current = false;
      setPublishing(false);
    }
  }, [data, preview, transport, pilot, onPublished, query, intentFingerprint]);

  if (query.isPending) {
    return (
      <section className="package-editor" data-testid="package-editor" aria-busy="true">
        <p className="package-editor-notice" data-testid="package-editor-loading" role="status">
          正在加载任务包…
        </p>
      </section>
    );
  }

  if (query.error !== null && query.error !== undefined) {
    const failureView = classifyPackageEditorFailure(query.error);
    return (
      <section className="package-editor" data-testid="package-editor">
        <section className="package-editor-panel" data-testid="package-editor-error" role="alert">
          <h2>{failureView.kind === "signed-out" ? "登录已失效" : "任务包加载失败"}</h2>
          <p>{failureView.message}</p>
          {failureView.retryable ? (
            <button type="button" data-testid="package-editor-retry" onClick={() => void query.refetch()}>
              重试
            </button>
          ) : null}
        </section>
      </section>
    );
  }

  if (data === null || preview === null) {
    return (
      <section className="package-editor" data-testid="package-editor">
        <p className="package-editor-notice" data-testid="package-editor-loading" role="status">
          正在加载任务包…
        </p>
      </section>
    );
  }

  const history = describeHistory(data.publications);
  const draft = data.draft;

  return (
    <section className="package-editor" data-testid="package-editor">
      <header className="package-editor-header">
        <h1 data-testid="package-editor-title">编辑并发布任务包</h1>
        <p className="package-editor-kind" data-testid="package-editor-kind">
          {draft === null ? (
            "这个功能还没有任务包草稿"
          ) : (
            <>
              {PACKAGE_KIND_LABELS[draft.kind]} · {PACKAGE_STATE_LABELS[draft.state]} · 草稿版本 v{draft.version}
              {draft.revision > 0 ? ` · 已发布 r${draft.revision}` : ""}
            </>
          )}
        </p>
      </header>

      {failure === null ? null : (
        <section className="package-editor-panel" data-testid="package-editor-publish-error" role="alert">
          <h2>发布没有成功</h2>
          <p data-testid="package-editor-publish-error-message">{failure.message}</p>
          {failure.missing === undefined || failure.missing.length === 0 ? null : (
            <p data-testid="package-editor-publish-error-missing">
              缺少：{failure.missing.map((entry) => DOCUMENT_KIND_LABELS[entry] ?? entry).join("、")}
            </p>
          )}
          {failure.retryable ? (
            <button type="button" data-testid="package-editor-publish-again" onClick={() => void publish()}>
              再试一次（沿用同一提交）
            </button>
          ) : null}
        </section>
      )}

      {result === null ? null : (
        <section className="package-editor-panel" data-testid="package-editor-published" role="status">
          <h2>
            {result.reused ? `这次提交已发布过 r${result.revision}` : `已发布 r${result.revision}`}
          </h2>
          <p>
            快照摘要 <code data-testid="package-editor-published-hash">{result.sha256.slice(0, 12)}</code>
            {result.readyIds.length === 0 ? null : `，${result.readyIds.length} 张工单已就绪`}。
          </p>
        </section>
      )}

      <div className="package-editor-body">
        <section className="package-editor-candidates" data-testid="package-editor-candidates">
          <h2>可打包的工单</h2>
          {candidates.length === 0 ? (
            <p data-testid="package-editor-no-candidates">
              这个功能还没有{PACKAGE_KIND_LABELS[effectiveKind]}能接收的工单（{KINDS_ACCEPT[effectiveKind].join(" / ")}）。
            </p>
          ) : (
            <ul>
              {candidates.map((candidate) => {
                const checked = chosen.includes(candidate.workOrderId);
                return (
                  <li key={candidate.workOrderId}>
                    <label>
                      <input
                        type="checkbox"
                        data-testid={`package-editor-candidate-${candidate.workOrderId}`}
                        checked={checked}
                        onChange={() => setSelected(toggleSelection(chosen, candidate.workOrderId))}
                      />
                      <span>{candidate.key}</span> <span>{candidate.title}</span> <span>{candidate.state}</span>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="package-editor-preview" data-testid="package-editor-preview">
          <h2>发布预览</h2>
          <dl>
            <dt>任务包类型</dt>
            <dd data-testid="package-editor-preview-kind">{preview.kindLabel}</dd>
            <dt>工单</dt>
            <dd data-testid="package-editor-preview-orders">{preview.orderCount}</dd>
            <dt>冻结文档</dt>
            <dd data-testid="package-editor-preview-documents">{preview.documentCount}</dd>
          </dl>

          {preview.blockers.length === 0 ? (
            <p data-testid="package-editor-preview-clear" role="status">
              没有阻塞项，可以发布。
            </p>
          ) : (
            <ul data-testid="package-editor-blockers">
              {preview.blockers.map((blocker, index) => (
                <li key={`${blocker.code}-${blocker.workOrderId ?? index}`} data-blocker-code={blocker.code}>
                  {blocker.message}
                </li>
              ))}
            </ul>
          )}

          {preview.needsPilot ? (
            <fieldset data-testid="package-editor-pilot">
              <legend>试点信息</legend>
              <label>
                用例维护人
                <input
                  data-testid="package-editor-pilot-maintainer"
                  value={pilot.caseMaintainer}
                  onChange={(event) => setPilot({ ...pilot, caseMaintainer: event.target.value })}
                />
              </label>
              <label>
                规则变更批准人
                <input
                  data-testid="package-editor-pilot-approver"
                  value={pilot.ruleChangeApprover}
                  onChange={(event) => setPilot({ ...pilot, ruleChangeApprover: event.target.value })}
                />
              </label>
            </fieldset>
          ) : null}

          {preview.notes.length === 0 ? null : (
            <ul className="package-editor-notes" data-testid="package-editor-notes">
              {preview.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          )}

          <button
            type="button"
            data-testid="package-editor-publish"
            disabled={!preview.canPublish || publishing}
            onClick={() => void publish()}
          >
            {publishing ? "正在发布…" : draft === null ? "需要先创建草稿" : "发布"}
          </button>
        </section>

        <section className="package-editor-history" data-testid="package-editor-history">
          <h2>已发布版本</h2>
          {history.length === 0 ? (
            <p data-testid="package-editor-history-empty">这个任务包还没有发布过。</p>
          ) : (
            <ol>
              {history.map((publication) => (
                <li key={publication.id} data-testid={`package-editor-history-${publication.revision}`}>
                  <strong>{publication.revLabel}</strong> · <code>{publication.hashShort}</code> ·{" "}
                  {publication.orderCount} 张工单 · {publication.documentCount} 份文档 ·{" "}
                  {publication.publishedBy} · {publication.publishedAt}
                </li>
              ))}
            </ol>
          )}
        </section>
      </div>
    </section>
  );
}

export interface PackageEditorRouteOptions extends Omit<PackageEditorProps, "path"> {
  path?: string;
  label?: string;
  order?: number;
}

export function createPackageEditorRoute(options: PackageEditorRouteOptions): ShellRoute {
  const { path = "/features/:featureId/packages", label, order, ...props } = options;
  return { path, label, order, element: <PackageEditorRoute {...props} /> };
}
