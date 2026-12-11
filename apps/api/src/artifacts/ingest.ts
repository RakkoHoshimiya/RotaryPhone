import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { Pool, PoolClient } from "pg";

import { requireProjectRole, type ProjectGuardDeps } from "../auth/project-guard.ts";
import type { Principal } from "../auth/principal.ts";
import { canonicalJson, hashRequest, withReceipt } from "../db/command-receipt.ts";
import { withTransaction } from "../db/pool.ts";
import { requireLease } from "../dispatch/lease.ts";
import { appendProjectEvent, type EventReader } from "../events/project-log.ts";
import { HUMAN_START_EVENT } from "../work-orders/human-start.ts";
import { ApiError, apiError } from "../http/errors.ts";

/**
 * 制品接收内核：从字节流到一条可以下载的登记。
 *
 * 四条规则，每条都对应一种具体的失败：
 *
 * 1. **先收到暂存区，验完再进门。** 摘要与长度在流上边读边算，算对之前
 *    任何东西都还没进受控目录。半截的上传只会在暂存区留下一个可回收的
 *    临时文件，不会变成一条能被质量门引用的制品。
 *
 * 2. **字节先落盘，行后建。** 传输不在数据库事务里：一百兆的流放在事务里
 *    会把连接池钉住几十秒，期间任何一次心跳都要排队。事务里只做三件事：
 *    重验租约、登记、发布。事务外的失败不留下半条记录。
 *
 * 3. **失败要留案，内容不留。** 摘要对不上的上传会写一条 `failed` 记录并
 *    立刻删掉内容。留记录是为了让「为什么这次没有制品」有答案；删内容是因为
 *    我们无法证明那些字节是什么，留着就是一颗不知道什么时候会响的雷。
 *
 * 4. **受控目录名由我们拼，绝不含客户端文件名。** `storage_key` 只由
 *    projectId、来源 id 和 sha256 组成。文件名只作为元数据存着，用于下载时
 *    的 `Content-Disposition`。这样「`../../etc/passwd` 作为文件名」从一开始
 *    就不是一条路径。
 */

/* ================================================================== */
/* 词表与常量                                                          */
/* ================================================================== */

export const ARTIFACT_REPORTER_KIND = "runner";

export const ARTIFACT_SOURCES = ["run", "human"] as const;
export type ArtifactSource = (typeof ARTIFACT_SOURCES)[number];

export const ARTIFACT_KINDS = [
  "patch",
  "bundle",
  "report",
  "log",
  "test-output",
  "attachment",
  "screenshot",
] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export const ARTIFACT_STATES = ["pending", "ready", "failed"] as const;
export type ArtifactState = (typeof ARTIFACT_STATES)[number];

/**
 * 拒收理由。写成固定词表而不是自由文本，是因为调用方（Runner、界面、
 * 对账任务）需要按理由分支，而自由文本没法分支。
 */
export const ARTIFACT_FAILURES = [
  "bad-hash",
  "bad-size",
  "incomplete-stream",
  "too-large",
  "empty-stream",
  "wrong-owner",
  "not-a-runner",
  "unknown-run",
  "project-mismatch",
  "storage-failed",
] as const;
export type ArtifactFailure = (typeof ARTIFACT_FAILURES)[number];

/** 单件上限。超过就早停，不必先把 4G 读进临时目录再拒绝。 */
export const MAX_ARTIFACT_BYTES = 256 * 1024 * 1024;

export const MAX_FILENAME_LENGTH = 255;
export const MAX_CONTENT_TYPE_LENGTH = 200;

/**
 * A media type plus optional `; key=value` parameters. Tabs and spaces are fine
 * inside a parameter; CR, LF and the Unicode line separators are not, because they
 * end the header line.
 */
