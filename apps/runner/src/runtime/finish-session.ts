/**
 * 一次运行的收尾：确认静止 → 读结单声明 → 按类型取证据 → 校验上传 → 提交结单。
 *
 * 这一层和 `execute-session` 是同一种东西：**只做编排，不实现任何能力**。
 * 取证是 RP-G08 的，读声明是 RP-R08 的，上传是 RP-G09 的，结单是 RP-R05 的。
 * 这里负责的是让它们在**同一次运行、同一个候选**上成立。
 *
 * 六个决定，每个都对应一次会静默出错的可能：
 *
 *  1. **没有静止就没有候选。**
 *     容器还在跑，或者退出码没在手，`sealCandidate` 提交进去的就是半成品。
 *     所以这里先看宿主侧观察，看不出来就返回 `unverified` —— **不封存、不上传、
 *     不结单**，把「这条运行的结局不知道」这句话留给对账（RP-Q06）去说。
 *     一份看起来完整、其实是猜的结单，比没有结单更难发现。
 *
 *  2. **路径只来自 Git，声明只进对照栏。**
 *     Agent 在 `result.json` 里列的路径是**声明**。它可能漏（改了没写）也可能
 *     多（写了没改）。`observedPaths` 一律取自封存时那次 `diff`，声明进
 *     `claimedPaths`。两者在结单里是同级的两个字段，谁也不会覆盖谁。
 *
 *  3. **测试证据必须绑在同一个候选上。**
 *     一次验证记录说的是「SHA-X 在这个套件下是绿的」。把它挂在 SHA-Y 的结单上，
 *     读的人会以为 Y 过了。所以只要带了验证记录，`candidateSha` 就必须与本次
 *     封存出来的候选一致，否则 `evidence-unbound` 直接拒——不降级、不忽略。
 *
 *  4. **同一份输入只结一次。**
 *     封存的提交身份与时间都来自退出证明，所以重跑得到同一个 SHA；结单侧用
 *     内容哈希做幂等。本层再加一道本地记录：跑完就落 `finish.json`，第二次进来
 *     直接返回它（`replayed: true`），既不再封存也不再上传——重复的上传会在
 *     控制面留下一串内容相同的制品行。
 *
 *  5. **上传完的那一刻要自检。**
 *     制品行里的 `sha256`/`byteSize` 是控制面记的。它和我们手里这份字节对不上，
 *     说明上传链路上有东西改了内容（压缩、截断、中间层）。这种制品一进结单，
 *     审核人就再也无法确认自己重建的就是当初那个候选。
 *
 *  6. **按任务类型取不同的证据。**
 *     设计单没有候选提交，它交付的是文档；测试单交付的是测试制品与验证记录；
 *     开发单交付的是候选与 bundle。用一套证据填四种工单，只能取最松的交集。
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  DEFAULT_SEAL_BUNDLE_NAME,
  SealError,
  sealCandidate,
  type SealedCandidate,
  type SealDeps,
  type SealExitProof,
} from "../git/seal-candidate.ts";
import {
  readResult,
  type ResultFs,
  type ResultReadOutcome,
} from "../reporting/result.ts";

export const FINISH_SESSION_VERSION = 1;

export const FINISH_FAILURES = [
  "invalid-input",
  "job-not-still",
  "workspace-missing",
  "candidate-failed",
  "bundle-failed",
  "result-rejected",
  "evidence-unbound",
  "artifact-failed",
  "finalize-failed",
  "io-failed",
] as const;

export type FinishFailure = (typeof FINISH_FAILURES)[number];

export class FinishSessionError extends Error {
  readonly reason: FinishFailure;
  readonly details: Record<string, unknown>;

  constructor(reason: FinishFailure, message: string, options: { cause?: unknown; details?: Record<string, unknown> } = {}) {
    super(message, options);
    this.name = "FinishSessionError";
    this.reason = reason;
    this.details = options.details ?? {};
  }
}

function fail(reason: FinishFailure, message: string, details: Record<string, unknown> = {}): never {
  throw new FinishSessionError(reason, message, { details });
}

/** 结单文件落在运行目录里，和 `work` / `task` / `out` 平级。 */
export const FINISH_RECORD_NAME = "finish.json";

/** 任务类型只影响取哪几种证据，不影响能不能结单。 */
export const FINISH_ORDER_TYPES = ["design", "development", "test", "acceptance"] as const;
export type FinishOrderType = (typeof FINISH_ORDER_TYPES)[number];

/** 会把「有代码改动」这件事说清楚的类型。设计单不在其中。 */
export const CODE_ORDER_TYPES: readonly FinishOrderType[] = ["development", "test", "acceptance"];

/**
 * 从未静止状态允许走到的唯一结论。
 *
 * 它不是一个失败：容器退没退、退成什么样，这台机器上现在没有人知道。
 * 把这句话原样交给对账，比在这里猜一个 `failed` 有用得多。
 */
