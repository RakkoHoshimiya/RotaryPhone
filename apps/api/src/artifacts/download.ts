import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";

import type { Principal } from "../auth/principal.ts";
import { requireProjectRole, type ProjectGuardDeps } from "../auth/project-guard.ts";
import { ApiError, apiError } from "../http/errors.ts";
import { ARTIFACT_INGEST_PERMISSION, type ArtifactStore } from "./ingest.ts";

/**
 * 制品下载：把一份已授权、已就绪的制品交给客户端。
 *
 * 这个模块不长，但它守着四条边界，每条都对应一种真实的越界方式：
 *
 * 1. **不把内部路径交出去。** 响应里永远没有 `storage_key`。客户端拿到的是
 *    制品 id 和文件名；存储布局是服务端的实现细节，一旦泄漏，「受控目录」
 *    就只是名义上的受控——下次有人调整目录结构，就有人拿着旧路径去猜。
 *
 * 2. **「能看见」和「能取走」是两件事。** 列表与详情只按项目过滤，下载还
 *    多两条：`state = 'ready'` 与「存储里真的有这个文件」。前者挡住
 *    `pending` / `failed`——一份正在写或已经坏掉的制品被人下载走，会被当成
 *    「证据」引用；后者挡住「行还在、文件没了」，那种时候回一个 200 配空流
 *    是最坏的答案。
 *
 * 3. **越界与跨项目都答 404。** 制品不属于这个项目、或者 id 根本不存在，
 *    对外是同一句话。给出 403 等于告诉对方「这个 id 是真的，只是不归你」。
 *
 * 4. **摘要要在下载前重算一次。** 台账里的 `sha256` 是上传那一刻算的。文件
 *    在磁盘上躺了几天之后，唯一能证明「你拿到的就是当时那份」的办法是重算
 *    并比对。不符就不发（`hash-mismatch`），并且**不修正台账**——谁来改这条
 *    记录是运维的事，下载路径不该顺手把证据改成另一个样子。
 *
 * 本模块不做的事：
 *  - 不写数据库。下载是只读的：一次读失败不该改动任何状态。
 *  - 不做断点续传与范围请求。要做的话得先决定「半截文件算不算送达」，
 *    那是另一个问题。
 *  - 不生成临时下载链接。制品在项目私有存储里，签名链接需要一套过期与撤销
 *    策略；现在的边界是「控制面确认过身份之后才把流打开」。
 */

/* ================================================================== */
/* 词表与常量                                                          */
/* ================================================================== */

/** 下载要求的项目权限。与「读制品」同一个：能看见就该能取走。 */
export const ARTIFACT_DOWNLOAD_PERMISSION = ARTIFACT_INGEST_PERMISSION;

/** 下载被拒绝的理由，统一挂在 `details.reason` 上。 */
export const DOWNLOAD_FAILURES = [
  "not-ready",
  "missing-object",
  "hash-mismatch",
  "size-mismatch",
  "bad-storage-key",
] as const;
export type DownloadFailure = (typeof DOWNLOAD_FAILURES)[number];

/**
 * 可下载的状态集合。
 *
 * 写成一个数组而不是内联 `=== "ready"`，是为了让「为什么 pending 不行」有
 * 一个能写注释、能被测试逐个枚举的位置。
 */
export const DOWNLOADABLE_STATES = ["ready"] as const;

/** 内联预览的类型白名单。其余一律 `attachment`，浏览器就不会去渲染它。 */
export const INLINE_SAFE_TYPES = ["image/png", "image/jpeg", "image/webp", "text/plain"] as const;

/** 台账里没有可用文件名时的兜底。 */
export const FALLBACK_FILENAME = "artifact.bin";

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* ================================================================== */
/* 类型                                                                */
/* ================================================================== */

/** 台账里的一行，只取下载用得到的列。 */
interface ArtifactDownloadRow {
  id: string;
  project_id: string;
  run_id: string | null;
  work_order_id: string;
  kind: string;
  filename: string;
  byte_size: string;
  sha256: string;
  content_type: string;
  storage_key: string;
  state: string;
  ready_at: Date | null;
}

/**
 * 下载所需的台账投影。
 *
 * 刻意不含 `storageKey`：HTTP 层拿到这个对象就够了，受控键留在模块内部。
 */
export interface DownloadDescriptor {
  readonly artifactId: string;
  readonly projectId: string;
  readonly runId: string | null;
  readonly workOrderId: string;
  readonly kind: string;
  readonly filename: string;
  readonly byteSize: number;
  readonly sha256: string;
  readonly contentType: string;
  readonly readyAt: string;
}