const MIME_TYPE_PATTERN = /^[\w.+-]+\/[\w.+-]+(;[ \t]*[\w.+-]+=(\"[^\"\r\n\u0000-\u001f\u2028\u2029]*\"|[\w.+-]+))*[ \t]*$/;
export const MAX_ARTIFACTS_PER_LIST = 200;
export const DEFAULT_ARTIFACT_LIST_LIMIT = 50;

/** 提交后事件。制品就绪要能被别的页面看见。 */
export const ARTIFACT_READY_EVENT = "artifact.ready";

export const ARTIFACT_INGEST_PERMISSION = "workOrder.read";
export const ARTIFACT_HUMAN_PERMISSION = "artifact.uploadHuman";

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const STAGING_PREFIX = "staging";
const STAGING_SUFFIX = ".part";
/** 暂存文件被放弃多久之后可以被回收任务删掉。 */
export const STAGING_GRACE_MS = 60 * 60 * 1000;

/* ================================================================== */
/* 类型                                                                */
/* ================================================================== */

export interface ArtifactStore {
  /**
   * 把流写进暂存区，边写边算摘要与长度。不校验，只如实返回。
   * `maxBytes` 超了就停止读取并抛 `too-large`。
   */
  stage(stream: AsyncIterable<Uint8Array>, maxBytes: number): Promise<StagedBytes>;
  /** 暂存文件挪到最终位置。目标位置已存在且内容相同则视为成功。 */
  promote(stagingKey: string, finalKey: string): Promise<void>;
  /** 删除暂存文件；不存在不算错。 */
  discard(stagingKey: string): Promise<void>;
  /** 最终文件是否还在（对账与下载前都要问一次）。 */
  exists(finalKey: string): Promise<boolean>;
  /** 打开最终文件用于下载。 */
  open(finalKey: string): NodeJS.ReadableStream;
  /** 回收过期的暂存文件，返回删除的个数。 */
  reapStaging(olderThanMs: number, now?: Date): Promise<number>;
}

export interface StagedBytes {
  stagingKey: string;
  byteSize: number;
  sha256: string;
}

export interface ArtifactRecord {
  id: string;
  projectId: string;
  runId: string | null;
  workOrderId: string;
  actorId: string | null;
  uploadedBy: string;
  source: ArtifactSource;
  kind: ArtifactKind;
  filename: string;
  byteSize: number;
  sha256: string;
  contentType: string;
  storageKey: string;
  state: ArtifactState;
  failureReason: string | null;
  failureDetail: string | null;
  createdAt: string;
  readyAt: string | null;
}

export interface IngestDeclaration {
  /** 客户端声明的摘要；必须与收到的字节一致。 */
  sha256: string;
  /** 客户端声明的长度；必须与收到的字节一致。 */
  byteSize: number;
  kind: ArtifactKind;
  filename: string;
  contentType?: string;
}

export interface RunArtifactInput extends IngestDeclaration {
  runId: string;
  /** 上传者的租约标识。发布前要拿它重验一次。 */
  workerId: string;
  fence: string | number;
  expectedGeneration?: number;
  commandKey?: string;
}

export interface HumanArtifactInput extends IngestDeclaration {
  workOrderId: string;
  commandKey?: string;
}

export interface IngestOutcome {
  artifact: ArtifactRecord;
  /** 同一内容重复上传：返回原本那条，新收到的字节被丢弃。 */
  reused: boolean;
  /** 因为重复而被丢弃的本次字节数。 */
  discardedBytes: number;
}

export interface IngestDeps extends ProjectGuardDeps {
  store: ArtifactStore;
  newId?: () => string;
  now?: () => Date;
}

export interface ArtifactDeps {
  pool: Pool;
  services?: ProjectGuardDeps["services"];
  integrations?: ProjectGuardDeps["integrations"];
}

export interface ListArtifactsQuery {
  runId?: string;
  workOrderId?: string;
  kind?: ArtifactKind;
  state?: ArtifactState;
  limit?: number;
}

/* ================================================================== */
/* 本地存储                                                            */
/* ================================================================== */

export interface LocalStoreOptions {
  /** 受控根目录；制品全部落在它下面。 */
  root: string;
  now?: () => Date;
}

/**
 * 默认实现：`<root>/staging/*.part` 收字节，`<root>/<key>` 是最终位置。
 *
 * 用 rename 而不是 copy，是为了让「发布」成为一个原子动作：发布之前
 * 那个文件不存在于受控路径上，发布之后它完整存在。
 */
export function createLocalArtifactStore(options: LocalStoreOptions): ArtifactStore {
  const root = path.resolve(options.root);
  const stagingDir = path.join(root, STAGING_PREFIX);

  const absolute = (key: string): string => {
    const resolved = path.resolve(root, key);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) {
      throw new ApiError("INTERNAL", `存储路径越界：${key}`, { key });
    }
    return resolved;
  };

  return {
    async stage(stream, maxBytes) {
      await mkdir(stagingDir, { recursive: true });
      const stagingKey = path.posix.join(STAGING_PREFIX, `${randomUUID()}${STAGING_SUFFIX}`);
      const absolutePath = absolute(stagingKey);

      const hasher = createHash("sha256");
      let byteSize = 0;
      const sink = createWriteStream(absolutePath);
      const write = (chunk: Buffer): Promise<void> =>
        new Promise<void>((resolve, reject) => {
          sink.write(chunk, (error) => (error ? reject(error) : resolve()));
        });

      try {
        for await (const chunk of stream) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          byteSize += buffer.byteLength;
          if (byteSize > maxBytes) {
            // 早停：剩下的字节不读，也不落地。
            throw new ApiError("VALIDATION_FAILED", `制品超过 ${maxBytes} 字节上限，已中止接收`, {
              reason: "too-large",
              maxBytes,
            });
          }
          hasher.update(buffer);
          await write(buffer);
        }
      } catch (error) {
        // 先等写入流真正关闭，再删文件。
        //
        // `destroy()` 是同步返回的：它只标记流、把关闭排进下一个 tick。
        // 紧接着 `rm` 时，写描述符可能还开着 —— 在 Linux 上这通常还能删掉
        // （unlink 对打开的文件有效），但「通常」不是保证：并发压力下残留的
        // `.part` 会让「超限之后目录里什么都不留」这条断言偶发失败，而真正
        // 的后果是磁盘上留下一份永远没人认领的半成品。
        await new Promise<void>((resolve) => {
          sink.once("close", () => resolve());
          sink.destroy();
        });
        await rm(absolutePath, { force: true });
        throw error;
      }

      await new Promise<void>((resolve, reject) => {
        sink.end((error?: Error | null) => (error ? reject(error) : resolve()));
      });

      return { stagingKey, byteSize, sha256: hasher.digest("hex") };
    },

    async promote(stagingKey, finalKey) {
      const from = absolute(stagingKey);
      const to = absolute(finalKey);
      await mkdir(path.dirname(to), { recursive: true });
      await rename(from, to);
    },

    async discard(stagingKey) {
      await rm(absolute(stagingKey), { force: true });
    },

    async exists(finalKey) {
      try {
        const info = await stat(absolute(finalKey));
        return info.isFile();
      } catch {
        return false;
      }
    },

    open(finalKey) {
      return createReadStream(absolute(finalKey));
    },

    async reapStaging(olderThanMs, now = new Date()) {
      let removed = 0;
      let entries: string[] = [];
      try {
        const { readdir } = await import("node:fs/promises");
        entries = await readdir(stagingDir);
      } catch {
        return 0;
      }
      for (const entry of entries) {
        const absolutePath = path.join(stagingDir, entry);
        try {
          const info = await stat(absolutePath);
          if (now.getTime() - info.mtimeMs >= olderThanMs) {
            await rm(absolutePath, { force: true });
            removed += 1;
          }
        } catch {
          // 已被别人删掉，或者读不到；都不算错。
        }
      }
      return removed;
    },
  };
}