export const UNVERIFIED_REASONS = [
  "exit-unknown",
  "exit-running",
  "exit-missing-code",
  "never-started",
] as const;
export type UnverifiedReason = (typeof UNVERIFIED_REASONS)[number];

export const DEFAULT_FINISH_SUMMARY = "这次运行结束了，但没有留下结单摘要";
export const MAX_SUMMARY_LENGTH = 2000;
export const MAX_OPEN_ISSUES = 20;
export const MAX_PATH_LIST = 500;

/* ------------------------------------------------------------------ */
/* 输入                                                                */
/* ------------------------------------------------------------------ */

/** 结单要用的那部分运行身份。与 `SessionClaim` 兼容但更窄。 */
export interface FinishClaim {
  runId: string;
  projectId: string;
  workOrderId: string;
  attempt: number;
  fence: string | number;
  workerId: string;
  instanceId: string;
  harnessKind: string;
  /** 这次运行切出来的基线。封存以它为前提。 */
  baseSha: string;
  /** 任务类型。决定取哪几种证据。 */
  orderType: FinishOrderType;
  /** 工作树根目录（`<root>/<runId>/work`）。 */
  workingDirectory: string;
  /**
   * 运行目录（`<root>/<runId>`），`work` / `task` / `out` 的父目录。
   *
   * 结单声明按 `out/result.json` 相对它解析，结单记录也落在这里。
   * 不另外收一个 `outputDirectory`：让调用方有机会把两者指到不同地方，
   * 就是让「报告读的是 A、记录写的是 B」这种错有机会发生。
   */
  runDirectory: string;
  /** 容器 id，写进退出证明的对照栏。 */
  jobId: string;
  containerId?: string | null;
}

/** 原生这次给出的终局说法，取 `ObservedNativeResult` 里用得上的部分。 */
export interface FinishNativeOutcome {
  /** `ended`：原生说了结束；`timed-out` / `failed`：没等到或没跑起来。 */
  outcome: "ended" | "timed-out" | "failed";
  stopReason: string | null;
  error: string | null;
  /** 容器退出码。没观察到就是 null —— 这时不能封存。 */
  exitCode: number | null;
  sessionId: string | null;
  turnId: string | null;
  startedAt: string;
  endedAt: string;
}

/** 宿主侧看到的作业状态。与 RP-G05/G08 的退出证明同一种来源。 */
export interface FinishJobState {
  status: "running" | "exited" | "created" | "unknown";
  exitCode: number | null;
  /** 观察来源，必须是宿主侧的两种之一。 */
  source: string;
  containerId?: string | null;
}

/** 一份要交给控制面的验证记录。形状与 RP-V04 的登记接口一致。 */
export interface FinishValidation {
  testRunId: string;
  candidateSha: string;
  baseSha: string;
  profileRev: number;
  status: string;
  exitCode: number | null;
  timedOut: boolean;
  assertionCount: number;
}

export interface FinishInput {
  claim: FinishClaim;
  native: FinishNativeOutcome;
  /** 容器现在静止了吗。由调用方从监督器取，不在本模块里猜。 */
  job: FinishJobState;
  /** 可选：这次运行产出的独立验证记录，带上就必须绑在同一个候选上。 */
  validation?: FinishValidation | null;
  /** 可选：覆盖结单摘要；缺省用声明里的 summary。 */
  summary?: string | null;
}

/* ------------------------------------------------------------------ */
/* 出口                                                                */
/* ------------------------------------------------------------------ */

export const FINISH_ARTIFACT_KINDS = ["bundle", "report", "test-output"] as const;
export type FinishArtifactKind = (typeof FINISH_ARTIFACT_KINDS)[number];

export interface FinishArtifactRequest {
  kind: FinishArtifactKind;
  /** 本地路径。端口自己负责读字节——本层不搬文件。 */
  path: string;
  filename: string;
  sha256: string;
  byteSize: number;
}

export interface FinishArtifact {
  artifactId: string;
  kind: string;
  sha256: string;
  byteSize: number;
}

export interface FinishEvidenceItem {
  artifactId: string;
  kind: string;
  sha256: string;
  byteSize: number;
}

/** 结单请求。字段与 RP-R05 的 `FinalizeInput` 一一对应。 */
export interface FinishFinalizeRequest {
  workerId: string;
  fence: string;
  exitProof: { jobId: string; status: string; exitCode: number; source: string };
  outcome: "completed" | "failed" | "blocked";
  summary: string;
  baseSha: string;
  candidateSha: string | null;
  noCodeReason: string | null;
  evidence: FinishEvidenceItem[];
  verification: FinishValidation | null;
  implementationSummary: Record<string, unknown> | null;
  claimedPaths: string[];
  observedPaths: string[];
  openIssues: string[];
  missing: string[];
  /** 请求内容摘要：同一次运行两次提交应当算出同一个值。 */
  requestHash: string;
}

export interface FinishFinalizeReply {
  closureId: string;
  state: string;
  replayed: boolean;
  workOrderState?: string;
}

