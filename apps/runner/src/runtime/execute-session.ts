/**
 * 一次运行的执行编排：工作区 → 受控作业 → 会话 → 投递 → 原生终态。
 *
 * 这一层只做编排，不实现任何一项能力。工作区是 RP-G02/G03 的，作业是
 * RP-G03 的 OCI 监督器，会话是 RP-H10 的适配器，意图与事件是 RP-G04 的日志，
 * 答复是 RP-Q10/Q11 的收件箱。这里负责的是**把它们接到同一个 run 上**，
 * 而「接对」的判据只有一条：工作区、fence、job 标签、session id 必须指向
 * 同一次尝试，任何一处串到别的尝试上都会在事后变成一笔查不回来的账。
 *
 * 五个决定，每个都决定了下面的一段代码：
 *
 *  1. **先落盘意图，再动手。**
 *     `dispatch` 意图在容器创建之前写下，`session` 意图在会话启动之前写下。
 *     宿主在两行之间死掉时，日志是唯一能说明「它当时正要做什么」的东西。
 *     反过来先动手再记录，崩溃现场就只剩一个没人认领的容器。
 *
 *  2. **jobId 是身份的派生值，不是计数器。**
 *     `jobId = job-<runId 摘要>-<attempt>-<fence>`。同一份 claim 执行两次得到
 *     同一个 jobId，OCI 监督器按 `(run, fence)` 标签认出它并**沿用**——所以
 *     「启动两次只有一个 job」不是靠调用方小心，而是靠名字本身。
 *
 *  3. **答复只投递一次，送没送到分得清。**
 *     同一份答复可能被控制面交出来第二次（runner 崩在投递中途），那是同一条
 *     指令，不是两条。本进程按 `messageId` 去重，`decide` 成功才回 `delivered`，
 *     `decide` 抛错回 `unknown`。`unknown` 不重试：再送一次原生可能把同一条
 *     命令执行两遍，那要人先对账。所以结果里带 `reconcileRequired`。
 *
 *  4. **终态以原生说法为准，退出码只是补充。**
 *     `ended` 事件里的 `stopReason` 是原生自己说的「为什么结束」；容器退出码
 *     是宿主说的「进程怎么没的」。两者都要，但结论只写一处：`outcome` 由
 *     `stopReason` 决定，退出码放在旁边供核对。进程被杀时常给 137，把 137
 *     当结论会把一次计划内取消写成失败。
 *
 *  5. **清理顺序固定：cancel → stop → close。**
 *     cancel 让原生把当前回合收尾（它可能还要写结果文件），stop 才是杀掉容器。
 *     反过来先杀容器，原生来不及写的东西就永远丢了。close 最后，因为它释放
 *     的是流和进程句柄。
 */

import type {
  CapabilitySet,
  HarnessAdapter,
  HarnessApprovalDecision,
  HarnessStartRequest,
  HarnessStartResult,
  NormalizedEvent,
  StopReason,
} from "@rotaryphone/contracts";

import { Journal, type JournalOptions, type JournalRecord } from "./journal.ts";
import type {
  JobContainer,
  JobInspector,
  JobSpec,
  MountRequest,
} from "../supervisor/oci.ts";
import type { PreparedWorkspace } from "../git/workspace.ts";

export const EXECUTE_SESSION_VERSION = 1;

export const EXECUTE_SESSION_FAILURES = [
  "invalid-input",
  "workspace-failed",
  "job-failed",
  "adapter-failed",
  "start-failed",
  "delivery-failed",
  "stop-failed",
  "journal-failed",
] as const;
export type ExecuteSessionFailure = (typeof EXECUTE_SESSION_FAILURES)[number];

export class ExecuteSessionError extends Error {
  readonly reason: ExecuteSessionFailure;
  readonly details: Record<string, unknown>;