/* ================================================================== */
/* 校验                                                                */
/* ================================================================== */

function assertUuid(raw: unknown, field: string): string {
  if (
    typeof raw !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)
  ) {
    throw apiError.validation(`${field} 必须是 UUID`, { field });
  }
  return raw;
}

export function isArtifactKind(value: unknown): value is ArtifactKind {
  return typeof value === "string" && (ARTIFACT_KINDS as readonly string[]).includes(value);
}

export function isArtifactState(value: unknown): value is ArtifactState {
  return typeof value === "string" && (ARTIFACT_STATES as readonly string[]).includes(value);
}

function assertKind(raw: unknown): ArtifactKind {
  if (!isArtifactKind(raw)) {
    throw apiError.validation(`kind 必须是 ${ARTIFACT_KINDS.join(" / ")} 之一`, {
      field: "kind",
      allowed: [...ARTIFACT_KINDS],
    });
  }
  return raw;
}

function assertSha256(raw: unknown): string {
  if (typeof raw !== "string" || !SHA256_PATTERN.test(raw)) {
    throw apiError.validation("sha256 必须是 64 位小写十六进制", { field: "sha256" });
  }
  return raw;
}

function assertByteSize(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) {
    throw apiError.validation("byteSize 必须是正整数", { field: "byteSize" });
  }
  if (raw > MAX_ARTIFACT_BYTES) {
    throw apiError.validation(`byteSize 不能超过 ${MAX_ARTIFACT_BYTES}`, {
      field: "byteSize",
      max: MAX_ARTIFACT_BYTES,
    });
  }
  return raw;
}

/**
 * 文件名只当元数据看，但仍然要挡两件事：控制字符（会跑进
 * `Content-Disposition` 头）和路径分隔符（有些下载器会把它当路径用）。
 */
function assertFilename(raw: unknown): string {
  if (typeof raw !== "string") {
    throw apiError.validation("filename 不能为空", { field: "filename" });
  }
  const name = raw.trim();
  if (name === "") throw apiError.validation("filename 不能为空", { field: "filename" });
  if (name.length > MAX_FILENAME_LENGTH) {
    throw apiError.validation(`filename 最多 ${MAX_FILENAME_LENGTH} 个字符`, {
      field: "filename",
    });
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw apiError.validation("filename 不能包含控制字符", { field: "filename" });
  }
  if (name.includes("/") || name.includes("\\")) {
    throw apiError.validation("filename 不能包含路径分隔符", { field: "filename" });
  }
  if (name === "." || name === "..") {
    throw apiError.validation("filename 不能是 . 或 ..", { field: "filename" });
  }
  return name;
}

function assertContentType(raw: unknown): string {
  if (raw === undefined || raw === null) return "application/octet-stream";
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation("contentType 不能为空", { field: "contentType" });
  }
  const trimmed = raw.trim();
  if (trimmed.length > MAX_CONTENT_TYPE_LENGTH) {
    throw apiError.validation(`contentType 最多 ${MAX_CONTENT_TYPE_LENGTH} 个字符`, {
      field: "contentType",
    });
  }
  // `\s` in a JS regex matches CR/LF/U+2028/U+2029 as well as spaces, so the old
  // pattern accepted `text/plain;a=b\r\nc=d` — which then made Fastify's header
  // writer throw `ERR_INVALID_CHAR` and turned every download of that artifact into
  // a 500. Spaces are allowed inside parameters; line breaks are not.
  if (!MIME_TYPE_PATTERN.test(trimmed)) {
    throw apiError.validation("contentType 不是合法的 MIME 类型", { field: "contentType" });
  }
  return trimmed;
}