/** 上传端口（RP-G09）。 */
export interface FinishArtifactPort {
  put(input: FinishArtifactRequest): Promise<FinishArtifact>;
}

/** 结单端口（RP-R05）。 */
export interface FinishFinalizePort {
  submit(input: FinishFinalizeRequest): Promise<FinishFinalizeReply>;
}

/** 结单记录用的文件系统面。注入是为了能测「写完再读」与半截文件。 */
export interface FinishRecordFs {
  readFile(path: string): Promise<string>;
  writeFile(path: string, data: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  mkdir(path: string): Promise<void>;
  unlink(path: string): Promise<void>;
}

export interface FinishSessionPorts {
  artifacts: FinishArtifactPort;
  finalize: FinishFinalizePort;
  /** 封存用的 Git 依赖（runner、时钟、超时）。 */
  seal?: SealDeps;
  /** 读结果声明用的文件系统面。 */
  resultFs?: ResultFs;
  recordFs?: FinishRecordFs;
  now?: () => Date;
  maxResultBytes?: number;
}

/** 落盘的那份结单记录。下一次进来先读它。 */
export interface FinishRecord {
  version: number;
  runId: string;
  attempt: number;
  workerId: string;
  fence: string;
  /** 这次收尾对应的身份摘要：同一次尝试的重放才回放。 */
  recordKey: string;
  status: FinishStatus;
  candidateSha: string | null;
  baseSha: string;
  bundleArtifactId: string | null;
  reportArtifactId: string | null;
  closureId: string | null;
  requestHash: string | null;
  finishedAt: string;
}

/**
 * 收尾的三种落点。
 *
 * - `finished`：结单提交成功，控制面新建了一份（或确认之前那一份就是它）。
 * - `replayed`：这一次尝试已经有结单记录，本地直接回放，没有再封存、没有再上传。
 * - `unverified`：容器状态看不出来。没有候选、没有结单——交给对账。
 */
export type FinishStatus = "finished" | "replayed" | "unverified";

export interface FinishOutcome {
  version: number;
  status: FinishStatus;
  runId: string;
  attempt: number;
  workerId: string;
  /** 只有在真正封存过才有值。`unverified` 一定是 null。 */
  candidateSha: string | null;
  baseSha: string;
  bundle: { path: string; sha256: string; byteSize: number; artifactId: string | null } | null;
  report: { artifactId: string; sha256: string; byteSize: number } | null;
  /** 结单声明。`unverified` 时也照读——它仍然是这次运行留下的东西。 */
  declaration: ResultReadOutcome | null;
  /** 送出去的结单请求，回放时也带上（便于核对两次是不是同一份）。 */
  request: FinishFinalizeRequest | null;
  finalize: FinishFinalizeReply | null;
  /** `unverified` 的原因码。 */
  unverified: UnverifiedReason | null;
  /** 需要人看一眼的东西，按出现顺序。 */
  notes: string[];
  finishedAt: string;
}

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const TRUSTED_SOURCES: readonly string[] = ["native-oci-exit", "supervisor-observed"];

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** 键排序后的 JSON：同一份内容的两种写法要算出同一个摘要。 */
export function canonicalJson(value: unknown): string {
  const walk = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(walk);
    if (input !== null && typeof input === "object") {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(input as Record<string, unknown>).sort()) {
        const item = (input as Record<string, unknown>)[key];
        if (item !== undefined) out[key] = walk(item);
      }
      return out;
    }
    return input;
  };
  return JSON.stringify(walk(value));
}

const defaultRecordFs: FinishRecordFs = {
  readFile: (path) => readFile(path, "utf8"),
  writeFile: (path, data) => writeFile(path, data, "utf8"),
  rename: (from, to) => rename(from, to),
  mkdir: async (path) => {
    await mkdir(path, { recursive: true });
  },
  unlink: (path) => rm(path, { force: true }),
};

/** 校验后的 claim：`fence` 已经归一成字符串，和结单请求里的形状一致。 */
type NormalisedClaim = Omit<FinishClaim, "fence"> & { readonly fence: string };

/**
 * 结单记录只认运行目录。
 *
 * 记录文件的路径是 `<runDirectory>/finish.json`，别的什么都不用知道——
 * 把这些辅助函数的入参收窄，测试与调用方就不必先伪造一个完整 claim。
 */
export interface RecordLocation {
  readonly runDirectory: string;
}