  constructor(reason: ExecuteSessionFailure, message: string, options?: { cause?: unknown; details?: Record<string, unknown> }) {
    super(message, options);
    this.name = "ExecuteSessionError";
    this.reason = reason;
    this.details = options?.details ?? {};
  }
}

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA40 = /^[0-9a-f]{40}$/;
const SHA64 = /^[0-9a-f]{64}$/;
const DIGEST_PATTERN = /@sha256:[0-9a-f]{64}$/;
const MAX_FENCE = 2_147_483_647;
const MAX_WORKER_ID_LENGTH = 200;
const MAX_PROMPT_LENGTH = 400_000;
const MAX_RESUME_ID_LENGTH = 200;

/** 会话可以跑多久。到点先 cancel 再 stop，结果标 `timed-out`。 */
export const DEFAULT_SESSION_TIMEOUT_MS = 3_600_000;
/** 投递轮询节奏：等输入时多久去收件箱看一次。 */
export const DEFAULT_DELIVERY_POLL_MS = 1_000;
/** cancel 之后等原生收尾的宽限；超时就交给 stop。 */
export const DEFAULT_CANCEL_GRACE_MS = 30_000;

/**
 * 交给这一层的执行指令。
 *
 * 与 `RunClaim` 形状兼容，但刻意更窄：这里只需要「跑哪一次、在哪个目录、
 * 跑什么镜像、把哪段提示词交给原生」。`owner` 之类只属于控制面的凭据不进来。
 */
export interface SessionClaim {
  runId: string;
  projectId: string;
  workOrderId: string;
  attempt: number;
  /** 十进制字符串，与租约上的一致。 */
  fence: string;
  workerId: string;
  instanceId: string;
  /** 适配器种类，写进意图里供事后判断「当时用的是哪个原生」。 */
  harnessKind: string;
  /** 已钉住摘要的镜像引用，形如 `repo/name@sha256:…`。 */
  image: string;
  /** 容器里的启动命令。 */
  argv: readonly string[];
  /** 基线提交。工作区按它切出来。 */
  baseSha: string;
  repositoryId: string;
  /** 已装配好的提示词（RP-G06 的产物）。 */
  prompt: string;
  /** 同一 attempt 内续跑时给出的原生会话 id。 */
  resumeSessionId?: string | null;
  /** 容器环境变量。只用于宿主自己的路径类变量。 */
  env?: Readonly<Record<string, string>>;
  timeoutMs?: number;
  deliveryPollMs?: number;
  cancelGraceMs?: number;
}

/** 一条投递出去、并且（据说）送到了的答复。 */
export interface DeliveredAnswer {
  messageId: string;
  requestId: string;
  nativeRequestId: string;
  decision: HarnessApprovalDecision["decision"];
  /** `delivered`：原生确认收到；`unknown`：送没送到不知道。 */
  outcome: "delivered" | "unknown";
  /** 这份答复是第几次被交出来（>1 说明控制面重发过）。 */
  handOffs: number;
  detail: string | null;
}

/** 原生自己给出的终局说法，加上宿主观察到的事实。 */
export interface ObservedNativeResult {
  version: number;
  runId: string;
  attempt: number;
  workerId: string;
  instanceId: string;
  harnessKind: string;

  jobId: string;
  containerId: string | null;
  containerName: string;
  /** 容器是这一次创建的，还是沿用了上一次的。 */
  adopted: boolean;

  sessionId: string | null;
  turnId: string | null;

  /** `ended`：原生说了结束；`timed-out`：我们没等到；`failed`：没跑起来。 */
  outcome: "ended" | "timed-out" | "failed";
  stopReason: StopReason | null;
  /** 原生给的错误描述（已脱敏），没有就是 null。 */
  error: string | null;
  /** 容器退出码。只作补充：被杀常给 137。 */
  exitCode: number | null;

  startedAt: string;
  endedAt: string;
  durationMs: number;