function assertCommandKey(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation("commandKey 不能为空", { field: "commandKey" });
  }
  const trimmed = raw.trim();
  if (trimmed.length > 200) {
    throw apiError.validation("commandKey 最多 200 个字符", { field: "commandKey" });
  }
  return trimmed;
}

function assertLimit(raw: unknown): number {
  if (raw === undefined || raw === null) return DEFAULT_ARTIFACT_LIST_LIMIT;
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    throw apiError.validation("limit 必须是整数", { field: "limit" });
  }
  if (raw < 1 || raw > MAX_ARTIFACTS_PER_LIST) {
    throw apiError.validation(`limit 必须在 1 到 ${MAX_ARTIFACTS_PER_LIST} 之间`, {
      field: "limit",
      min: 1,
      max: MAX_ARTIFACTS_PER_LIST,
    });
  }
  return raw;
}

/* ================================================================== */
/* 行映射                                                              */
/* ================================================================== */

interface ArtifactRow {
  id: string;
  project_id: string;
  run_id: string | null;
  work_order_id: string;
  actor_id: string | null;
  uploaded_by: string;
  source: string;
  kind: string;
  filename: string;
  byte_size: string | number;
  sha256: string;
  content_type: string;
  storage_key: string;
  state: string;
  failure_reason: string | null;
  failure_detail: string | null;
  created_at: Date;
  ready_at: Date | null;
}

const ARTIFACT_COLUMNS = `id, project_id, run_id, work_order_id, actor_id, uploaded_by,
       source, kind, filename, byte_size::text AS byte_size, sha256, content_type,
       storage_key, state, failure_reason, failure_detail, created_at, ready_at`;

function toArtifact(row: ArtifactRow): ArtifactRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    runId: row.run_id,
    workOrderId: row.work_order_id,
    actorId: row.actor_id,
    uploadedBy: row.uploaded_by,
    source: row.source as ArtifactSource,
    kind: row.kind as ArtifactKind,
    filename: row.filename,
    byteSize: Number(row.byte_size),
    sha256: row.sha256,
    contentType: row.content_type,
    storageKey: row.storage_key,
    state: row.state as ArtifactState,
    failureReason: row.failure_reason,
    failureDetail: row.failure_detail,
    createdAt: row.created_at.toISOString(),
    readyAt: row.ready_at === null ? null : row.ready_at.toISOString(),
  };
}

/**
 * 受控路径由我们自己拼：`<projectId>/<来源 id>/<sha256>`。
 *
 * 刻意**不带扩展名、不带文件名**。带扩展名就要从客户端文件名里取，那等于
 * 让上传者决定我们磁盘上的路径；不带文件名则同一内容在同一来源下必然
 * 落在同一个位置，重复上传天然幂等。
 */
export function artifactStorageKey(input: {
  projectId: string;
  runId?: string | null;
  workOrderId: string;
  sha256: string;
}): string {
  const scope = input.runId ?? `human-${input.workOrderId}`;
  return `${input.projectId}/${scope}/${input.sha256}`;
}

/* ================================================================== */
/* 读                                                                  */
/* ================================================================== */

async function readArtifactRow(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  projectId: string,
  artifactId: string,
): Promise<ArtifactRow | null> {
  const result = await reader.query<ArtifactRow>(
    `SELECT ${ARTIFACT_COLUMNS} FROM artifacts WHERE project_id = $1 AND id = $2`,
    [projectId, artifactId],
  );
  return result.rows[0] ?? null;
}

/**
 * 读一条制品。不存在与不属于这个项目都是 404——不泄漏「这个 id 存在但
 * 不归你」。
 */
export async function readArtifact(
  deps: ArtifactDeps,
  principal: Principal,
  projectId: string,
  artifactId: string,
): Promise<ArtifactRecord> {
  await requireProjectRole(deps, principal, projectId, ARTIFACT_INGEST_PERMISSION);
  const row = await readArtifactRow(deps.pool, projectId, assertUuid(artifactId, "artifactId"));
  if (row === null) throw apiError.notFound("制品不存在或无权访问");
  return toArtifact(row);
}

export async function listArtifacts(
  deps: ArtifactDeps,
  principal: Principal,
  projectId: string,
  query: ListArtifactsQuery = {},
): Promise<readonly ArtifactRecord[]> {
  await requireProjectRole(deps, principal, projectId, ARTIFACT_INGEST_PERMISSION);
  const limit = assertLimit(query.limit);
  const conditions = ["project_id = $1"];
  const params: unknown[] = [projectId];

  if (query.runId !== undefined) {
    params.push(assertUuid(query.runId, "runId"));
    conditions.push(`run_id = $${params.length}`);
  }
  if (query.workOrderId !== undefined) {
    params.push(assertUuid(query.workOrderId, "workOrderId"));
    conditions.push(`work_order_id = $${params.length}`);
  }
  if (query.kind !== undefined) {
    params.push(assertKind(query.kind));
    conditions.push(`kind = $${params.length}`);
  }
  if (query.state !== undefined) {
    if (!isArtifactState(query.state)) {
      throw apiError.validation(`state 必须是 ${ARTIFACT_STATES.join(" / ")} 之一`, {
        field: "state",
        allowed: [...ARTIFACT_STATES],
      });
    }
    params.push(query.state);
    conditions.push(`state = $${params.length}`);
  }

  params.push(limit);
  const result = await deps.pool.query<ArtifactRow>(
    `SELECT ${ARTIFACT_COLUMNS}
       FROM artifacts
      WHERE ${conditions.join(" AND ")}
      ORDER BY created_at DESC, id DESC
      LIMIT $${params.length}`,
    params,
  );
  return result.rows.map(toArtifact);
}