function assertClaim(raw: FinishClaim): NormalisedClaim {
  if (typeof raw !== "object" || raw === null) fail("invalid-input", "claim 必须是对象");
  if (typeof raw.runId !== "string" || !RUN_ID_PATTERN.test(raw.runId) || raw.runId === "." || raw.runId === "..") {
    fail("invalid-input", `runId 不合法：${String(raw.runId).slice(0, 80)}`, { field: "runId" });
  }
  if (!Number.isSafeInteger(raw.attempt) || raw.attempt < 1) {
    fail("invalid-input", "attempt 必须是正整数", { field: "attempt" });
  }
  const fence = typeof raw.fence === "number" ? raw.fence : Number(raw.fence);
  if (!Number.isSafeInteger(fence) || fence < 1) {
    fail("invalid-input", `fence 必须是正整数：${String(raw.fence)}`, { field: "fence" });
  }
  if (typeof raw.workerId !== "string" || raw.workerId.trim() === "") {
    fail("invalid-input", "workerId 不能为空", { field: "workerId" });
  }
  if (typeof raw.baseSha !== "string" || !SHA_PATTERN.test(raw.baseSha)) {
    fail("invalid-input", "baseSha 必须是 40 或 64 位十六进制提交号", { field: "baseSha" });
  }
  if (!(FINISH_ORDER_TYPES as readonly string[]).includes(raw.orderType)) {
    fail("invalid-input", `orderType 必须是 ${FINISH_ORDER_TYPES.join(" / ")} 之一`, { field: "orderType" });
  }
  for (const field of ["workingDirectory", "runDirectory"] as const) {
    const value = raw[field];
    if (typeof value !== "string" || value.trim() === "") {
      fail("invalid-input", `${field} 必须是非空路径`, { field });
    }
    if (!value.startsWith("/")) {
      // 相对路径会随 cwd 飘，封存与上传的结果就不可重建了。
      fail("invalid-input", `${field} 必须是绝对路径`, { field, value });
    }
  }
  if (typeof raw.jobId !== "string" || raw.jobId.trim() === "") {
    fail("invalid-input", "jobId 不能为空", { field: "jobId" });
  }
  return { ...raw, fence: String(fence) };
}

/** 这次收尾对应的是哪一次尝试。重放判定用它，不用时间。 */
export function recordKeyFor(claim: FinishClaim, native: FinishNativeOutcome): string {
  return sha256Hex(
    canonicalJson({
      runId: claim.runId,
      attempt: claim.attempt,
      // 归一成字符串：`7` 与 `"7"` 说的是同一个 fence，不该算出两个键。
      fence: String(claim.fence),
      workerId: claim.workerId,
      stopReason: native.stopReason,
      exitCode: native.exitCode,
    }),
  );
}

/**
 * 容器静止了吗。
 *
 * 三道都要过：状态是 `exited`、退出码在手、来源是宿主侧。少一道都只能算
 * 「不知道」——`runner-reported` 是那个可能已经死掉的 worker 最后说的话，
 * 恰恰最不该拿来给它的产物背书。
 */
export function stillness(job: FinishJobState, native: FinishNativeOutcome): UnverifiedReason | null {
  if (job.status === "created") return "never-started";
  if (job.status === "running") return "exit-running";
  if (job.status !== "exited") return "exit-unknown";
  if (!TRUSTED_SOURCES.includes(job.source)) return "exit-unknown";
  if (job.exitCode === null) return "exit-missing-code";
  if (native.exitCode === null) return "exit-missing-code";
  if (job.exitCode !== native.exitCode) {
    // 宿主说 3、原生说 0：两者至少有一个在说别的容器。这种不一致不能挑一个信。
    return "exit-unknown";
  }
  return null;
}

/** 结单的结论：原生说完成才算完成。 */
export function finishVerdict(native: FinishNativeOutcome): "completed" | "failed" | "blocked" {
  if (native.outcome !== "ended") return "failed";
  if (native.stopReason === "completed") return "completed";
  // 取消与打断是「有人让它停」，不是「它干坏了」。结单记 blocked，
  // 工单停在 blocked 等人决定，比记成 failed 再自动重排要诚实。
  if (native.stopReason === "canceled" || native.stopReason === "interrupted") return "blocked";
  return "failed";
}

function summarise(chunks: readonly string[]): string {
  const text = chunks.join("；").trim();
  if (text === "") return DEFAULT_FINISH_SUMMARY;
  return text.length > MAX_SUMMARY_LENGTH ? `${text.slice(0, MAX_SUMMARY_LENGTH - 1)}…` : text;
}

/* ------------------------------------------------------------------ */
/* 记录                                                                */
/* ------------------------------------------------------------------ */

export function finishRecordPath(claim: RecordLocation): string {
  return join(claim.runDirectory, FINISH_RECORD_NAME);
}

export function parseFinishRecord(raw: string): FinishRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record["version"] !== FINISH_SESSION_VERSION) return null;
  if (typeof record["runId"] !== "string" || typeof record["recordKey"] !== "string") return null;
  const status = record["status"];
  if (status !== "finished" && status !== "replayed" && status !== "unverified") return null;
  return {
    version: FINISH_SESSION_VERSION,
    runId: record["runId"],
    attempt: Number(record["attempt"] ?? 0),
    workerId: String(record["workerId"] ?? ""),
    fence: String(record["fence"] ?? ""),
    recordKey: record["recordKey"],
    status,
    candidateSha: typeof record["candidateSha"] === "string" ? record["candidateSha"] : null,
    baseSha: String(record["baseSha"] ?? ""),
    bundleArtifactId: typeof record["bundleArtifactId"] === "string" ? record["bundleArtifactId"] : null,
    reportArtifactId: typeof record["reportArtifactId"] === "string" ? record["reportArtifactId"] : null,
    closureId: typeof record["closureId"] === "string" ? record["closureId"] : null,
    requestHash: typeof record["requestHash"] === "string" ? record["requestHash"] : null,
    finishedAt: String(record["finishedAt"] ?? ""),
  };
}