/**
 * 一次成功的下载：元数据 + 一个可以读的流。
 *
 * 流是惰性打开的（`open`），因为 HTTP 层可能因为客户端断开而根本不需要读它。
 * 先打开再丢弃，在多连接池上就是白白占一个 fd。
 */
export interface ArtifactDownload {
  readonly descriptor: DownloadDescriptor;
  readonly headers: Readonly<Record<string, string>>;
  /** 打开字节流。每次调用返回一个新的流，调用方负责关闭。 */
  readonly open: () => AsyncIterable<Uint8Array>;
  /** 重算后的摘要；未开启校验时等于台账里的值。 */
  readonly verifiedSha256: string;
}

/**
 * 下载依赖。
 *
 * `store` 只要读侧的能力就够，但直接复用 `ArtifactStore` 全接口：上传与下载
 * 面对的是同一个受控目录，让它有两个类型会让「这个存储到底能做什么」变得
 * 含糊。真正限制写权限的是本模块不调 `stage` / `promote`。
 */
export interface DownloadDeps extends ProjectGuardDeps {
  readonly store: ArtifactStore;
}

export interface DownloadOptions {
  /** 浏览器里直接看还是落盘。默认落盘（`attachment`）。 */
  readonly inline?: boolean;
  /** 是否重算摘要。默认 `true`。 */
  readonly verify?: boolean;
}

export interface DownloadHeaderInput {
  readonly descriptor: DownloadDescriptor;
  readonly inline?: boolean;
}

/* ================================================================== */
/* 校验                                                                */
/* ================================================================== */

function assertUuid(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !UUID_PATTERN.test(raw)) {
    throw apiError.validation(`${field} 必须是 UUID`, { field });
  }
  return raw;
}

/**
 * 受控键的形状检查。
 *
 * 上传时 `storageKey` 由服务端自己拼（`artifactStorageKey`），所以这里不是
 * 在防「用户输入了一个坏路径」，而是在防**台账被写坏**。两种都要拦：一个以
 * `/` 开头或者含 `..` 的键，到了 `path.resolve(root, key)` 那里就是一次目录
 * 越界，而那个函数是仓库里唯一还相信调用方的地方。
 */
export function assertStorageKey(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new ApiError("INTERNAL", "台账里的存储键为空，拒绝发下载", {
      field: "storageKey",
      reason: "bad-storage-key",
    });
  }
  const key = raw.trim();
  if (key.startsWith("/") || key.includes("\\")) {
    throw new ApiError("INTERNAL", "存储键不是相对路径（含反斜杠或以 / 开头），拒绝发下载", {
      field: "storageKey",
      reason: "bad-storage-key",
    });
  }
  if (key.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new ApiError("INTERNAL", "存储键含空段或 `..`，拒绝发下载", {
      field: "storageKey",
      reason: "bad-storage-key",
    });
  }
  return key;
}

/**
 * `Content-Disposition` 的文件名转义。
 *
 * 中文文件名不能直接进 token 位置（RFC 6266 的 `filename=` 只允许 ASCII），
 * 所以同时给 `filename`（ASCII 兜底）与 `filename*`（UTF-8 百分号编码）。
 * 只给前者会让「设计说明.md」变成一串下划线；只给后者则老客户端取不到名字。
 */
export function contentDisposition(filename: string, inline = false): string {
  const type = inline ? "inline" : "attachment";
  return `${type}; filename="${asciiFallback(filename)}"; filename*=UTF-8''${encodeURIComponent(
    filename,
  )}`;
}

/**
 * ASCII 兜底名：控制字符、引号、反斜杠与非 ASCII 一律换成下划线。
 *
 * 保留引号会让 `Content-Disposition` 的头断在中间——那是一个可以注入响应头
 * 的洞，不是排版问题。
 */