/**
 * 「这件制品能不能被质量门引用」的唯一判据。
 *
 * 单独成一个函数的原因：凡是需要「有制品才算通过」的地方都要问同一个
 * 问题，散落成 `state === "ready"` 的判断早晚会有人写成 `!== "failed"`。
 */
export function artifactIsUsable(artifact: ArtifactRecord): boolean {
  return artifact.state === "ready";
}

/**
 * 质量门的入口：要求某工单的某几类制品**都已就绪**。
 *
 * 失败制品不算数——它留在表里是为了解释缺失，不是为了顶替。
 */
export async function assertArtifactsReady(
  reader: EventReader,
  projectId: string,
  workOrderId: string,
  kinds: readonly ArtifactKind[],
): Promise<readonly ArtifactRecord[]> {
  if (kinds.length === 0) return [];
  const result = await reader.query<ArtifactRow>(
    `SELECT ${ARTIFACT_COLUMNS}
       FROM artifacts
      WHERE project_id = $1 AND work_order_id = $2 AND state = 'ready'
        AND kind = ANY($3::text[])`,
    [projectId, workOrderId, [...kinds]],
  );
  const byKind = new Map<ArtifactKind, ArtifactRecord>();
  for (const row of result.rows) {
    const artifact = toArtifact(row);
    if (!byKind.has(artifact.kind)) byKind.set(artifact.kind, artifact);
  }
  const missing = kinds.filter((kind) => !byKind.has(kind));
  if (missing.length > 0) {
    throw new ApiError(
      "DEPENDENCY_NOT_READY",
      `还有 ${missing.length} 类制品没有就绪：${missing.join("、")}`,
      { workOrderId, missing },
    );
  }
  return kinds.map((kind) => byKind.get(kind)!);
}

/* ================================================================== */
/* 写：两条来源共用的发布环节                                          */
/* ================================================================== */

interface PublishParams {
  projectId: string;
  runId: string | null;
  workOrderId: string;
  actorId: string | null;
  uploadedBy: string;
  source: ArtifactSource;
  declaration: IngestDeclaration;
  staged: StagedBytes;
  originalFilename: string;
}

/**
 * 事务内的发布。
 *
 * 顺序是刻意的：先验资格，再建行，再挪文件，最后置 ready。挪文件在
 * COMMIT 之前——如果 COMMIT 失败，磁盘上会多一个孤儿文件（回收任务能扫到），
 * 但如果反过来先 COMMIT 再挪，就会留下一条指向不存在文件的 ready 记录，
 * 那是下载时报 500 的坑。
 */
async function publishInside(
  client: PoolClient,
  deps: IngestDeps,
  params: PublishParams,
  newId: string,
): Promise<ArtifactRecord> {
  const key = artifactStorageKey({
    projectId: params.projectId,
    runId: params.runId,
    workOrderId: params.workOrderId,
    sha256: params.staged.sha256,
  });

  const inserted = await client.query<ArtifactRow>(
    `INSERT INTO artifacts (
       id, project_id, run_id, work_order_id, actor_id, uploaded_by,
       source, kind, filename, byte_size, sha256, content_type,
       storage_key, state, created_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9, $10, $11, $12,
       $13, 'pending', now()
     )
     RETURNING ${ARTIFACT_COLUMNS}`,
    [
      newId,
      params.projectId,
      params.runId,
      params.workOrderId,
      params.actorId,
      params.uploadedBy,
      params.source,
      params.declaration.kind,
      params.declaration.filename,
      params.staged.byteSize,
      params.staged.sha256,
      params.declaration.contentType ?? "application/octet-stream",
      key,
    ],
  );

  await deps.store.promote(params.staged.stagingKey, key);

  const ready = await client.query<ArtifactRow>(
    `UPDATE artifacts
        SET state = 'ready', ready_at = now()
      WHERE project_id = $1 AND id = $2
      RETURNING ${ARTIFACT_COLUMNS}`,
    [params.projectId, newId],
  );

  const row = ready.rows[0] ?? inserted.rows[0];
  if (row === undefined) {
    throw apiError.internal("刚刚登记的制品无法读回");
  }

  await appendProjectEvent(client, {
    projectId: params.projectId,
    type: ARTIFACT_READY_EVENT,
    resourceId: newId,
    version: 1,
    summary: {
      artifactId: newId,
      workOrderId: params.workOrderId,
      runId: params.runId,
      kind: params.declaration.kind,
      sha256: params.staged.sha256,
      byteSize: params.staged.byteSize,
      source: params.source,
      uploadedBy: params.uploadedBy,
    },
  });

  return toArtifact(row);
}