  delivered: readonly DeliveredAnswer[];
  /** 还有几条答复没送到（不含 unknown）。 */
  pendingDelivery: number;
  /** 需要人/对账器处理才能继续。值为原因码。 */
  reconcileRequired: boolean;
  reconcileReasons: readonly string[];

  /** 观察到并投影出去的事件条数。 */
  events: number;
  journal: {
    directory: string;
    intents: number;
    events: number;
    highestSeq: number;
  };
}

/** 工作区准备端口（RP-G02/G03）。 */
export interface WorkspacePort {
  prepare(input: { runId: string; baseSha: string; repositoryId: string }): Promise<PreparedWorkspace>;
}

/** 适配器构建端口（RP-H10 的组合，在容器起来之后才可能建）。 */
export interface AdapterFactoryPort {
  build(input: {
    claim: SessionClaim;
    workspace: PreparedWorkspace;
    job: JobContainer;
  }): Promise<HarnessAdapter>;
}

/** 收件箱端口（RP-Q10/Q11）。 */
export interface InboxPort {
  pull(input: {
    runId: string;
    workerId: string;
    fence: string;
    sessionId: string | null;
  }): Promise<{
    attempt: number;
    messages: readonly {
      messageId: string;
      requestId: string;
      nativeRequestId: string;
      decision: string;
      handOffs: number;
      redelivered: boolean;
    }[];
    stillWaiting: boolean;
  }>;
  receipt(input: {
    runId: string;
    messageId: string;
    workerId: string;
    fence: string;
    outcome: "delivered" | "unknown" | "expired";
    nativeRequestId?: string | null;
    detail?: string | null;
  }): Promise<unknown>;
}

export interface ExecuteSessionPorts {
  workspace: WorkspacePort;
  jobs: JobInspector;
  adapter: AdapterFactoryPort;
  inbox: InboxPort;
  /** 日志根目录：日志落在 `<root>/<runId>/journal`。 */
  journalRoot: string;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** 便于测试：直接给一个已打开的日志，而不是按 root 打开。 */
  journal?: Journal;
}

/* ------------------------------------------------------------------ */
/* 输入校验                                                            */
/* ------------------------------------------------------------------ */

function fail(reason: ExecuteSessionFailure, message: string, details: Record<string, unknown> = {}): never {
  throw new ExecuteSessionError(reason, message, { details });
}