export function asciiFallback(filename: string): string {
  const cleaned = filename
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, "_")
    .replace(/["\\]/g, "_")
    .replace(/[^\x20-\x7e]/g, "_")
    .trim();
  return cleaned === "" ? FALLBACK_FILENAME : cleaned;
}

/** 预览白名单：只有这几种能在浏览器里直接显示。 */
export function isInlineSafe(contentType: string): boolean {
  return (INLINE_SAFE_TYPES as readonly string[]).includes(contentType.toLowerCase());
}

/**
 * 这次下载该不该被拒。
 *
 * 单独成一个纯函数，是因为「为什么不能下」有三种完全不同的原因，而它们在
 * HTTP 上分得开：状态不对是冲突，对象不在是 404，摘要不符是 500。混成一个
 * `null` 之后再猜，就会有人把「文件丢了」答成「你没权限」。
 */
export type DownloadVerdict =
  | { readonly kind: "ok" }
  | { readonly kind: "refused"; readonly reason: DownloadFailure; readonly detail: string };

export function judgeDownload(input: {
  readonly state: string;
  readonly objectExists: boolean;
  readonly declaredSha256: string;
  readonly actualSha256: string | null;
  readonly declaredByteSize: number;
  readonly actualByteSize: number | null;
}): DownloadVerdict {
  if (!(DOWNLOADABLE_STATES as readonly string[]).includes(input.state)) {
    return {
      kind: "refused",
      reason: "not-ready",
      detail: `制品当前状态为 ${input.state}，只有 ready 的制品可以下载`,
    };
  }
  if (!input.objectExists) {
    return {
      kind: "refused",
      reason: "missing-object",
      detail: "台账里有这条制品，但受控存储里找不到对应对象",
    };
  }
  if (input.actualSha256 !== null && input.actualSha256 !== input.declaredSha256) {
    return {
      kind: "refused",
      reason: "hash-mismatch",
      detail: `台账记录 ${input.declaredSha256}，磁盘上是 ${input.actualSha256}`,
    };
  }
  if (input.actualByteSize !== null && input.actualByteSize !== input.declaredByteSize) {
    return {
      kind: "refused",
      reason: "size-mismatch",
      detail: `台账记录 ${input.declaredByteSize} 字节，磁盘上是 ${input.actualByteSize} 字节`,
    };
  }
  return { kind: "ok" };
}

/* ================================================================== */
/* 读台账                                                              */
/* ================================================================== */

const DOWNLOAD_COLUMNS = `id, project_id, run_id, work_order_id, kind, filename,
       byte_size::text AS byte_size, sha256, content_type, storage_key, state, ready_at`;

async function readDownloadRow(
  reader: Pick<Pool, "query"> | Pick<PoolClient, "query">,
  projectId: string,
  artifactId: string,
): Promise<ArtifactDownloadRow | null> {
  const result = await reader.query<ArtifactDownloadRow>(
    `SELECT ${DOWNLOAD_COLUMNS} FROM artifacts WHERE project_id = $1 AND id = $2`,
    [projectId, artifactId],
  );
  return result.rows[0] ?? null;
}

function toDescriptor(row: ArtifactDownloadRow): DownloadDescriptor {
  return {
    artifactId: row.id,
    projectId: row.project_id,
    runId: row.run_id,
    workOrderId: row.work_order_id,
    kind: row.kind,
    filename: row.filename,
    byteSize: Number(row.byte_size),
    sha256: row.sha256,
    contentType: row.content_type,
    readyAt: row.ready_at === null ? "" : row.ready_at.toISOString(),
  };
}

/* ================================================================== */
/* 流                                                                  */
/* ================================================================== */

/**
 * 把 `NodeJS.ReadableStream` 包成 `AsyncIterable<Uint8Array>`。
 *
 * `ArtifactStore.open` 给的是 Node 流（给 Fastify 直接 `reply.send` 用的），
 * 而重算摘要需要 `for await`。两者互转很便宜，但**必须在错误时也把迭代
 * 结束掉**——一个卡住的流会让下载请求永远挂着。
 */
async function* iterateStream(stream: NodeJS.ReadableStream): AsyncIterable<Uint8Array> {
  const iterator = (stream as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]?.();
  if (iterator === undefined) {
    throw new ApiError("INTERNAL", "受控存储返回的流不可迭代");
  }
  for (;;) {
    const step = await iterator.next();
    if (step.done === true) return;
    yield step.value;
  }
}

/** 一边读一边算摘要与长度：下载路径上不可能先读两遍。 */
/**
 * 边读边算摘要，同时把字节留下来。
 *
 * 留下来的这一份是为了让调用方不必再读一遍盘：此前 `verify: true` 时先把整个
 * 对象读一遍算哈希，`open()` 又被调用一次、整份 `Buffer.concat` 到内存里。
 * 一份 256MB 的制品因此要走两遍 IO、并在内存里驻留两份。
 *
 * 保留上限 `RETAIN_BYTES`：超过它的对象只算哈希不留字节，调用方照常走流式读取
 * —— 宁可多读一次盘，也不能为了一份大制品把内存吃掉。
 */
const RETAIN_BYTES = 16 * 1024 * 1024;

async function hashStream(
  source: AsyncIterable<Uint8Array>,
  options: { retain?: boolean } = {},
): Promise<{ sha256: string; byteSize: number; retained: Buffer | null }> {
  const hasher = createHash("sha256");
  const chunks: Buffer[] = [];
  let retainedBytes = 0;
  let byteSize = 0;
  const retain = options.retain === true;
  for await (const chunk of source) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    byteSize += buffer.byteLength;
    hasher.update(buffer);
    if (retain && retainedBytes + buffer.byteLength <= RETAIN_BYTES) {
      chunks.push(Buffer.from(buffer));
      retainedBytes += buffer.byteLength;
    }
  }
  // 超限就把已留的丢掉：一份「前 16MB」比没有更容易被误当成完整内容。
  const retained =
    retain && byteSize <= RETAIN_BYTES && chunks.length > 0 ? Buffer.concat(chunks) : null;
  return { sha256: hasher.digest("hex"), byteSize, retained };
}