/**
 * 摘要对不上的上传：写一条 `failed` 记录，删掉内容。
 *
 * 用独立事务而不是「在同一个事务里 throw」，是因为我们要保留这条记录——
 * 让它在同一个事务里报错，记录会跟着一起回滚，等于什么都没留下。
 */
async function recordFailure(
  deps: IngestDeps,
  params: {
    projectId: string;
    runId: string | null;
    workOrderId: string;
    actorId: string | null;
    uploadedBy: string;
    source: ArtifactSource;
    declaration: IngestDeclaration;
    reason: ArtifactFailure;
    detail: string;
    newId: () => string;
  },
): Promise<ArtifactRecord> {
  const id = params.newId();
  const inserted = await deps.pool.query<ArtifactRow>(
    `INSERT INTO artifacts (
       id, project_id, run_id, work_order_id, actor_id, uploaded_by,
       source, kind, filename, byte_size, sha256, content_type,
       storage_key, state, failure_reason, failure_detail, created_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9, $10, $11, $12,
       $13, 'failed', $14, $15, now()
     )
     RETURNING ${ARTIFACT_COLUMNS}`,
    [
      id,
      params.projectId,
      params.runId,
      params.workOrderId,
      params.actorId,
      params.uploadedBy,
      params.source,
      params.declaration.kind,
      params.declaration.filename,
      params.declaration.byteSize,
      // 失败行的 sha256 列存**声明值**：它记录的是「有人声称这是 X」，
      // 与「实际收到的是 Y」一起构成证据。
      params.declaration.sha256,
      params.declaration.contentType ?? "application/octet-stream",
      artifactStorageKey({
        projectId: params.projectId,
        runId: params.runId,
        workOrderId: params.workOrderId,
        sha256: params.declaration.sha256,
      }),
      params.reason,
      params.detail,
    ],
  );
  const row = inserted.rows[0];
  if (row === undefined) throw apiError.internal("无法登记失败的制品");
  return toArtifact(row);
}

/* ================================================================== */
/* 写：运行产物                                                        */
/* ================================================================== */

interface RunRow {
  id: string;
  project_id: string;
  work_order_id: string;
  state: string;
  generation: number;
}

/**
 * Runner 上传一件运行产物。
 *
 * 鉴权走**运行**而不是项目角色：Runner 没有项目成员身份，它有的是租约。
 * 发布前重验一次租约——上传可以耗掉几十秒，开始时有资格不代表结束时还有。
 */