export async function readFinishRecord(
  deps: { recordFs?: FinishRecordFs },
  claim: RecordLocation,
): Promise<FinishRecord | null> {
  const fs = deps.recordFs ?? defaultRecordFs;
  try {
    return parseFinishRecord(await fs.readFile(finishRecordPath(claim)));
  } catch {
    return null;
  }
}

async function writeFinishRecord(
  deps: { recordFs?: FinishRecordFs },
  claim: RecordLocation,
  record: FinishRecord,
): Promise<void> {
  const fs = deps.recordFs ?? defaultRecordFs;
  const path = finishRecordPath(claim);
  const partial = `${path}.partial`;
  try {
    await fs.mkdir(dirname(path));
    // 先写 .partial 再改名：半截的记录一旦被下一次读进来，就会被当成「已经结过了」。
    await fs.writeFile(partial, `${JSON.stringify(record, null, 2)}\n`);
    await fs.rename(partial, path);
  } catch (error) {
    await fs.unlink(partial).catch(() => undefined);
    fail("io-failed", `无法写下结单记录 ${path}：${(error as Error).message}`, { path });
  }
}

/* ------------------------------------------------------------------ */
/* 报告制品                                                            */
/* ------------------------------------------------------------------ */

/**
 * 一次运行的结单报告。
 *
 * 它不是给机器读的（机器读 `result.json`），是给**审核人**读的：把声明、
 * 观测、候选和退出证明摆在一页里，省得他再开四个窗口对时间戳。
 */
export function renderReport(input: {
  claim: RecordLocation &
    Pick<FinishClaim, "runId" | "attempt" | "orderType" | "baseSha">;
  native: FinishNativeOutcome;
  job: FinishJobState;
  declaration: ResultReadOutcome;
  sealed: SealedCandidate | null;
  verdict: "completed" | "failed" | "blocked";
  /** 没有产生提交时的理由。报告里要写出来，否则读者只看到「没有提交」。 */
  noCodeReason: string | null;
}): string {
  const { claim, native, declaration, sealed, verdict } = input;
  const lines: string[] = [];
  lines.push(`# 运行 ${claim.runId} 第 ${claim.attempt} 次尝试的结单报告`);
  lines.push("");
  lines.push(`- 结论：${verdict}`);
  lines.push(`- 任务类型：${claim.orderType}`);
  lines.push(`- 原生终局：${native.outcome} / ${native.stopReason ?? "(没说)"}`);
  lines.push(`- 容器退出码：${native.exitCode === null ? "(未观察到)" : String(native.exitCode)}`);
  lines.push(`- 退出观察来源：${input.job.source}`);
  lines.push(`- 基线：${claim.baseSha}`);
  lines.push(`- 候选：${sealed === null ? "(这次没有产生提交)" : sealed.candidateSha}`);
  lines.push("");
  lines.push("## 结单声明");
  if (declaration.declaration === null) {
    lines.push(declaration.refusal === null ? "(声明还没写完)" : `(声明读不出来：${declaration.refusal.detail})`);
  } else {
    lines.push(`- 自述完成：${declaration.declaration.completed ? "是" : "否"}`);
    lines.push(`- 摘要：${declaration.declaration.summary}`);
    lines.push(`- 验证自述：${declaration.declaration.verificationClaim.outcome}`);
    const commands = declaration.declaration.verificationClaim.commands;
    if (commands.length > 0) {
      lines.push(`- 运行过的命令：${commands.length} 条`);
      for (const command of commands.slice(0, 20)) {
        lines.push(`  - \`${command}\``);
      }
    }
  }
  if (declaration.awaiting.length > 0) {
    lines.push("", "### 待补", "");
    for (const item of declaration.awaiting) lines.push(`- ${item}`);
  }
  lines.push("", "## 改动（来自受信 Git）");
  if (sealed === null) {
    lines.push("这次运行没有产生提交。");
    if (input.noCodeReason !== null) lines.push("", `理由：${input.noCodeReason}`);
  } else {
    lines.push(`${sealed.changeCount} 个路径，${sealed.commitCount} 条提交：`);
    lines.push("");
    for (const change of sealed.changes.slice(0, 200)) {
      lines.push(`- ${change.status} ${change.path}${change.from === undefined ? "" : `（来自 ${change.from}）`}`);
    }
  }
  const claimed = declaration.declaration?.changedPathsClaim ?? [];
  if (claimed.length > 0) {
    lines.push("", "## 自述改动（声明，未与观测合并）", "");
    for (const path of claimed.slice(0, 200)) lines.push(`- ${path}`);
  }
  lines.push("");
  return lines.join("\n");
}