/* ================================================================== */
/* 下载                                                                */
/* ================================================================== */

function refuse(verdict: Extract<DownloadVerdict, { kind: "refused" }>, details: unknown): ApiError {
  const shared = { ...(details as Record<string, unknown>), reason: verdict.reason };
  if (verdict.reason === "not-ready") return new ApiError("CONFLICT", verdict.detail, shared);
  if (verdict.reason === "missing-object") {
    // 台账说有、磁盘说没有，是服务端数据不一致。但对客户端仍然是「取不到」，
    // 所以给 404 而不是 500：它不该被重试成一次「服务故障」。
    return new ApiError("NOT_FOUND", verdict.detail, shared);
  }
  return new ApiError("INTERNAL", verdict.detail, shared);
}

/**
 * 拿到一份可下载的制品。
 *
 * 三次读：先读台账（判状态与归属），再问对象在不在，最后按需要重算摘要。
 * 三件事都不在事务里——下载是只读的，一条长事务只会让上传那边排队。
 */
export async function downloadArtifact(
  deps: DownloadDeps,
  principal: Principal,
  projectId: string,
  artifactId: string,
  options: DownloadOptions = {},
): Promise<ArtifactDownload> {
  const id = assertUuid(artifactId, "artifactId");
  const project = assertUuid(projectId, "projectId");
  const inline = options.inline === true;
  const verify = options.verify !== false;

  // 非成员在这里就得到 NOT_FOUND——guard 不泄漏项目是否存在。
  await requireProjectRole(deps, principal, project, ARTIFACT_DOWNLOAD_PERMISSION);

  const row = await readDownloadRow(deps.pool, project, id);
  // 跨项目与不存在同一个答案：不告诉对方「这个 id 是真的」。
  if (row === null) throw apiError.notFound("制品不存在或无权访问");

  const storageKey = assertStorageKey(row.storage_key);
  const declaredSha256 = row.sha256;
  if (!SHA256_PATTERN.test(declaredSha256)) {
    throw new ApiError("INTERNAL", "台账里的摘要形状不对，拒绝发下载", {
      artifactId: id,
      reason: "hash-mismatch",
    });
  }
  const declaredByteSize = Number(row.byte_size);

  // 先看状态，再问磁盘。
  //
  // 顺序不能反：`exists` 会告诉调用方「受控存储里有没有这个键」，而一份
  // `pending` 的制品本来就不该被问这个问题 —— 把两件事放在一起看，就能从
  // 「missing-object 还是 not-ready」反推上传进度。文件头第 2 条写的是
  // 「state 在前、exists 在后」，代码此前是反的。
  if (!(DOWNLOADABLE_STATES as readonly string[]).includes(row.state)) {
    throw refuse(
      {
        kind: "refused",
        reason: "not-ready",
        detail: `制品当前状态为 ${row.state}，只有 ready 的制品可以下载`,
      },
      { artifactId: id, state: row.state },
    );
  }

  const objectExists = await deps.store.exists(storageKey);
  if (!objectExists) {
    throw refuse(
      {
        kind: "refused",
        reason: "missing-object",
        detail: "台账里有这条制品，但受控存储里找不到对应对象",
      },
      { artifactId: id, state: row.state },
    );
  }

  const openBytes = (): AsyncIterable<Uint8Array> => iterateStream(deps.store.open(storageKey));

  let verifiedSha256 = declaredSha256;
  let retained: Buffer | null = null;
  if (verify) {
    // 只有重算才能证明「你拿到的就是当时那份」。这条会读一遍整个对象，
    // 所以调用方可以关掉它（批量导出），但默认开着。
    // 读到的字节顺手留下（上限 16MB），让下面的 `open()` 不必再读一次。
    const measured = await hashStream(openBytes(), { retain: true });
    retained = measured.retained;
    const verdict = judgeDownload({
      state: row.state,
      objectExists: true,
      declaredSha256,
      actualSha256: measured.sha256,
      declaredByteSize,
      actualByteSize: measured.byteSize,
    });
    if (verdict.kind === "refused") {
      throw refuse(verdict, { artifactId: id, state: row.state, sha256: measured.sha256 });
    }
    verifiedSha256 = measured.sha256;
  }

  const descriptor = toDescriptor(row);
  return {
    descriptor,
    headers: downloadHeaders({ descriptor, inline }),
    // 已经读过一遍就别再读第二遍；没留字节（未校验或超过上限）才回落到流式。
    open: retained === null ? openBytes : () => singleChunk(retained),
    verifiedSha256,
  };
}