function assertClaim(raw: SessionClaim): SessionClaim {
  if (typeof raw !== "object" || raw === null) fail("invalid-input", "claim 必须是对象");
  if (typeof raw.runId !== "string" || !RUN_ID_PATTERN.test(raw.runId) || raw.runId === "." || raw.runId === "..") {
    fail("invalid-input", `runId 不合法：${String(raw.runId).slice(0, 80)}`, { field: "runId" });
  }
  if (!Number.isSafeInteger(raw.attempt) || raw.attempt < 1) {
    fail("invalid-input", `attempt 必须是正整数：${String(raw.attempt)}`, { field: "attempt" });
  }
  const fence = typeof raw.fence === "number" ? raw.fence : Number(raw.fence);
  if (!Number.isSafeInteger(fence) || fence < 1 || fence > MAX_FENCE) {
    fail("invalid-input", `fence 必须是 1 到 ${MAX_FENCE} 的整数：${String(raw.fence)}`, { field: "fence" });
  }
  if (typeof raw.workerId !== "string" || raw.workerId.trim() === "" || raw.workerId.length > MAX_WORKER_ID_LENGTH) {
    fail("invalid-input", "workerId 不能为空", { field: "workerId" });
  }
  if (typeof raw.instanceId !== "string" || raw.instanceId.trim() === "") {
    fail("invalid-input", "instanceId 不能为空", { field: "instanceId" });
  }
  if (typeof raw.harnessKind !== "string" || raw.harnessKind.trim() === "") {
    fail("invalid-input", "harnessKind 不能为空", { field: "harnessKind" });
  }
  if (typeof raw.image !== "string" || !DIGEST_PATTERN.test(raw.image)) {
    // 没有摘要的镜像意味着「今天跑的和昨天跑的可能不是同一个东西」。
    fail("invalid-input", `镜像必须以 @sha256: 摘要钉住：${String(raw.image).slice(0, 120)}`, { field: "image" });
  }
  if (!Array.isArray(raw.argv) || raw.argv.length === 0 || raw.argv.some((entry) => typeof entry !== "string" || entry === "")) {
    fail("invalid-input", "argv 必须是非空的字符串数组", { field: "argv" });
  }
  if (typeof raw.baseSha !== "string" || !(SHA40.test(raw.baseSha) || SHA64.test(raw.baseSha))) {
    fail("invalid-input", `baseSha 必须是 40 或 64 位十六进制：${String(raw.baseSha).slice(0, 80)}`, { field: "baseSha" });
  }
  if (typeof raw.repositoryId !== "string" || raw.repositoryId.trim() === "") {
    fail("invalid-input", "repositoryId 不能为空", { field: "repositoryId" });
  }
  if (typeof raw.prompt !== "string" || raw.prompt.trim() === "" || raw.prompt.length > MAX_PROMPT_LENGTH) {
    fail("invalid-input", `prompt 不能为空且不超过 ${MAX_PROMPT_LENGTH} 字符`, { field: "prompt" });
  }
  if (raw.resumeSessionId !== undefined && raw.resumeSessionId !== null) {
    if (typeof raw.resumeSessionId !== "string" || raw.resumeSessionId === "" || raw.resumeSessionId.length > MAX_RESUME_ID_LENGTH) {
      fail("invalid-input", "resumeSessionId 不合法", { field: "resumeSessionId" });
    }
  }
  return { ...raw, fence: String(fence) };
}

/* ------------------------------------------------------------------ */
/* jobId：从身份派生                                                   */
/* ------------------------------------------------------------------ */

/**
 * 由 `(runId, attempt, fence)` 派生 jobId。
 *
 * 不依赖计数器、不依赖时间：同一份 claim 重放得到同一个名字，OCI 监督器因此
 * 能认出「这是同一个作业」而不是「又一个作业」。runId 取摘要前缀是因为它可能
 * 长达 64 且允许点号，直接拼进容器名会有歧义（`a.b-1-1` vs `a-b.1-1`）。
 */
export function jobIdFor(runId: string, attempt: number, fence: string | number): string {
  const digest = sha256Short(`${runId}:${attempt}`);
  return `job-${digest}-${attempt}-${String(fence)}`;
}