export async function ingestRunArtifact(
  deps: IngestDeps,
  principal: Principal,
  stream: AsyncIterable<Uint8Array>,
  input: RunArtifactInput,
): Promise<IngestOutcome> {
  if (principal.kind !== ARTIFACT_REPORTER_KIND) {
    throw apiError.forbidden("只有 Runner 可以上传运行产物；人工附件走人工入口");
  }

  const runId = assertUuid(input.runId, "runId");
  const declaration: IngestDeclaration = {
    sha256: assertSha256(input.sha256),
    byteSize: assertByteSize(input.byteSize),
    kind: assertKind(input.kind),
    filename: assertFilename(input.filename),
    contentType: assertContentType(input.contentType),
  };
  const commandKey = assertCommandKey(input.commandKey);
  const newId = deps.newId ?? (() => randomUUID());

  const runResult = await deps.pool.query<RunRow>(
    `SELECT id, project_id, work_order_id, state, generation
       FROM runs
      WHERE id = $1`,
    [runId],
  );
  const run = runResult.rows[0];
  if (run === undefined) {
    throw new ApiError("NOT_FOUND", "这条运行不存在或无权访问", { failure: "unknown-run" });
  }
  if (
    input.expectedGeneration !== undefined &&
    input.expectedGeneration !== run.generation
  ) {
    throw new ApiError(
      "STALE_VERSION",
      `运行的代次已变（当前 ${run.generation}），这次上传属于已作废的执行`,
      { currentGeneration: run.generation, expectedGeneration: input.expectedGeneration },
    );
  }

  // 先收再验：收的过程不受租约影响，验的那一刻才需要。
  const staged = await deps.store.stage(stream, MAX_ARTIFACT_BYTES);

  if (staged.byteSize === 0) {
    await deps.store.discard(staged.stagingKey);
    const artifact = await recordFailure(deps, {
      projectId: run.project_id,
      runId,
      workOrderId: run.work_order_id,
      actorId: null,
      uploadedBy: principal.id,
      source: "run",
      declaration,
      reason: "empty-stream",
      detail: "收到的字节流为空",
      newId,
    });
    throw new ApiError("VALIDATION_FAILED", "制品内容为空", {
      reason: "empty-stream",
      artifactId: artifact.id,
    });
  }

  if (staged.sha256 !== declaration.sha256) {
    await deps.store.discard(staged.stagingKey);
    const artifact = await recordFailure(deps, {
      projectId: run.project_id,
      runId,
      workOrderId: run.work_order_id,
      actorId: null,
      uploadedBy: principal.id,
      source: "run",
      declaration,
      reason: "bad-hash",
      detail: `声明 ${declaration.sha256}，实际 ${staged.sha256}，${staged.byteSize} 字节`,
      newId,
    });
    throw new ApiError("VALIDATION_FAILED", "制品摘要与声明不一致，已拒收", {
      reason: "bad-hash",
      declaredSha256: declaration.sha256,
      actualSha256: staged.sha256,
      artifactId: artifact.id,
    });
  }

  if (staged.byteSize !== declaration.byteSize) {
    await deps.store.discard(staged.stagingKey);
    const artifact = await recordFailure(deps, {
      projectId: run.project_id,
      runId,
      workOrderId: run.work_order_id,
      actorId: null,
      uploadedBy: principal.id,
      source: "run",
      declaration,
      reason: "bad-size",
      detail: `声明 ${declaration.byteSize} 字节，实际收到 ${staged.byteSize} 字节`,
      newId,
    });
    throw new ApiError("VALIDATION_FAILED", "制品长度与声明不一致，已拒收", {
      reason: "bad-size",
      declaredByteSize: declaration.byteSize,
      actualByteSize: staged.byteSize,
      artifactId: artifact.id,
    });
  }

  try {
    const outcome = await withTransaction(deps.pool, async (client) => {
      // 重验租约：上传期间租约可能已经过期或被新的 owner 顶掉。
      await requireLease(client, {
        runId,
        workerId: input.workerId,
        fence: input.fence,
        scope: "artifact",
        ...(deps.now === undefined ? {} : { now: deps.now() }),
      });

      const write = async (): Promise<IngestOutcome> => {
        const existing = await client.query<ArtifactRow>(
          `SELECT ${ARTIFACT_COLUMNS}
             FROM artifacts
            WHERE run_id = $1 AND sha256 = $2 AND kind = $3 AND state <> 'failed'`,
          [runId, staged.sha256, declaration.kind],
        );
        const found = existing.rows[0];
        if (found !== undefined) {
          // 同内容同用途：返回原本那条，本次字节丢弃。
          return { artifact: toArtifact(found), reused: true, discardedBytes: staged.byteSize };
        }
        const artifact = await publishInside(
          client,
          deps,
          {
            projectId: run.project_id,
            runId,
            workOrderId: run.work_order_id,
            actorId: null,
            uploadedBy: principal.id,
            source: "run",
            declaration,
            staged,
            originalFilename: declaration.filename,
          },
          newId(),
        );
        return { artifact, reused: false, discardedBytes: 0 };
      };

      if (commandKey === undefined) return write();

      const fingerprint = hashRequest(
        canonicalJson({
          runId,
          sha256: declaration.sha256,
          byteSize: declaration.byteSize,
          kind: declaration.kind,
          filename: declaration.filename,
        }),
      );
      const receipt = await withReceipt(
        client,
        {
          projectId: run.project_id,
          principalId: principal.id,
          operation: "run.artifact",
          resourceId: runId,
        },
        commandKey,
        fingerprint,
        write,
      );
      return receipt.value;
    });

    // 暂存文件还在，说明这次没有 promote（重复内容或收据回放）。收拾掉。
    if (await deps.store.exists(staged.stagingKey)) {
      await deps.store.discard(staged.stagingKey);
    }
    return outcome;
  } catch (error) {
    if (await deps.store.exists(staged.stagingKey)) {
      await deps.store.discard(staged.stagingKey);
    }
    throw error;
  }
}

/* ================================================================== */
/* 写：人工附件                                                        */
/* ================================================================== */

interface OrderRow {
  id: string;
  project_id: string;
  state: string;
}

/**
 * 人上传附件。与运行产物共用同一个接收与发布内核，只是来源字段不同：
 * `run_id` 为空、`actor_id` 是本人。
 *
 * 权限用 `artifact.uploadHuman`，并且 guard 会核对「是不是本人的工单」——
 * 人不该能给别人的工单塞证据。
 */