/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */

/**
 * 收尾一次运行。
 *
 * 五步，顺序即语义：静止 → 声明 → 取证 → 上传 → 结单。
 * 前两步都可能给出「这条运行的结局不知道」，那时**什么都不提交**。
 */
export async function finishSession(
  input: FinishInput,
  ports: FinishSessionPorts,
): Promise<FinishOutcome> {
  const claim = assertClaim(input.claim);
  const native = input.native;
  if (typeof native !== "object" || native === null) fail("invalid-input", "native 必须是对象");
  const now = (ports.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) fail("invalid-input", "now 不是有效的时间点");
  const recordKey = recordKeyFor(claim, native);

  /* --- 0. 这一次是不是已经收过尾了 -------------------------------- */

  const existing = await readFinishRecord(ports, claim);
  if (existing !== null && existing.recordKey === recordKey) {
    return {
      version: FINISH_SESSION_VERSION,
      status: "replayed",
      runId: claim.runId,
      attempt: claim.attempt,
      workerId: claim.workerId,
      candidateSha: existing.candidateSha,
      baseSha: existing.baseSha,
      bundle: null,
      report: null,
      declaration: null,
      request: null,
      finalize:
        existing.closureId === null
          ? null
          : {
              closureId: existing.closureId,
              state: existing.status === "unverified" ? "unknown" : "review",
              replayed: true,
            },
      unverified: existing.status === "unverified" ? "exit-unknown" : null,
      notes: [`这一次尝试在 ${existing.finishedAt} 已经收过尾，本地记录直接回放，没有再次封存或上传`],
      finishedAt: now.toISOString(),
    };
  }

  /* --- 1. 静止 --------------------------------------------------- */

  const unverified = stillness(input.job, native);
  const notes: string[] = [];

  // 声明先读：即使结局未知，它也是这次运行留下的东西，报告里要写清楚。
  const declaration = await readResult(
    { fs: ports.resultFs, maxBytes: ports.maxResultBytes },
    { outputRoot: claim.runDirectory },
  ).catch(
    (error: unknown): ResultReadOutcome => {
      // readResult 自己不该抛；真抛了说明文件系统面坏了，这不是「声明读不出来」。
      throw new FinishSessionError("io-failed", `读取结单声明时失败：${(error as Error).message}`, {
        cause: error,
        details: { runDirectory: claim.runDirectory },
      });
    },
  );
  if (declaration.status === "rejected") {
    notes.push(`结单声明读不出来：${declaration.refusal?.detail ?? "原因未知"}`);
  } else if (declaration.status === "awaiting") {
    notes.push(`结单声明还没写完：${declaration.awaiting[0] ?? "有字段缺失"}`);
  }

  if (unverified !== null) {
    // 没有静止就没有候选：这一步之后一条提交、一份上传都不该发生。
    const outcome: FinishOutcome = {
      version: FINISH_SESSION_VERSION,
      status: "unverified",
      runId: claim.runId,
      attempt: claim.attempt,
      workerId: claim.workerId,
      candidateSha: null,
      baseSha: claim.baseSha,
      bundle: null,
      report: null,
      declaration,
      request: null,
      finalize: null,
      unverified,
      notes: [
        ...notes,
        `容器状态看不出来（${unverified}）：没有封存候选，也没有提交结单；这条运行的结局交给对账`,
      ],
      finishedAt: now.toISOString(),
    };
    await writeFinishRecord(ports, claim, {
      version: FINISH_SESSION_VERSION,
      runId: claim.runId,
      attempt: claim.attempt,
      workerId: claim.workerId,
      fence: claim.fence,
      recordKey,
      status: "unverified",
      candidateSha: null,
      baseSha: claim.baseSha,
      bundleArtifactId: null,
      reportArtifactId: null,
      closureId: null,
      requestHash: null,
      finishedAt: outcome.finishedAt,
    });
    return outcome;
  }

  /* --- 2. 取证：在静止的工作树上封一个候选 ------------------------ */

  const verdict = finishVerdict(native);
  const exitProof: SealExitProof = {
    status: "exited",
    exitCode: input.job.exitCode,
    source: input.job.source,
    observedAt: native.endedAt,
    jobId: claim.jobId,
    containerId: input.job.containerId ?? claim.containerId ?? undefined,
    fence: claim.fence,
  };

  let sealed: SealedCandidate | null = null;
  let noCodeReason: string | null = null;
  try {
    sealed = await sealCandidate(
      ports.seal ?? {},
      {
        workingDirectory: claim.workingDirectory,
        bundleDirectory: join(claim.runDirectory, "bundles"),
        bundleName: DEFAULT_SEAL_BUNDLE_NAME,
        runId: claim.runId,
        jobStillRunning: false,
      },
      claim.baseSha,
      exitProof,
    );
  } catch (error) {
    if (error instanceof SealError && error.reason === "nothing-to-seal") {
      // 没有改动不是失败：它是这次运行的事实，只是需要一句理由。
      noCodeReason =
        claim.orderType === "design"
          ? "设计单不产生代码提交；本次交付是需求与方案文档"
          : "这次运行没有产生任何改动：工作树与基线完全一致";
      notes.push("这次运行没有产生提交：结单按「无代码改动」提交，并附上理由");
    } else if (error instanceof SealError) {
        const reason: FinishFailure =
        error.reason === "not-a-repository"
          ? "workspace-missing"
          : error.reason === "bundle-failed"
            ? "bundle-failed"
            : "candidate-failed";
      throw new FinishSessionError(reason, error.message, {
        cause: error,
        details: { sealReason: error.reason, ...error.details },
      });
    } else {
      throw error;
    }
  }

  const candidateSha = sealed === null ? null : sealed.candidateSha;
  // 只取 `origin === "commit"` 的那些：`index` / `worktree` 是提交之后又被改的，
  // 封存已经把它们判成 `dirty-after-seal`，走不到这里；真走到了也不能算改动。
  const observedPaths =
    sealed === null
      ? []
      : sealed.changes
          .filter((change) => change.origin === undefined || change.origin === "commit")
          .map((change) => change.path)
          .sort();
  const claimedPaths = (declaration.declaration?.changedPathsClaim ?? []).slice(0, MAX_PATH_LIST);

  /* --- 3. 测试证据必须绑在同一个候选上 ---------------------------- */

  const validation = input.validation ?? null;
  if (validation !== null) {
    const bound = candidateSha ?? claim.baseSha;
    if (validation.candidateSha !== bound) {
      throw new FinishSessionError(
        "evidence-unbound",
        `验证记录针对的是 ${validation.candidateSha.slice(0, 12)}，而这次运行的候选是 ${bound.slice(0, 12)}；两者不是同一个提交，不能挂在这份结单上`,
        {
          details: {
            reason: "validation-candidate-mismatch",
            validationCandidate: validation.candidateSha,
            runCandidate: bound,
          },
        },
      );
    }
  }
  if (claim.orderType === "test" && validation === null) {
    // 不是拒绝：测试单也可能什么都没跑。但审核人得知道「这次没有验证记录」。
    notes.push("这是一张测试单，但这次运行没有带独立验证记录；审核门会因此拒绝通过");
  }

  /* --- 4. 上传：bundle（有提交时）+ 报告 -------------------------- */

  let bundle: FinishOutcome["bundle"] = null;
  if (sealed !== null) {
    const uploaded = await putArtifact(ports, {
      kind: "bundle",
      path: sealed.bundlePath,
      filename: DEFAULT_SEAL_BUNDLE_NAME,
      sha256: sealed.bundleSha256,
      byteSize: sealed.bundleBytes,
    });
    bundle = {
      path: sealed.bundlePath,
      sha256: sealed.bundleSha256,
      byteSize: sealed.bundleBytes,
      artifactId: uploaded.artifactId,
    };
    notes.push(`候选 ${sealed.candidateSha.slice(0, 12)} 已封存并上传（${sealed.changeCount} 个路径）`);
  }

  const reportBody = renderReport({
    claim,
    native,
    job: input.job,
    declaration,
    sealed,
    verdict,
    noCodeReason,
  });
  const reportBytes = new TextEncoder().encode(reportBody);
  const reportPath = join(claim.runDirectory, "report.md");
  try {
    await (ports.recordFs ?? defaultRecordFs).mkdir(claim.runDirectory);
    await (ports.recordFs ?? defaultRecordFs).writeFile(reportPath, reportBody);
  } catch (error) {
    throw new FinishSessionError("io-failed", `无法写下结单报告 ${reportPath}：${(error as Error).message}`, {
      cause: error,
      details: { path: reportPath },
    });
  }
  const reportArtifact = await putArtifact(ports, {
    // 测试单交的是测试产物，别的单交的是说明报告——同一种文件，两种用途。
    kind: claim.orderType === "test" ? "test-output" : "report",
    path: reportPath,
    filename: "report.md",
    sha256: createHash("sha256").update(reportBytes).digest("hex"),
    byteSize: reportBytes.byteLength,
  });

  /* --- 5. 结单 --------------------------------------------------- */

  const evidence: FinishEvidenceItem[] = [];
  if (bundle !== null && bundle.artifactId !== null) {
    evidence.push({ artifactId: bundle.artifactId, kind: "bundle", sha256: bundle.sha256, byteSize: bundle.byteSize });
  }
  evidence.push({
    artifactId: reportArtifact.artifactId,
    kind: reportArtifact.kind,
    sha256: reportArtifact.sha256,
    byteSize: reportArtifact.byteSize,
  });

  const openIssues = [...(declaration.declaration?.openIssues ?? [])];
  if (declaration.status === "rejected" && declaration.refusal !== null) {
    openIssues.push(`结单声明读不出来：${declaration.refusal.detail}`);
  }
  if (candidateSha === null && claim.orderType !== "design") {
    openIssues.push("这次运行没有产生候选提交");
  }

  const request: FinishFinalizeRequest = {
    workerId: claim.workerId,
    fence: claim.fence,
    exitProof: {
      jobId: claim.jobId,
      status: "exited",
      exitCode: input.job.exitCode as number,
      source: input.job.source,
    },
    outcome: verdict,
    summary: summarise([
      input.summary ?? declaration.declaration?.summary ?? DEFAULT_FINISH_SUMMARY,
      sealed === null ? "" : `${sealed.changeCount} 个路径`,
    ]),
    baseSha: claim.baseSha,
    candidateSha,
    noCodeReason,
    evidence,
    verification: validation,
    implementationSummary:
      (declaration.declaration?.implementationSummary as unknown as Record<string, unknown> | undefined) ?? null,
    claimedPaths,
    observedPaths,
    openIssues: openIssues.slice(0, MAX_OPEN_ISSUES),
    missing: [...declaration.awaiting],
    requestHash: "",
  };
  request.requestHash = sha256Hex(
    canonicalJson({
      runId: claim.runId,
      attempt: claim.attempt,
      workerId: claim.workerId,
      fence: claim.fence,
      outcome: request.outcome,
      summary: request.summary,
      baseSha: request.baseSha,
      candidateSha: request.candidateSha,
      noCodeReason: request.noCodeReason,
      evidence: request.evidence.map((item) => `${item.kind}:${item.sha256}`).sort(),
      claimedPaths: [...request.claimedPaths].sort(),
      observedPaths: [...request.observedPaths].sort(),
      openIssues: [...request.openIssues].sort(),
    }),
  );

  let reply: FinishFinalizeReply;
  try {
    reply = await ports.finalize.submit(request);
  } catch (error) {
    if (error instanceof FinishSessionError) throw error;
    throw new FinishSessionError("finalize-failed", `结单提交失败：${(error as Error).message}`, {
      cause: error,
      details: { runId: claim.runId, attempt: claim.attempt, requestHash: request.requestHash },
    });
  }

  const finishedAt = now.toISOString();
  await writeFinishRecord(ports, claim, {
    version: FINISH_SESSION_VERSION,
    runId: claim.runId,
    attempt: claim.attempt,
    workerId: claim.workerId,
    fence: claim.fence,
    recordKey,
    status: "finished",
    candidateSha,
    baseSha: claim.baseSha,
    bundleArtifactId: bundle?.artifactId ?? null,
    reportArtifactId: reportArtifact.artifactId,
    closureId: reply.closureId,
    requestHash: request.requestHash,
    finishedAt,
  });

  return {
    version: FINISH_SESSION_VERSION,
    status: "finished",
    runId: claim.runId,
    attempt: claim.attempt,
    workerId: claim.workerId,
    candidateSha,
    baseSha: claim.baseSha,
    bundle,
    report: { artifactId: reportArtifact.artifactId, sha256: reportArtifact.sha256, byteSize: reportArtifact.byteSize },
    declaration,
    request,
    finalize: reply,
    unverified: null,
    notes,
    finishedAt,
  };
}

