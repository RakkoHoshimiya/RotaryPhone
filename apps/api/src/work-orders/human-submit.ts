/**
 * Submitting work a person did by hand, for review.
 *
 * A manual order has no runner, no lease and no native session. The whole
 * machine side of a run — exit proof, candidate bundle, closure report — simply
 * does not exist for it, so the only way such an order can ever reach `review`
 * is somebody saying "I am done, here is what I produced" together with the
 * things they produced. That sentence plus its attachments is this module.
 *
 * RP-W10 opened the order (`ready → running`), RP-W11 records progress while it
 * is running, RP-W14 stores the attachments. This is the last step of the human
 * track, and it hands the order to RP-V03 unchanged: a submission is a claim,
 * not a verdict.
 *
 * Six rules shape it.
 *
 * 1. **A person submits, not a process.** The principal must be human. A runner
 *    that somehow held `workOrder.human` could otherwise file a submission in
 *    somebody else's name, and the review screen would show the wrong author.
 *    Same guard as W10, W11 and W14 — the human track has exactly one kind of
 *    author.
 *
 * 2. **The evidence is pinned, not described.** The command takes artifact ids
 *    and derives `evidenceHash` from what those artifacts actually are in the
 *    database — id, digest and kind, not the client's rendering of them. That
 *    digest is what goes into the timeline, so a later reader can recompute it
 *    from the same rows and find out whether the set still means the same thing.
 *    A submitted file that can be swapped afterwards is not evidence.
 *
 * 3. **Only ready, in-project, properly-owned artifacts may be cited.** Four
 *    separate ways a reference can be wrong, and they are kept apart because a
 *    person needs to know which one: not found, belongs to another project (404
 *    from a scoped lookup, so it is reported explicitly rather than as "missing"),
 *    still uploading or failed, and belonging to a different order. A run
 *    artifact from another order is allowed only when that order is a declared
 *    prerequisite of this one and has finished — otherwise the citation borrows
 *    somebody else's work into this order's record.
 *
 * 4. **What a person hands in is never independent validation, and never a
 *    signature.** Those are two different facts with two different owners:
 *    RP-V04 records what a trusted verifier observed, RP-V07 records the
 *    sign-off. A manual `test` or `acceptance` order is a person testing or
 *    accepting by hand — the run tables have nothing for it, so no submission of
 *    it can be waiting on a verification record that will never arrive. What is
 *    refused instead is the *substitution*: a human-uploaded `test-output` may
 *    not be cited as if it were the verification, and nothing here ever writes a
 *    `verified` flag or a signature. The gate that asks for those stays where it
 *    belongs, in RP-V03's review, which reads the real tables.
 *
 * 5. **The same submission twice is one submission.** A double click, a retried
 *    request, or a person pressing submit again after a dropped response all
 *    hash to the same `submissionHash`. The check runs *before* the version
 *    check, exactly as `withReceipt` fixes the order for receipts: the first
 *    attempt already moved the order to `review` and bumped its version, so a
 *    version-first check would answer a retry with `STALE_VERSION` for state the
 *    retry itself produced.
 *
 * 6. **It never marks anything done and never signs anything.** The only state
 *    this command can reach is `review`; `done` is RP-V03's `approve`, and the
 *    signature is RP-V07's. A manual order that skips review would be a hole in
 *    the same gate every agent-built order passes through.
 *
 * What this module does not do:
 *
 * - It does not upload. Bytes arrive through RP-W14 (`attachHumanArtifact`) and
 *   are cited here by id. This command never touches the artifact store, so a
 *   submission cannot fail halfway through an upload.
 * - It does not move the order to `blocked`. A submission that lacks evidence is
 *   refused, not absorbed into the record; the person is still working.
 * - It does not review. RP-V03 judges the delivery, and it is deliberately given
 *   no shortcut for manual orders.
 * - It does not read the harness catalog. Manual work consumes no instance slot,
 *   as in W10/W11.
 */

import { randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";

import { assertTransition } from "@rotaryphone/domain";
import type { WorkOrderState } from "@rotaryphone/domain";

import { requireProjectRole } from "../auth/project-guard.ts";
import type { ProjectGuardDeps } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { canonicalJson, hashRequest, withReceipt } from "../db/command-receipt.ts";
import { withTransaction } from "../db/pool.ts";
import { appendProjectEvent } from "../events/project-log.ts";
import { ApiError, apiError } from "../http/errors.ts";
import { WORK_ORDER_READ_PERMISSION } from "./draft.ts";

/**
 * Submitting your own manual work.
 *
 * `workOrder.human` and not `workOrder.review`: the person who did the work
 * files it, the reviewer decides about it, and one permission for both would
 * let an author approve their own submission.
 */
export const HUMAN_SUBMIT_PERMISSION = "workOrder.human" as const;

/** A submission describes finished work; nothing else is a moment for it. */
export const HUMAN_SUBMITTABLE_STATES: readonly WorkOrderState[] = ["running"];

/** The one state this command can reach. Review, never done. */
export const HUMAN_SUBMITTED_STATE: WorkOrderState = "review";

export const HUMAN_SUBMIT_EVENT = "work_order.human_submitted" as const;

/**
 * How long the submitter's own words may be.
 *
 * 500 is `project_events`' per-value cap (RP-F04), not an editorial choice: the
 * submission is recorded on the timeline, and a longer text would be silently
 * truncated to `…` — an audit record that quietly drops the end of the sentence
 * is worse than a form that asks the person to shorten it.
 */
export const MAX_SUBMIT_SUMMARY_LENGTH = 500;

/**
 * How many artifacts one submission may cite.
 *
 * The cap is not a judgement about how much evidence is enough — it is the
 * timeline's shape. A `project_events.summary` is flat scalars with a hard key
 * budget (RP-F04), so the reference list has to travel as one value, and one
 * value is capped at 500 characters. Twelve dashed-out UUIDs at 32 characters
 * each plus separators is 395, comfortably inside it; more would be silently
 * truncated, and a truncated list of evidence is worse than a shorter one.
 */
export const MAX_EVIDENCE_REFS = 12;

/** Kinds a person may not present as validation. See rule 4. */
export const NON_VALIDATION_KINDS: readonly string[] = ["test-output"];

export const EVIDENCE_HASH_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Every way this command can say no.
 *
 * They are separate values rather than one `invalid` because each one is a
 * different next action for the person: upload something, pick another file,
 * wait for the upload to finish, ask a dependency to finish, start the order.
 */
export const HUMAN_SUBMIT_REFUSALS = [
  "not-a-human",
  "not-a-manual-order",
  "never-published",
  "order-not-running",
  "no-evidence",
  "unknown-evidence",
  "cross-project-evidence",
  "evidence-not-ready",
  "evidence-not-a-dependency",
  "human-test-output",
] as const;
export type HumanSubmitRefusal = (typeof HUMAN_SUBMIT_REFUSALS)[number];

export interface HumanSubmitInput {
  /** What was done, in the submitter's words. Stored verbatim in the record. */
  summary: string;
  /**
   * Artifact ids backing the claim. At least one is required for every type:
   * "it is done" with nothing attached is exactly the claim a reviewer has no
   * way to check.
   */
  evidenceRefs?: readonly string[];
  /** The order version the submitter was looking at. */
  expectedVersion: number;
  commandKey?: string;
}

/** One cited artifact, as the database described it at submission time. */
export interface HumanEvidenceRef {
  artifactId: string;
  kind: string;
  sha256: string;
  byteSize: number;
  filename: string;
  source: "run" | "human";
  /** The order the artifact was produced for (the run's, or the human upload's). */
  workOrderId: string;
}

/** The pinned record. Reading it back never re-decides anything. */
export interface HumanSubmission {
  submissionId: string;
  workOrderId: string;
  summary: string;
  /** Dashed ids, in the order the person listed them. */
  evidenceRefs: readonly string[];
  /** Digest over the cited artifacts' identity, bytes and kind. */
  evidenceHash: string;
  /** Digest over the whole command content; the duplicate-detection key. */
  submissionHash: string;
  submittedBy: string;
  submittedAt: string;
  publishedRevision: number | null;
  fromState: string;
  toState: string;
  eventSeq: string;
}

export interface HumanSubmitResult {
  submission: HumanSubmission;
  /** True when an identical submission was already recorded, so nothing was written. */
  duplicate: boolean;
  /** True when the whole command was a receipt replay. */
  replayed: boolean;
}

export interface HumanSubmitDeps extends ProjectGuardDeps {
  newId?: () => string;
  now?: () => Date;
}

interface OrderRow {
  id: string;
  state: string;
  mode: string;
  type: string;
  version: number;
  work_order_key: string;
  published_revision: number | null;
}

interface ArtifactRow {
  id: string;
  project_id: string;
  work_order_id: string;
  source: string;
  kind: string;
  filename: string;
  byte_size: string;
  sha256: string;
  state: string;
}

type Reader = Pick<Pool, "query"> | Pick<PoolClient, "query">;

const ARTIFACT_COLUMNS = `id, project_id, work_order_id, source, kind, filename,
                          byte_size::text AS byte_size, sha256, state`;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !UUID_PATTERN.test(raw)) {
    throw apiError.validation(`${field} 必须是 UUID`, { field });
  }
  return raw;
}