export async function ingestHumanArtifact(
  deps: IngestDeps,
  principal: Principal,
  projectId: string,
  stream: AsyncIterable<Uint8Array>,
  input: HumanArtifactInput,
): Promise<IngestOutcome> {
  if (principal.kind !== "human") {
    throw apiError.forbidden("人工附件只能由本人上传，受托服务不能代传");
  }
  assertUuid(projectId, "projectId");
  const workOrderId = assertUuid(input.workOrderId, "workOrderId");
  const declaration: IngestDeclaration = {
    sha256: assertSha256(input.sha256),
    byteSize: assertByteSize(input.byteSize),
    kind: assertKind(input.kind),
    filename: assertFilename(input.filename),
    contentType: assertContentType(input.contentType),
  };
  const commandKey = assertCommandKey(input.commandKey);
  const newId = deps.newId ?? (() => randomUUID());

  const orderResult = await deps.pool.query<OrderRow>(
    `SELECT id, project_id, state FROM work_orders WHERE project_id = $1 AND id = $2`,
    [projectId, workOrderId],
  );
  const order = orderResult.rows[0];
  if (order === undefined) throw apiError.notFound("工单不存在或无权访问");

  // 「谁是这张工单的人」没有列可读——工单表刻意没有 assignee。真话在时间线上：
  // 谁按下了开工。把那个 id 交给 guard 校验，`artifact.uploadHuman` 才真的在
  // 挡人，而不是拿 principal 和自己比。
  const start = await deps.pool.query<{ summary: Record<string, unknown> }>(
    `SELECT summary
       FROM project_events
      WHERE project_id = $1 AND resource_id = $2 AND type = $3
      ORDER BY seq DESC
      LIMIT 1`,
    [projectId, workOrderId, HUMAN_START_EVENT],
  );
  const startedBy = start.rows[0]?.summary["startedBy"];
  if (typeof startedBy !== "string" || startedBy === "") {
    throw new ApiError(
      "DEPENDENCY_NOT_READY",
      "这张人工工单还没有被任何人开工，先开工再附证据",
      { workOrderId },
    );
  }

  await requireProjectRole(deps, principal, projectId, ARTIFACT_HUMAN_PERMISSION, {
    humanAssignee: startedBy,
  });

  const staged = await deps.store.stage(stream, MAX_ARTIFACT_BYTES);

  if (staged.byteSize === 0) {
    await deps.store.discard(staged.stagingKey);
    await recordFailure(deps, {
      projectId,
      runId: null,
      workOrderId,
      actorId: principal.id,
      uploadedBy: principal.id,
      source: "human",
      declaration,
      reason: "empty-stream",
      detail: "收到的字节流为空",
      newId,
    });
    throw new ApiError("VALIDATION_FAILED", "附件内容为空", { reason: "empty-stream" });
  }

  if (staged.sha256 !== declaration.sha256 || staged.byteSize !== declaration.byteSize) {
    await deps.store.discard(staged.stagingKey);
    const reason: ArtifactFailure =
      staged.sha256 !== declaration.sha256 ? "bad-hash" : "bad-size";
    await recordFailure(deps, {
      projectId,
      runId: null,
      workOrderId,
      actorId: principal.id,
      uploadedBy: principal.id,
      source: "human",
      declaration,
      reason,
      detail:
        reason === "bad-hash"
          ? `声明 ${declaration.sha256}，实际 ${staged.sha256}`
          : `声明 ${declaration.byteSize} 字节，实际 ${staged.byteSize} 字节`,
      newId,
    });
    throw new ApiError("VALIDATION_FAILED", "附件与声明不一致，已拒收", {
      reason,
      declaredSha256: declaration.sha256,
      actualSha256: staged.sha256,
    });
  }

  try {
    const outcome = await withTransaction(deps.pool, async (client) => {
      const write = async (): Promise<IngestOutcome> => {
        const existing = await client.query<ArtifactRow>(
          `SELECT ${ARTIFACT_COLUMNS}
             FROM artifacts
            WHERE work_order_id = $1 AND run_id IS NULL
              AND sha256 = $2 AND kind = $3 AND state <> 'failed'`,
          [workOrderId, staged.sha256, declaration.kind],
        );
        const found = existing.rows[0];
        if (found !== undefined) {
          return { artifact: toArtifact(found), reused: true, discardedBytes: staged.byteSize };
        }
        const artifact = await publishInside(
          client,
          deps,
          {
            projectId,
            runId: null,
            workOrderId,
            actorId: principal.id,
            uploadedBy: principal.id,
            source: "human",
            declaration,
            staged,
            originalFilename: declaration.filename,
          },
          newId(),
        );
        return { artifact, reused: false, discardedBytes: 0 };
      };

      if (commandKey === undefined) return write();

      const fingerprint = hashRequest(
        canonicalJson({
          projectId,
          workOrderId,
          sha256: declaration.sha256,
          byteSize: declaration.byteSize,
          kind: declaration.kind,
          filename: declaration.filename,
        }),
      );
      const receipt = await withReceipt(
        client,
        {
          projectId,
          principalId: principal.id,
          operation: "workOrder.humanArtifact",
          resourceId: workOrderId,
        },
        commandKey,
        fingerprint,
        write,
      );
      return receipt.value;
    });

    // 暂存文件还在，说明这次没有 promote（重复内容或收据回放）。收拾掉。
    if (await deps.store.exists(staged.stagingKey)) {
      await deps.store.discard(staged.stagingKey);
    }
    return outcome;
  } catch (error) {
    if (await deps.store.exists(staged.stagingKey)) {
      await deps.store.discard(staged.stagingKey);
    }
    throw error;
  }
}

/* ================================================================== */
/* 回收                                                                */
/* ================================================================== */

/**
 * 回收放置超过 `STAGING_GRACE_MS` 的暂存文件。
 *
 * 交给周期性任务调用，而不是在上传路径上顺手做：上传路径越短越好，
 * 而这里慢一点没关系。
 */
export async function reapAbandonedStaging(
  store: ArtifactStore,
  now: Date = new Date(),
): Promise<number> {
  return store.reapStaging(STAGING_GRACE_MS, now);
}