/**
 * 上传一份制品并自检。
 *
 * 自检的理由只有一句：控制面记下的哈希与长度，是审核人日后重建候选的唯一
 * 依据。它们和我们手里的字节对不上，说明上传链路上有东西改了内容。
 */
async function putArtifact(ports: FinishSessionPorts, input: FinishArtifactRequest): Promise<FinishArtifact> {
  let uploaded: FinishArtifact;
  try {
    uploaded = await ports.artifacts.put(input);
  } catch (error) {
    throw new FinishSessionError("artifact-failed", `上传 ${input.kind} 制品失败：${(error as Error).message}`, {
      cause: error,
      details: { kind: input.kind, sha256: input.sha256 },
    });
  }
  if (uploaded === null || typeof uploaded !== "object" || typeof uploaded.artifactId !== "string") {
    throw new FinishSessionError("artifact-failed", `上传 ${input.kind} 制品后没有拿到制品 id`, {
      details: { kind: input.kind },
    });
  }
  if (uploaded.sha256 !== input.sha256) {
    throw new FinishSessionError(
      "artifact-failed",
      `上传后的 ${input.kind} 制品摘要变了（本地 ${input.sha256.slice(0, 12)}，控制面 ${String(uploaded.sha256).slice(0, 12)}）：这份字节在链路上被改过`,
      { details: { kind: input.kind, localSha256: input.sha256, remoteSha256: uploaded.sha256 } },
    );
  }
  if (uploaded.byteSize !== input.byteSize) {
    throw new FinishSessionError(
      "artifact-failed",
      `上传后的 ${input.kind} 制品长度变了（本地 ${input.byteSize}，控制面 ${uploaded.byteSize}）`,
      { details: { kind: input.kind, localBytes: input.byteSize, remoteBytes: uploaded.byteSize } },
    );
  }
  return uploaded;
}