function assertExpectedVersion(raw: unknown): number {
  if (!Number.isInteger(raw) || (raw as number) < 1) {
    throw apiError.validation("expectedVersion 必须是正整数", { field: "expectedVersion" });
  }
  return raw as number;
}

function assertSummary(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation("summary 不能为空", { field: "summary" });
  }
  const text = raw.trim();
  if (text.length > MAX_SUBMIT_SUMMARY_LENGTH) {
    throw apiError.validation(
      `summary 不能超过 ${MAX_SUBMIT_SUMMARY_LENGTH} 个字符`,
      { field: "summary" },
    );
  }
  return text;
}

/**
 * Normalises the reference list.
 *
 * Order is the submitter's and is kept (a person listing "the screenshot, then
 * the log" is telling you how to read it); duplicates are dropped because the
 * same file named twice is one file, and keeping both would inflate the count a
 * reviewer reads as "there is more evidence than there is".
 */
function normaliseRefs(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw apiError.validation("evidenceRefs 必须是字符串数组", { field: "evidenceRefs" });
  }
  if (raw.length > MAX_EVIDENCE_REFS) {
    throw apiError.validation(
      `evidenceRefs 最多 ${MAX_EVIDENCE_REFS} 条（时间线的单值上限决定，不是内容判断）`,
      { field: "evidenceRefs", limit: MAX_EVIDENCE_REFS },
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const id = assertUuid(item, "evidenceRefs[]");
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(id);
  }
  return out;
}

function assertCommandKey(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation("commandKey 必须是非空字符串", { field: "commandKey" });
  }
  return raw;
}

/**
 * What an artifact is, reduced to the parts a reviewer would check.
 *
 * The digest that goes into `evidenceHash` covers id + bytes + kind: swapping
 * the file for different bytes changes the middle, re-uploading the same bytes
 * under a new kind changes the last, and a different file entirely changes the
 * first. Name and size are kept in the record but not hashed — a rename is not a
 * different piece of evidence, and size is implied by the digest.
 */
function evidenceDigest(refs: readonly HumanEvidenceRef[]): string {
  return hashRequest(
    canonicalJson({
      schema: "human-submission/1",
      evidence: refs.map((ref) => `${ref.artifactId}:${ref.sha256}:${ref.kind}`).sort(),
    }),
  );
}

/**
 * The duplicate key.
 *
 * Deliberately not containing `expectedVersion`: a retry after a dropped
 * response arrives with a stale version precisely because the first attempt
 * succeeded, and treating that as "a different submission" is the bug rule 5
 * exists to prevent.
 */
function submissionDigest(input: {
  projectId: string;
  workOrderId: string;
  summary: string;
  evidenceHash: string;
  publishedRevision: number | null;
}): string {
  return hashRequest(canonicalJson({ schema: "human-submission/1", ...input }));
}

/** Compiled form: 32 hex chars per id, comma separated, always under 500. */
function packRefs(refs: readonly string[]): string {
  return refs.map((id) => id.replace(/-/g, "").toLowerCase()).join(",");
}