function sha256Short(text: string): string {
  // 与 journal 同一套做法：这里只需要稳定且短的派生值，不引额外依赖。
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** 容器外的目录布局：与 RP-G03 的 `PreparedWorkspace` 一致。 */
export function mountsFor(workspace: PreparedWorkspace): MountRequest[] {
  return [
    { source: workspace.workingDirectory, target: "/workspace", mode: "rw" },
    { source: workspace.manifest.taskDirectory, target: "/task", mode: "ro" },
    { source: workspace.manifest.outputDirectory, target: "/out", mode: "rw" },
  ];
}

export function jobSpecFor(claim: SessionClaim, workspace: PreparedWorkspace): JobSpec {
  return {
    image: claim.image,
    argv: [...claim.argv],
    runId: claim.runId,
    fence: Number(claim.fence),
    mounts: mountsFor(workspace),
    ...(claim.env === undefined ? {} : { env: claim.env }),
  };
}

/* ------------------------------------------------------------------ */
/* 事件投影                                                            */
/* ------------------------------------------------------------------ */

/** 原生事件类别 → 日志事件类别。投影是白名单，未知类别落 `diagnostic`。 */
export function journalEventFor(event: NormalizedEvent): "status" | "activity" | "progress" | "stop" | "artifact" | "error" | "diagnostic" {
  switch (event.type) {
    case "session":
    case "started":
    case "approval":
      return "status";
    case "activity":
      return "activity";
    case "ended":
      return "stop";
    default:
      return "diagnostic";
  }
}

/**
 * 一条事件能进日志的那部分。
 *
 * 刻意逐字段挑选而不是整条塞进去：适配器可能在未来某版里多带一个字段，
 * 而「多带的那个字段」正好是模型推理原文的风险不值得赌。
 */
export function journalPayloadFor(event: NormalizedEvent): Record<string, unknown> {
  switch (event.type) {
    case "session":
      return { kind: "session", sessionId: event.session.sessionId, at: event.at };
    case "started":
      return { kind: "started", sessionId: event.session.sessionId, turnId: event.turnId, at: event.at };
    case "activity":
      return {
        kind: "activity",
        activity: event.activity.kind,
        tool: event.activity.tool,
        text: event.activity.text === null ? null : truncate(event.activity.text, 1_000),
        at: event.at,
      };
    case "approval":
      // approval id 与 scope 是路由用的，不是凭据；summary 已经是脱敏文本。
      return { kind: "approval", approvalId: event.approvalId, scope: event.scope, at: event.at };
    case "ended":
      return { kind: "ended", stopReason: event.stopReason, error: event.error, at: event.at };
    default:
      return { kind: "unknown", nativeType: (event as { nativeType?: string }).nativeType ?? "unknown", at: event.at };
  }
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/* ------------------------------------------------------------------ */
/* 投递                                                                */
/* ------------------------------------------------------------------ */

export interface DeliveryOutcome {
  delivered: readonly DeliveredAnswer[];
  /** 还没送到、且不属于 unknown 的条数。 */
  pending: number;
  /** 需要人先对账才能继续。 */
  reconcileRequired: boolean;
  reconcileReasons: readonly string[];
}

/**
 * 把收件箱里已答的答复交给原生，并把回执写回去。
 *
 * `alreadyDecided` 是这一次执行里已经投递过的 `messageId`：控制面在 runner 崩
 * 了之后会把同一条答复再交出来一次（带 `handOffs > 0`），那是同一条指令。
 * 一件事重复执行的代价，远大于晚执行一次。
 */
export async function deliverPending(
  claim: SessionClaim,
  ports: Pick<ExecuteSessionPorts, "inbox">,
  adapter: HarnessAdapter,
  alreadyDecided: Set<string>,
): Promise<DeliveryOutcome> {
  const pulled = await ports.inbox.pull({
    runId: claim.runId,
    workerId: claim.workerId,
    fence: claim.fence,
    sessionId: null,
  });

  const delivered: DeliveredAnswer[] = [];
  const reconcileReasons: string[] = [];
  let pending = 0;

  for (const message of pulled.messages) {
    // 同一条答复：本进程已经交过一次，绝不再交。
    if (alreadyDecided.has(message.messageId)) continue;

    const decision = message.decision === "deny" || message.decision === "deny_and_interrupt" ? "deny" : "allow";
    let outcome: "delivered" | "unknown" = "unknown";
    let detail: string | null = null;

    try {
      await adapter.decide({ approvalId: message.nativeRequestId, decision });
      outcome = "delivered";
      alreadyDecided.add(message.messageId);
    } catch (error) {
      // 送到一半断了：原生收没收到只有它知道。标 unknown，交给对账。
      detail = truncate((error as Error).message ?? String(error), 400);
      reconcileReasons.push("delivery-unknown");
    }

    try {
      await ports.inbox.receipt({
        runId: claim.runId,
        messageId: message.messageId,
        workerId: claim.workerId,
        fence: claim.fence,
        outcome,
        nativeRequestId: message.nativeRequestId,
        detail,
      });
    } catch (error) {
      // 回执没写回去：控制面还以为答复在排队。它下一次会再交出来一次，
      // 那时 `alreadyDecided` 会挡住重复送达——这就是去重集合存在的理由。
      detail = detail ?? truncate((error as Error).message ?? String(error), 400);
      reconcileReasons.push("receipt-failed");
    }

    delivered.push({
      messageId: message.messageId,
      requestId: message.requestId,
      nativeRequestId: message.nativeRequestId,
      decision,
      outcome,
      handOffs: message.handOffs,
      detail,
    });

    if (outcome === "unknown") pending += 1;
  }

  if (pulled.stillWaiting) pending += 1;

  return {
    delivered,
    pending,
    reconcileRequired: reconcileReasons.length > 0,
    reconcileReasons: [...new Set(reconcileReasons)],
  };
}

/* ------------------------------------------------------------------ */
/* 编排                                                                */
/* ------------------------------------------------------------------ */

interface TerminalSeam {
  promise: Promise<NormalizedEvent & { type: "ended" }>;
  resolve(event: NormalizedEvent & { type: "ended" }): void;
}

function terminalSeam(): TerminalSeam {
  let resolve!: (event: NormalizedEvent & { type: "ended" }) => void;
  const promise = new Promise<NormalizedEvent & { type: "ended" }>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/**
 * 执行一次 claim，返回原生自己给出的终局说法。
 *
 * 顺序是这一层的全部内容：意图先落盘，作业再创建（幂等），会话再启动，
 * 答复在跑的过程中投递，结束时先 cancel 再 stop 再 close。任何一步抛错都
 * 尽量把已经起来的东西收干净——一个还在跑的容器比一次失败的运行昂贵得多。
 */
export async function executeSession(claimInput: SessionClaim, ports: ExecuteSessionPorts): Promise<ObservedNativeResult> {
  const claim = assertClaim(claimInput);
  const now = ports.now ?? (() => new Date());
  const sleep = ports.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));

  if (typeof ports?.workspace?.prepare !== "function") fail("invalid-input", "缺少 workspace 端口");
  if (typeof ports?.jobs?.createOrInspect !== "function") fail("invalid-input", "缺少 jobs 端口");
  if (typeof ports?.adapter?.build !== "function") fail("invalid-input", "缺少 adapter 端口");
  if (typeof ports?.inbox?.pull !== "function") fail("invalid-input", "缺少 inbox 端口");

  const startedAtDate = now();
  const journalOptions: JournalOptions = {
    root: ports.journalRoot,
    runId: claim.runId,
    now,
  };
  let journal: Journal;
  try {
    journal = ports.journal ?? Journal.open(journalOptions);
  } catch (error) {
    throw new ExecuteSessionError("journal-failed", `日志打不开：${(error as Error).message}`, { cause: error });
  }

  const jobId = jobIdFor(claim.runId, claim.attempt, claim.fence);
  const reconcileReasons: string[] = [];
  const delivered: DeliveredAnswer[] = [];
  const alreadyDecided = new Set<string>();
  let events = 0;

  let workspace: PreparedWorkspace;
  try {
    workspace = await ports.workspace.prepare({
      runId: claim.runId,
      baseSha: claim.baseSha,
      repositoryId: claim.repositoryId,
    });
  } catch (error) {
    throw new ExecuteSessionError("workspace-failed", `工作区准备失败：${(error as Error).message}`, { cause: error });
  }

  // 意图 1：工作区已经切好，接下来要建容器。这一行必须在 create 之前。
  journal.appendBeforeDispatch("workspace", {
    jobId,
    baseSha: claim.baseSha,
    headSha: workspace.manifest.headSha,
    workingDirectory: workspace.workingDirectory,
  });
  journal.appendBeforeDispatch("dispatch", {
    jobId,
    attempt: claim.attempt,
    fence: claim.fence,
    image: claim.image,
    argv: [...claim.argv],
  });

  let job: JobContainer;
  try {
    job = await ports.jobs.createOrInspect(jobSpecFor(claim, workspace), jobId);
  } catch (error) {
    // 容器没起来：日志里有意图，这就是事后唯一的线索。这里不再补写状态事件，
    // 因为「说要建但没建成」的结论靠意图 + 缺失的 session 意图就够了。
    throw new ExecuteSessionError("job-failed", `受控作业启动失败：${(error as Error).message}`, { cause: error, details: { jobId } });
  }

  journal.appendOutbound("status", {
    phase: "job",
    jobId,
    containerId: job.containerId,
    status: job.status,
    adopted: job.adopted,
  });

  let adapter: HarnessAdapter | null = null;
  const seam = terminalSeam();
  let unsubscribe: (() => void) | null = null;
  let session: HarnessStartResult | null = null;
  let outcome: ObservedNativeResult["outcome"] = "failed";
  let stopReason: StopReason | null = null;
  let nativeError: string | null = null;
  /** 已经请求过取消：清理阶段不再请求第二次。 */
  let canceled = false;

  let thrown: unknown = null;
  try {
    try {
      adapter = await ports.adapter.build({ claim, workspace, job });
    } catch (error) {
      throw new ExecuteSessionError("adapter-failed", `适配器组装失败：${(error as Error).message}`, { cause: error, details: { jobId, kind: claim.harnessKind } });
    }

    // 意图 2：会话要起来了。原生一旦开始，它自己就有状态了。
    journal.appendBeforeDispatch("session", {
      jobId,
      kind: adapter.kind,
      capabilities: { ...adapter.capabilities },
      resumes: claim.resumeSessionId ?? null,
    });

    unsubscribe = adapter.onEvent((event) => {
      events += 1;
      journal.appendOutbound(journalEventFor(event), journalPayloadFor(event));
      if (event.type === "ended") seam.resolve(event);
    });

    const request: HarnessStartRequest = {
      workdir: workspace.workingDirectory,
      resumeSessionId: claim.resumeSessionId ?? null,
      prompt: claim.prompt,
      timeoutMs: claim.timeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS,
    };

    try {
      session = await adapter.start(request);
    } catch (error) {
      throw new ExecuteSessionError("start-failed", `会话启动失败：${(error as Error).message}`, { cause: error });
    }

    journal.appendOutbound("status", {
      phase: "running",
      sessionId: session.sessionId,
      turnId: session.turnId,
      kind: adapter.kind,
    });

    // 跑起来之后开始投递。第一次立刻投一次：可能在 start 之前人就已经答了。
    const pollMs = claim.deliveryPollMs ?? DEFAULT_DELIVERY_POLL_MS;
    const deadline = now().getTime() + (claim.timeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS);

    const deliveredOnce = await safeDeliver(claim, ports, adapter, alreadyDecided);
    delivered.push(...deliveredOnce.delivered);
    reconcileReasons.push(...deliveredOnce.reconcileReasons);

    let timedOut = false;
    while (true) {
      const remaining = deadline - now().getTime();
      if (remaining <= 0) {
        timedOut = true;
        break;
      }
      const raced = await Promise.race([
        seam.promise.then((event) => ({ kind: "ended" as const, event })),
        sleep(Math.min(pollMs, remaining)).then(() => ({ kind: "tick" as const })),
      ]);
      if (raced.kind === "ended") {
        stopReason = raced.event.stopReason;
        nativeError = raced.event.error;
        outcome = "ended";
        break;
      }
      const round = await safeDeliver(claim, ports, adapter, alreadyDecided);
      delivered.push(...round.delivered);
      reconcileReasons.push(...round.reconcileReasons);
      if (round.reconcileRequired) {
        // 送没送到不知道：不再重试，让这一轮跑完但把对账挂上去。
        continue;
      }
    }

    if (timedOut) {
      outcome = "timed-out";
      reconcileReasons.push("session-timeout");
      // 超时是我们自己的判断，不是原生说的；这里仍尝试让它收尾。
      canceled = true;
      await cancelQuietly(adapter, session.sessionId, claim.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS);
    }
  } catch (error) {
    // 收尾要靠 finally，但结论不能由 finally 决定：这里先把失败原因留住，
    // 等清理跑完再抛出去。否则「启动失败」会被 finally 里的 return 吞掉，
    // 变成一次看起来正常的运行。
    thrown = error;
  } finally {
    if (unsubscribe !== null) {
      try {
        unsubscribe();
      } catch {
        // 退订失败不该掩盖真正的失败原因。
      }
    }

    // 清理顺序固定：cancel（给原生写结果的机会）→ stop（杀容器）→ close。
    if (adapter !== null && session !== null && !canceled && outcome !== "ended") {
      await cancelQuietly(adapter, session.sessionId, claim.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS);
    }

    let finalJob: JobContainer | null = job;
    try {
      finalJob = await ports.jobs.stop(jobId);
    } catch (error) {
      const reason = (error as { reason?: string }).reason;
      // 容器报告「还在跑」或干脆查不到：都是「停没停干净」这件事的答案。
      reconcileReasons.push(reason === "still-running" ? "job-still-running" : "job-stop-failed");
    }

    if (adapter !== null) {
      try {
        await adapter.close();
      } catch {
        reconcileReasons.push("adapter-close-failed");
      }
    }

    const endedAtDate = now();
    const finalOutcome: ObservedNativeResult["outcome"] = outcome;
    const result: ObservedNativeResult = {
      version: EXECUTE_SESSION_VERSION,
      runId: claim.runId,
      attempt: claim.attempt,
      workerId: claim.workerId,
      instanceId: claim.instanceId,
      harnessKind: claim.harnessKind,
      jobId,
      containerId: finalJob?.containerId ?? job.containerId,
      containerName: finalJob?.name ?? job.name,
      adopted: job.adopted,
      sessionId: session?.sessionId ?? null,
      turnId: session?.turnId ?? null,
      outcome: finalOutcome,
      stopReason,
      error: nativeError,
      exitCode: finalJob?.exitCode ?? null,
      startedAt: startedAtDate.toISOString(),
      endedAt: endedAtDate.toISOString(),
      durationMs: Math.max(0, endedAtDate.getTime() - startedAtDate.getTime()),
      delivered,
      pendingDelivery: 0,
      reconcileRequired: reconcileReasons.length > 0,
      reconcileReasons: [...new Set(reconcileReasons)],
      events,
      journal: {
        directory: journal.directory,
        intents: journal.snapshot().intents.length,
        events: journal.snapshot().records.filter((record: JournalRecord) => record.kind === "event").length,
        highestSeq: journal.highestSeq,
      },
    };
    (result as { pendingDelivery: number }).pendingDelivery = countUnsettled(delivered);

    if (thrown !== null) throw thrown;
    return result;
  }
}

/** 一次投递失败不该把整次运行带下去：未知送达本身就是一种可以上报的结论。 */
async function safeDeliver(
  claim: SessionClaim,
  ports: ExecuteSessionPorts,
  adapter: HarnessAdapter,
  alreadyDecided: Set<string>,
): Promise<DeliveryOutcome> {
  try {
    return await deliverPending(claim, ports, adapter, alreadyDecided);
  } catch (error) {
    return {
      delivered: [],
      pending: 1,
      reconcileRequired: true,
      reconcileReasons: ["inbox-unreachable", truncate((error as Error).message ?? String(error), 200)],
    };
  }
}

async function cancelQuietly(adapter: HarnessAdapter, sessionId: string, graceMs: number): Promise<void> {
  try {
    await Promise.race([
      adapter.cancel(sessionId),
      new Promise<void>((done) => setTimeout(done, graceMs)),
    ]);
  } catch {
    // 取消失败时真正的收尾是 stop：这里不掩盖、也不重复。
  }
}

function countUnsettled(delivered: readonly DeliveredAnswer[]): number {
  return delivered.filter((entry) => entry.outcome === "unknown").length;
}