/** 把一份已经读到的字节当成单块流交出去。 */
async function* singleChunk(bytes: Buffer): AsyncIterable<Uint8Array> {
  yield bytes;
}

/* ================================================================== */
/* 响应头                                                              */
/* ================================================================== */

/**
 * 下载响应的头。
 *
 * 五个头各管一件事：长度让客户端能显示进度，摘要让它能自己验一次，类型决定
 * 浏览器是渲染还是落盘，处置头给出文件名，嗅探开关保证浏览器不拿内容猜类型。
 *
 * 摘要不走 `ETag`：`ETag` 的语义是「这个表示有没有变」，而我们要说的是
 * 「这就是那份字节」。两者的强弱比较规则不一样，混用会让缓存层做出错误决定。
 */
/**
 * Header values must be a single line of printable ASCII. Anything else is
 * replaced rather than thrown, because the response is still a valid download.
 */
function safeHeaderValue(value: string): string {
  // eslint-disable-next-line no-control-regex
  if (!/[\u0000-\u001f\u007f\u2028\u2029]/.test(value)) return value;
  return "application/octet-stream";
}

export function downloadHeaders(input: DownloadHeaderInput): Record<string, string> {
  const { descriptor } = input;
  const shouldInline = input.inline === true && isInlineSafe(descriptor.contentType);
  return {
    // Defence in depth: validation happens on the way in, but a row written before
    // that check existed — or by a future caller that forgets it — must not be able
    // to make the header writer throw. A line break in a header value is a 500 at
    // best and header injection at worst, so anything that is not a printable
    // single-line value falls back to the opaque type.
    "content-type": safeHeaderValue(descriptor.contentType),

    "content-length": String(descriptor.byteSize),
    "content-disposition": contentDisposition(descriptor.filename, shouldInline),
    "x-artifact-sha256": descriptor.sha256,
    // 制品按摘要寻址，同一 id 的字节永不变化；但仍然禁掉缓存——
    // 这条路径带着权限判定，缓存住了就可能绕过它。
    "cache-control": "private, no-store",
    // 不让浏览器猜类型：一份被声明成 image/png 的 HTML，猜出来就会执行。
    "x-content-type-options": "nosniff",
  };
}

/* ================================================================== */
/* 给界面与测试用的小工具                                              */
/* ================================================================== */

/** 计算一段字节的摘要。测试与「重算并比对」共用同一条实现。 */
export function sha256Of(bytes: Uint8Array): string {
  return createHash("sha256").update(Buffer.from(bytes)).digest("hex");
}

/**
 * 只判断「能不能下」，不打开对象。
 *
 * 详情页要显示下载按钮的可用状态，而它不该为每一行读一遍磁盘。所以这里只看
 * 台账：状态是不是 ready。真正的「文件还在不在」留给点击那一刻。
 */
export async function canDownload(
  deps: Pick<DownloadDeps, "pool" | "store"> & ProjectGuardDeps,
  principal: Principal,
  projectId: string,
  artifactId: string,
): Promise<{ readonly downloadable: boolean; readonly reason: DownloadFailure | null }> {
  const id = assertUuid(artifactId, "artifactId");
  const project = assertUuid(projectId, "projectId");
  await requireProjectRole(deps, principal, project, ARTIFACT_DOWNLOAD_PERMISSION);
  const row = await readDownloadRow(deps.pool, project, id);
  if (row === null) return { downloadable: false, reason: null };
  if (!(DOWNLOADABLE_STATES as readonly string[]).includes(row.state)) {
    return { downloadable: false, reason: "not-ready" };
  }
  return { downloadable: true, reason: null };
}