function unpackRefs(packed: unknown): string[] {
  if (typeof packed !== "string" || packed === "") return [];
  const out: string[] = [];
  for (const chunk of packed.split(",")) {
    const hex = chunk.trim();
    if (hex.length !== 32) continue;
    out.push(
      `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
    );
  }
  return out;
}

function readString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Loads the cited artifacts and decides, one reference at a time, whether it may
 * appear in this order's record.
 *
 * Every check that can be done before the write is done here, in the order a
 * person can act on: existence, project, state, ownership. A single bad
 * reference refuses the whole submission instead of silently dropping it — a
 * submission that quietly omitted half its evidence would look complete.
 */
async function resolveEvidence(
  reader: Reader,
  projectId: string,
  workOrderId: string,
  refs: readonly string[],
): Promise<HumanEvidenceRef[]> {
  if (refs.length === 0) {
    throw new ApiError(
      "VALIDATION_FAILED",
      "提交必须附带至少一件证据：没有东西可核对时，「已完成」不是可以审的说法",
      { field: "evidenceRefs", refusal: "no-evidence" },
    );
  }

  const found = await reader.query<ArtifactRow>(
    `SELECT ${ARTIFACT_COLUMNS} FROM artifacts WHERE id = ANY($1::uuid[])`,
    [refs],
  );
  const byId = new Map<string, ArtifactRow>();
  for (const row of found.rows) byId.set(row.id.toLowerCase(), row);

  // Dependencies decide whether this order may cite another order's output.
  const dependencies = await reader.query<{ id: string; state: string }>(
    `SELECT w.id, w.state
       FROM work_order_dependencies d
       JOIN work_orders w ON w.project_id = d.project_id AND w.id = d.depends_on_id
      WHERE d.project_id = $1 AND d.work_order_id = $2`,
    [projectId, workOrderId],
  );
  const dependencyState = new Map<string, string>();
  for (const row of dependencies.rows) dependencyState.set(row.id, row.state);

  const resolved: HumanEvidenceRef[] = [];
  for (const [index, id] of refs.entries()) {
    const row = byId.get(id.toLowerCase());
    if (row === undefined) {
      throw new ApiError(
        "VALIDATION_FAILED",
        `第 ${index + 1} 条证据不存在：${id}`,
        { field: "evidenceRefs", index, artifactId: id, refusal: "unknown-evidence" },
      );
    }
    if (row.project_id !== projectId) {
      throw new ApiError(
        "VALIDATION_FAILED",
        `第 ${index + 1} 条证据属于别的项目，不能引用到这里`,
        { field: "evidenceRefs", index, artifactId: id, refusal: "cross-project-evidence" },
      );
    }
    if (row.state !== "ready") {
      throw new ApiError(
        "VALIDATION_FAILED",
        `第 ${index + 1} 条证据还没有落盘完成（state=${row.state}），不能作为提交依据`,
        { field: "evidenceRefs", index, artifactId: id, state: row.state, refusal: "evidence-not-ready" },
      );
    }
    if (row.work_order_id !== workOrderId) {
      const depState = dependencyState.get(row.work_order_id);
      if (depState === undefined) {
        throw new ApiError(
          "VALIDATION_FAILED",
          `第 ${index + 1} 条证据来自另一张工单，而这张单没有把它列为前置`,
          {
            field: "evidenceRefs",
            index,
            artifactId: id,
            fromWorkOrderId: row.work_order_id,
            refusal: "evidence-not-a-dependency",
          },
        );
      }
      if (depState !== "done") {
        throw new ApiError(
          "VALIDATION_FAILED",
          `第 ${index + 1} 条证据来自前置工单，那张单还没有完成（${depState}）`,
          {
            field: "evidenceRefs",
            index,
            artifactId: id,
            fromWorkOrderId: row.work_order_id,
            fromState: depState,
            refusal: "evidence-not-a-dependency",
          },
        );
      }
    }
    // Rule 4, second half: a person cannot hand in a machine test transcript
    // and have it counted as the independent run. W14 never lets a human upload
    // this kind, so reaching it means the row was written some other way — which
    // is exactly why the check is here and not only in the upload path.
    if (row.source === "human" && NON_VALIDATION_KINDS.includes(row.kind)) {
      throw new ApiError(
        "VALIDATION_FAILED",
        `第 ${index + 1} 条证据是人上传的 ${row.kind}，不能充当独立测试记录`,
        { field: "evidenceRefs", index, artifactId: id, kind: row.kind, refusal: "human-test-output" },
      );
    }
    resolved.push({
      artifactId: row.id,
      kind: row.kind,
      sha256: row.sha256,
      byteSize: Number(row.byte_size),
      filename: row.filename,
      source: row.source === "run" ? "run" : "human",
      workOrderId: row.work_order_id,
    });
  }
  return resolved;
}

function toSubmission(
  seq: string,
  summary: Record<string, unknown>,
  workOrderId: string,
): HumanSubmission {
  return {
    submissionId: readString(summary["submissionId"]),
    workOrderId,
    summary: readString(summary["summary"]),
    evidenceRefs: unpackRefs(summary["evidenceRefs"]),
    evidenceHash: readString(summary["evidenceHash"]),
    submissionHash: readString(summary["submissionHash"]),
    submittedBy: readString(summary["submittedBy"]),
    submittedAt: readString(summary["submittedAt"]),
    publishedRevision: readNumber(summary["publishedRevision"]),
    fromState: readString(summary["fromState"]),
    toState: readString(summary["toState"]),
    eventSeq: seq,
  };
}

/**
 * Submits a running manual order for review.
 *
 * Refusals, and why each is a different shape:
 * - service principal → 403: a run must not file a person's delivery.
 * - `mode = agent` → 422: agent work is submitted by the run itself (RP-R05);
 *   the two submission paths must not be interchangeable.
 * - never published → 422: there is no approved text to be done against.
 * - not `running` → 409 with the state: the order is fine, the moment is wrong.
 * - stale `expectedVersion` → 409 carrying the current version.
 * - bad evidence → 422 with the index of the offending reference.
 */
export async function submitHumanWork(
  deps: HumanSubmitDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
  input: HumanSubmitInput,
): Promise<HumanSubmitResult> {
  await requireProjectRole(deps, principal, projectId, HUMAN_SUBMIT_PERMISSION);
  if (principal.kind !== "human") {
    throw apiError.forbidden("人工提交只能由本人发起，受托服务不能代签");
  }
  assertUuid(projectId, "projectId");
  assertUuid(workOrderId, "workOrderId");
  const expectedVersion = assertExpectedVersion(input.expectedVersion);
  const summary = assertSummary(input.summary);
  const refs = normaliseRefs(input.evidenceRefs);
  const commandKey = assertCommandKey(input.commandKey);

  const now = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) {
    throw apiError.internal("now 不是有效的时间点");
  }
  const submittedAt = now.toISOString();

  const requestHash = hashRequest(
    canonicalJson({ projectId, workOrderId, expectedVersion, summary, evidenceRefs: refs }),
  );

  const run = async (client: PoolClient): Promise<HumanSubmitResult> => {
    const locked = await client.query<OrderRow>(
      `SELECT id, state, mode, type, version, work_order_key, published_revision
         FROM work_orders
        WHERE project_id = $1 AND id = $2
        FOR UPDATE`,
      [projectId, workOrderId],
    );
    const order = locked.rows[0];
    if (order === undefined) throw apiError.notFound("工单不存在或无权访问");

    // The two structural facts come first: they describe what kind of order this
    // is, they cannot change on a successful submission, and answering a retry
    // with "this is the wrong kind of order" is more useful than with "your
    // evidence list is different".
    if (order.mode !== "manual") {
      throw apiError.validation("自动执行的工单由运行结单，不能走人工提交", { field: "mode" });
    }
    if (order.published_revision === null) {
      throw apiError.validation("工单尚未发布，没有可提交的文本", {
        field: "publishedRevision",
      });
    }

    // Evidence next: the digest depends only on rows that are not moving, and
    // computing it here keeps the duplicate check below cheap and exact.
    const evidence = await resolveEvidence(client, projectId, workOrderId, refs);
    const evidenceHash = evidenceDigest(evidence);
    const submissionHash = submissionDigest({
      projectId,
      workOrderId,
      summary,
      evidenceHash,
      publishedRevision: order.published_revision,
    });

    // Rule 5: the previous attempt already moved the order and bumped it, so
    // this has to be answered before the version check — the same ordering
    // `withReceipt` fixes for receipts.
    const previous = await client.query<{ seq: string; summary: Record<string, unknown> }>(
      `SELECT seq, summary
         FROM project_events
        WHERE project_id = $1 AND resource_id = $2 AND type = $3
        ORDER BY seq DESC
        LIMIT 1`,
      [projectId, workOrderId, HUMAN_SUBMIT_EVENT],
    );
    const last = previous.rows[0];
    if (last !== undefined && readString(last.summary["submissionHash"]) === submissionHash) {
      return {
        submission: toSubmission(last.seq, last.summary, workOrderId),
        duplicate: true,
        replayed: false,
      };
    }

    if (order.version !== expectedVersion) {
      throw new ApiError(
        "STALE_VERSION",
        `工单已被修改（当前版本 ${order.version}），请刷新后重试`,
        { currentVersion: order.version, workOrderId },
      );
    }
    if (!HUMAN_SUBMITTABLE_STATES.includes(order.state as WorkOrderState)) {
      throw new ApiError(
        "CONFLICT",
        `工单当前处于 ${order.state}，只有进行中的人工作业才能提交审核`,
        { workOrderId, state: order.state, submittable: [...HUMAN_SUBMITTABLE_STATES] },
      );
    }

    // The domain decides whether this edge exists at all; routing through it
    // means a future change to the table cannot leave this module behind.
    let next: WorkOrderState;
    try {
      const result = assertTransition({
        from: order.state as WorkOrderState,
        event: "submit",
        mode: "manual",
        actorKind: "human",
      });
      next = result.next;
    } catch (error) {
      throw apiError.validation(
        `状态机不允许从 ${order.state} 提交审核：${(error as Error).message}`,
        { field: "state" },
      );
    }
    if (next !== HUMAN_SUBMITTED_STATE) {
      throw apiError.internal(
        `状态机给出的提交目标是 ${next}，期望 ${HUMAN_SUBMITTED_STATE}`,
      );
    }

    // No freeze check, on purpose. A freeze stops *new* work being handed out,
    // and this command hands out nothing: it can only reach `review`, where a
    // reviewer decides. Refusing it would strand the one person who was already
    // working when the package was frozen — they would have a finished order and
    // no door to put it through. RP-W10 checks the freeze at the start, which is
    // the moment that actually creates work against a plan revision.

    await client.query(
      `UPDATE work_orders
          SET state = $3, version = version + 1, updated_at = now()
        WHERE project_id = $1 AND id = $2`,
      [projectId, workOrderId, next],
    );
    const nextVersion = order.version + 1;
    const submissionId = (deps.newId ?? (() => randomUUID()))();

    await appendProjectEvent(client, {
      projectId,
      type: HUMAN_SUBMIT_EVENT,
      resourceId: workOrderId,
      version: nextVersion,
      // This event *is* the submission: there is no submissions table (the
      // timeline is the record of what a person claimed and when), and the
      // digest is what makes the claim checkable rather than merely stated.
      summary: {
        submissionId,
        workOrderId,
        key: order.work_order_key,
        fromState: order.state,
        toState: next,
        summary,
        evidenceRefs: packRefs(refs),
        evidenceHash,
        submissionHash,
        evidenceCount: evidence.length,
        evidenceKinds: evidence.map((ref) => ref.kind).sort().join(","),
        reusedFromOtherOrders: evidence.filter((ref) => ref.workOrderId !== workOrderId).length,
        submittedBy: principal.id,
        submittedAt,
        publishedRevision: order.published_revision,
      },
    });

    return {
      submission: {
        submissionId,
        workOrderId,
        summary,
        evidenceRefs: refs,
        evidenceHash,
        submissionHash,
        submittedBy: principal.id,
        submittedAt,
        publishedRevision: order.published_revision,
        fromState: order.state,
        toState: next,
        eventSeq: "",
      },
      duplicate: false,
      replayed: false,
    };
  };

  if (commandKey === undefined) {
    return withTransaction(deps.pool, run);
  }
  return withTransaction(deps.pool, async (client) => {
    const outcome = await withReceipt(
      client,
      {
        projectId,
        principalId: principal.id,
        operation: "workOrder.humanSubmit",
        resourceId: workOrderId,
      },
      commandKey,
      requestHash,
      () => run(client),
    );
    return {
      submission: outcome.value.submission,
      duplicate: outcome.value.duplicate,
      replayed: outcome.replayed,
    };
  });
}

/**
 * The submission on record for one order, or `null` if nobody has filed one.
 *
 * Read from the timeline rather than a denormalised column: a rework that sends
 * the order back to `ready` does not erase the fact that it was once submitted,
 * and the second submission is a second row rather than an overwrite.
 */
export async function readHumanSubmission(
  deps: HumanSubmitDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
): Promise<HumanSubmission | null> {
  await requireProjectRole(deps, principal, projectId, WORK_ORDER_READ_PERMISSION);
  const { rows } = await deps.pool.query<{ seq: string; summary: Record<string, unknown> }>(
    `SELECT seq, summary
       FROM project_events
      WHERE project_id = $1 AND resource_id = $2 AND type = $3
      ORDER BY seq DESC
      LIMIT 1`,
    [projectId, workOrderId, HUMAN_SUBMIT_EVENT],
  );
  const row = rows[0];
  return row === undefined ? null : toSubmission(row.seq, row.summary, workOrderId);
}

/** Every submission for one order, oldest first — the rework history. */
export async function listHumanSubmissions(
  deps: HumanSubmitDeps,
  principal: Principal,
  projectId: string,
  workOrderId: string,
  options: { limit?: number } = {},
): Promise<readonly HumanSubmission[]> {
  await requireProjectRole(deps, principal, projectId, WORK_ORDER_READ_PERMISSION);
  const limit = options.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw apiError.validation("limit 必须是 1 到 200 之间的整数", { field: "limit" });
  }
  const { rows } = await deps.pool.query<{ seq: string; summary: Record<string, unknown> }>(
    `SELECT seq, summary
       FROM project_events
      WHERE project_id = $1 AND resource_id = $2 AND type = $3
      ORDER BY seq
      LIMIT $4`,
    [projectId, workOrderId, HUMAN_SUBMIT_EVENT, limit],
  );
  return rows.map((row) => toSubmission(row.seq, row.summary, workOrderId));
}

/**
 * True when the referenced artifacts still hash to the recorded digest.
 *
 * This is the whole point of pinning: the reviewer's screen can re-ask the
 * question a week later, and if anything in the set changed the answer is no —
 * which is a fact the review (RP-V03) must be able to see rather than a detail
 * nobody thought to check.
 */
export async function evidenceStillMatches(
  reader: Reader,
  projectId: string,
  submission: HumanSubmission,
): Promise<{ matches: boolean; reason: string | null }> {
  if (submission.evidenceRefs.length === 0) {
    return { matches: false, reason: "no-refs" };
  }
  const found = await reader.query<ArtifactRow>(
    `SELECT ${ARTIFACT_COLUMNS} FROM artifacts WHERE project_id = $1 AND id = ANY($2::uuid[])`,
    [projectId, submission.evidenceRefs],
  );
  if (found.rows.length !== submission.evidenceRefs.length) {
    return { matches: false, reason: "missing-artifact" };
  }
  const resealed: HumanEvidenceRef[] = found.rows.map((row) => ({
    artifactId: row.id,
    kind: row.kind,
    sha256: row.sha256,
    byteSize: Number(row.byte_size),
    filename: row.filename,
    source: row.source === "run" ? "run" : "human",
    workOrderId: row.work_order_id,
  }));
  return evidenceDigest(resealed) === submission.evidenceHash
    ? { matches: true, reason: null }
    : { matches: false, reason: "digest-mismatch" };
}

/**
 * True when this order takes its submission from a person.
 *
 * Exported so a UI can decide whether to show the form without re-deciding what
 * `manual` means in a third place.
 */
export async function humanSubmitAvailable(
  reader: Reader,
  projectId: string,
  workOrderId: string,
): Promise<boolean> {
  const { rows } = await reader.query<{ state: string; mode: string }>(
    `SELECT state, mode FROM work_orders WHERE project_id = $1 AND id = $2`,
    [projectId, workOrderId],
  );
  const row = rows[0];
  if (row === undefined) return false;
  return row.mode === "manual" && HUMAN_SUBMITTABLE_STATES.includes(row.state as WorkOrderState);
}
