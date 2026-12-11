/**
 * Runner 的主循环：领取 → 续租 / 取消 → 执行 → 收尾。
 *
 * 这一层和 `execute-session`、`finish-session` 是同一种东西：**只做编排**。
 * 领取是 RP-Q05 的，续租是 RP-Q08 的，执行是 RP-I05 的，收尾是 RP-I06 的，
 * 取消是 RP-Q12 的，集成分道是 RP-V08/V05 的，探测是 RP-H11 的。
 * 这里负责的是让它们在**同一次运行、同一份租约、同一只时钟**上成立。
 *
 * 七个决定，每个都对应一次会静默出错的可能：
 *
 *  1. **续租不是循环里的一步，是一条并行的时间线。**
 *     执行一次可能是几十分钟的 `await`。把续租写成 `await execute(); await renew()`
 *     的话，租约在执行期间就过期了，而进程对此毫无察觉——它会继续跑、继续写，
 *     控制面则把这条运行判给别人。所以续租是**独立启动的后台任务**，
 *     在任何退出路径上都必须先停掉它再返回。
 *
 *  2. **租约一旦丢了，就不许再往里写。**
 *     `fence` 是「这次尝试的持有者」的证明。续租失败或者剩余时间见底之后，
 *     这份 fence 已经不再有资格代表这条运行；此时把执行结果交上去，等于用
 *     过期的凭据覆盖别人正在写的状态。所以 `leaseLost` 之后本层**不再执行
 *     任何回写**（连 failed 都不写），只在自己的报告里留一条 `abandoned`，
 *     把「这条运行的结局不知道」留给对账（RP-Q06）去说。
 *     一条看起来完整、其实凭据已过期的结单，比没有结单更难发现。
 *
 *  3. **取消优先，而且要在执行中途就能生效。**
 *     `execute.start()` 是一个长 promise。取消如果只在它 resolve 之后才被看见，
 *     用户按下「停止」到进程真的停下之间就隔了几十分钟。所以本层把
 *     `start()` 与取消轮询**同时挂起**，取消先到时立刻调 `execute.cancel()`，
 *     再等 `start()` 自然返回——收尾走的是「被取消」的路径，不是「完成了」。
 *
 *  4. **探测是一条独立的分道，不占运行的名额。**
 *     探测是「看一眼某个实例现在能不能用」，它不产生运行、不持租约、不写结单。
 *     把它塞进运行的并发额度里，一次卡住的探测就能让整个 Runner 不再领取新运行。
 *     所以分道有自己的 workerId 后缀、自己的并发上限、自己的节奏。
 *
 *  5. **回写失败要留下队，不能吞掉。**
 *     控制面短暂不可达是常态。结单、回执、释放这类**必须送达**的写，失败后
 *     按原顺序排队，下一轮先重放队头。顺序不能乱：先发「运行结束」再发
 *     「已释放」和反过来，控制面看到的是两条不同的历史。
 *
 *  6. **有的失败永远不该重试。**
 *     `fence-mismatch`、`forbidden`、`not-found`、`invalid-input` 再发一万次
 *     也是同一个结果，而且每发一次都在控制面留一条噪声。这类进 `dead` 并带上
 *     原因，等人看。只有 `transport-failed` / `timeout` / `unavailable` 才回队。
 *
 *  7. **重启先对账。**
 *     进程崩在「执行完了、还没回写」之间时，磁盘上留着未完成的意图。启动时
 *     先跑一遍 `reconcilePending`，把上一辈子没写完的东西按原 `intentId` 续上，
 *     然后再开始领取。否则会在控制面留下两条内容相同、一生一死的记录。
 */

/* ------------------------------------------------------------------ */
/* 词表                                                                */
/* ------------------------------------------------------------------ */

export const RUN_LOOP_VERSION = 1;

/** 三条互不干扰的分道。运行与探测各有自己的并发额度。 */
export const LOOP_LANES = ["runs", "integrations", "probes"] as const;
export type LoopLane = (typeof LOOP_LANES)[number];

export const RUN_LOOP_FAILURES = [
  "invalid-input",
  "claim-failed",
  "execute-failed",
  "finish-failed",
  "lease-lost",
  "cancelled",
  "probe-failed",
  "integration-failed",
  "outbox-full",
  "stopped",
] as const;
export type RunLoopFailure = (typeof RUN_LOOP_FAILURES)[number];

export class RunLoopError extends Error {
  readonly reason: RunLoopFailure;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(reason: RunLoopFailure, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "RunLoopError";
    this.reason = reason;
    this.details = details;
  }
}

/**
 * 租约走到「还剩这么多」就不再信任它。
 *
 * 不是 0：续租请求本身要走一个来回，等 `remainingMs` 归零才开始着急，
 * 回来的那一刻租约早就被别人拿走了。留一个续租周期再加一点。
 */
export const LEASE_SAFETY_MARGIN_MS = 10_000;

/** 续租节奏。必须显著小于租约 TTL（60s），否则一次网络抖动就丢租约。 */
export const DEFAULT_RENEW_EVERY_MS = 15_000;

/** 取消轮询节奏。取消要「尽快」，但也不该把控制面打成心跳。 */
export const DEFAULT_CANCEL_POLL_MS = 2_000;

/** 空队列时的退避。空转是正常的，日志里不该每 200ms 一行。 */
export const DEFAULT_IDLE_BACKOFF_MS = 3_000;

/** 探测分道的节奏。比运行慢一个数量级——它不着急。 */
export const DEFAULT_PROBE_INTERVAL_MS = 30_000;

/** 首期串行：一次只跑一条运行。 */
export const DEFAULT_RUN_CONCURRENCY = 1;

/** 探测可以并行，它不持任何独占资源。 */
export const DEFAULT_PROBE_CONCURRENCY = 2;

/** 循环轮数上限。没有它，一个假时钟的测试会永远转下去。 */
export const MAX_LOOP_ROUNDS = 10_000;

/** 回写队列上限。超了就是有东西一直送不到，该停下来让人看。 */
export const OUTBOX_MAX = 200;

/** 单条回写的最大重试次数。之后进 dead。 */
export const OUTBOX_MAX_ATTEMPTS = 8;

/** 探测分道的 workerId 后缀：它和运行的 workerId 必须能分开。 */
export const PROBE_LANE_SUFFIX = "#probe";

/**
 * 可以重发的失败。
 *
 * 这三种的共同点是「换一次也许就行，而且重发不会让控制面的历史变样」。
 */
export const RETRYABLE_WRITE_REASONS = ["transport-failed", "timeout", "unavailable"] as const;
export type RetryableWriteReason = (typeof RETRYABLE_WRITE_REASONS)[number];

/**
 * 永远不该重发的失败。
 *
 * 重发它们只会产生噪声：凭据不对、对象不存在、输入不合法，再发一万次
 * 也是同一个答案。
 */
export const FATAL_WRITE_REASONS = [
  "fence-mismatch",
  "stale-fence",
  "forbidden",
  "not-found",
  "invalid-input",
  "lease-expired",
  "closure-conflict",
  "idempotency-mismatch",
] as const;
export type FatalWriteReason = (typeof FATAL_WRITE_REASONS)[number];

/** 运行终态。到了这里就不该再有续租。 */
export const TERMINAL_RUN_STATES = ["finished", "lost", "canceled"] as const;

export type WriteDisposition = "retry" | "dead";

/** 一次回写失败该怎么处理。未知一律按「重试」——宁可多送一次也不要丢。 */
export function classifyWriteFailure(reason: string): WriteDisposition {
  if ((FATAL_WRITE_REASONS as readonly string[]).includes(reason)) return "dead";
  return "retry";
}

/* ------------------------------------------------------------------ */
/* 输入形状                                                            */
/* ------------------------------------------------------------------ */

export interface LoopConfig {
  workerId: string;
  /** 愿意跑的实例 id 或名字。空数组意味着「一个都不跑」，要在校验阶段拒掉。 */
  instances: readonly string[];
  renewEveryMs?: number;
  cancelPollMs?: number;
  idleBackoffMs?: number;
  probeIntervalMs?: number;
  runConcurrency?: number;
  probeConcurrency?: number;
  maxRounds?: number;
  /** 探测分道是否启用。默认启用，但端口没给时会被静默关掉。 */
  probes?: boolean;
  /** 集成分道是否启用。默认启用，端口没给时同样关掉。 */
  integrations?: boolean;
}

/** 控制面交给这一次执行的运行身份。与 `RunClaim` 兼容但更窄。 */
export interface ClaimedRun {
  runId: string;
  projectId: string;
  workOrderId: string;
  attempt: number;
  fence: string;
  workerId: string;
  instanceId: string;
  harnessKind: string;
  baseSha: string;
  repositoryId: string;
  /** 已钉住摘要的镜像引用。 */
  image: string;
  argv: readonly string[];
  prompt: string;
  /** 任务类型，决定收尾取哪几种证据。 */
  orderType: "design" | "development" | "test" | "acceptance";
  /** 工作树根目录（`<root>/<runId>/work`）。 */
  workingDirectory: string;
  /** 运行目录（`<root>/<runId>`）。 */
  runDirectory: string;
  /** 控制面给的租约到期时刻。 */
  leaseUntil: string;
  /** 控制面确认的启动时刻——续租与报告都以它为锚。 */
  serverStartedAt: string;
  resumeSessionId?: string | null;
}

/** 原生自己给出的终局说法（RP-I05 的 `ObservedNativeResult` 的窄化版）。 */
export interface NativeOutcomeLite {
  outcome: "ended" | "timed-out" | "failed";
  stopReason: string | null;
  error: string | null;
  exitCode: number | null;
  sessionId: string | null;
  turnId: string | null;
  startedAt: string;
  endedAt: string;
}

/** 宿主侧看到的作业状态。收尾要靠它判断「静止了吗」。 */
export interface JobStateLite {
  status: "running" | "exited" | "created" | "unknown";
  exitCode: number | null;
  source: string;
  containerId?: string | null;
}

/* ------------------------------------------------------------------ */
/* 端口                                                                */
/* ------------------------------------------------------------------ */

export interface ClaimPort {
  /** 领一条运行。空队列返回 `null`——**不是错误**。 */
  poll(input: { workerId: string; instances: readonly string[] }): Promise<ClaimedRun | null>;
  /** 放弃这条运行（例如收尾都失败了，把位置让出来）。 */
  release?(input: { runId: string; workerId: string; fence: string; reason: string }): Promise<void>;
}

export interface RenewReply {
  /** 这次心跳是否真的把截止时刻往后推了。同刻心跳会是 false，正常。 */
  renewed: boolean;
  /** 距租约到期还有多久。 */
  remainingMs: number;
  /** 运行当前状态。`stopping` 说明控制面已经在收。 */
  state: string;
  scope: string;
  /** 控制面已经要求停止。 */
  stopping: boolean;
}

export interface LeasePort {
  renew(input: { runId: string; workerId: string; fence: string; scope: "start" | "heartbeat" | "stop" }): Promise<RenewReply>;
}

export interface CancelSignal {
  cancelled: boolean;
  reason: string | null;
}

export interface CancelPort {
  check(input: { runId: string; workerId: string; fence: string }): Promise<CancelSignal>;
}

/**
 * 执行端口。`start` 是长 promise，`cancel` 可重入且幂等。
 *
 * 分成两个方法而不是给 `start` 传一个 `AbortSignal`：取消在这里的语义是
 * 「让原生会话停下来」，它有自己的一套超时与宽限（RP-I05），不是一句
 * `abort()` 能表达的。
 */
export interface ExecutePort {
  start(claim: ClaimedRun, input: { control: { cancelled(): boolean } }): Promise<NativeOutcomeLite>;
  cancel(claim: ClaimedRun, reason: string): Promise<void>;
}

export interface FinishBody {
  outcome: "completed" | "failed" | "blocked";
  summary: string;
  native: NativeOutcomeLite;
  job: JobStateLite;
  /** 被取消时收尾走诊断路径。 */
  cancelled: boolean;
}

export interface FinishReply {
  closureId: string;
  state: string;
  replayed: boolean;
}

export interface FinishPort {
  submit(claim: ClaimedRun, body: FinishBody): Promise<FinishReply>;
}

/** 集成分道：领取意图、执行、回写回执（RP-V08 / RP-V05）。 */
export interface IntegrationPorts {
  claim(input: { workerId: string; instances: readonly string[] }): Promise<{ intentId: string; repositoryId: string; ref: string } | null>;
  run(intent: { intentId: string; repositoryId: string; ref: string }): Promise<{ status: string; observedSha: string | null; detail: string | null }>;
  receipt(input: {
    intentId: string;
    workerId: string;
    status: string;
    observedSha: string | null;
    detail: string | null;
  }): Promise<{ recorded: boolean; replayed: boolean }>;
}

/** 探测分道：登记一条探测任务并回报结果。 */
export interface ProbePorts {
  claim(input: { workerId: string; instances: readonly string[] }): Promise<{ probeId: string; instanceId: string } | null>;
  run(input: { probeId: string; instanceId: string }): Promise<{ status: string; reasonCode: string | null }>;
  report(input: { probeId: string; workerId: string; status: string; reasonCode: string | null }): Promise<{ recorded: boolean }>;
}

/**
 * 一遍启动对账：把上一辈子没写完的东西处理掉。
 *
 * 返回处理了几条。返回 `null` 表示端口没提供这个能力（不是错误）。
 */
export interface ReconcilePort {
  pending(input: { workerId: string }): Promise<{ intentId: string; kind: "finish" | "receipt"; detail: string | null }[]>;
}

export interface RunLoopPorts {
  claims: ClaimPort;
  lease: LeasePort;
  cancel: CancelPort;
  execute: ExecutePort;
  finish: FinishPort;
  /** 作业状态。收尾前要用它判断容器静止了没有。 */
  jobs?(): Promise<JobStateLite>;
  integrations?: IntegrationPorts;
  probes?: ProbePorts;
  reconcile?: ReconcilePort;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

/* ------------------------------------------------------------------ */
/* 输出形状                                                            */
/* ------------------------------------------------------------------ */

export interface LeaseWatchState {
  lastRenewedAt: Date | null;
  leaseUntil: Date | null;
  renewals: number;
  failures: number;
  /** 租约已经不可信：丢了、过期了、或者控制面把它挪走了。 */
  lost: boolean;
  lostReason: string | null;
  /** 控制面要求停止。 */
  stopping: boolean;
  stopped: boolean;
}

export interface LeaseWatch {
  readonly state: LeaseWatchState;
  /** 后台时间线自己走完（认输、被判丢、或到达续租上限）。 */
  readonly finished: Promise<void>;
  /** 停掉后台续租。返回的 promise 在**确定不再有续租发生**之后才 resolve。 */
  stop(): Promise<void>;
}

export type OutboxKind = "finish" | "receipt" | "release";

export interface OutboxEntry {
  kind: OutboxKind;
  /** 幂等键：同一件事重复排队只留一条。 */
  key: string;
  claim?: ClaimedRun;
  body?: FinishBody;
  intentId?: string;
  receiptBody?: { status: string; observedSha: string | null; detail: string | null };
  releaseReason?: string;
  attempts: number;
  lastReason: string | null;
  dead: boolean;
}

export interface RoundResult {
  lane: LoopLane;
  /** 这一轮做了什么。`idle` 是正常状态，不是失败。 */
  action: "idle" | "ran" | "abandoned" | "cancelled" | "reconciled" | "skipped";
  runId: string | null;
  instanceId: string | null;
  outcome: string | null;
  failure: RunLoopFailure | null;
  detail: string | null;
  /** 这一轮重放的回写条数。 */
  replayed: number;
  /** 这一轮新进队的回写条数。 */
  queued: number;
  at: Date;
}

export interface LoopStats {
  rounds: number;
  claimed: number;
  finished: number;
  cancelled: number;
  abandoned: number;
  idle: number;
  probes: number;
  integrations: number;
  replayed: number;
  queued: number;
  dead: number;
  stopped: boolean;
}

/* ------------------------------------------------------------------ */
/* 校验                                                                */
/* ------------------------------------------------------------------ */

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA40 = /^[0-9a-f]{40}$/;
const SHA64 = /^[0-9a-f]{64}$/;
const MAX_WORKER_ID_LENGTH = 120;
const MAX_INSTANCES = 64;
const MIN_TIMER_MS = 50;
const MAX_TIMER_MS = 3_600_000;

function fail(reason: RunLoopFailure, message: string, details: Record<string, unknown> = {}): never {
  throw new RunLoopError(reason, message, details);
}

function assertTimer(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < MIN_TIMER_MS || value > MAX_TIMER_MS) {
    fail("invalid-input", `${field} 必须在 ${MIN_TIMER_MS} 到 ${MAX_TIMER_MS} 毫秒之间：${String(value)}`, { field });
  }
  return value;
}

function assertCount(value: number, field: string, max: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    fail("invalid-input", `${field} 必须是 1 到 ${max} 的整数：${String(value)}`, { field });
  }
  return value;
}

/**
 * `maxRounds` 允许 `Infinity`（= 一直跑），这是生产 Runner 的默认形态。
 *
 * 原来它就夹在 `assertCount(…, MAX_LOOP_ROUNDS)` 里，上限 10000。空闲退避 3 秒
 * 时，生产进程启动约 8.3 小时后循环自己走完、以退出码 0 结束 —— 看上去像「正常
 * 收工」，实际上是一个没人要求的定时自杀。有界轮次只对一次性探针有意义，那里由
 * `oneShot` 表达，不该借用这个数字。
 */
function assertRounds(value: number | undefined): number {
  if (value === undefined) return Number.POSITIVE_INFINITY;
  if (value === Number.POSITIVE_INFINITY) return value;
  if (!Number.isSafeInteger(value) || value < 1) {
    fail("invalid-input", `maxRounds 必须是正整数或 Infinity：${String(value)}`, { field: "maxRounds" });
  }
  return value;
}

/** 保留的轮次记录上限。它只服务「刚才发生了什么」这类观察，不是审计日志。 */
export const MAX_KEPT_ROUNDS = 200;

/** 连续失败时的退避上限。有它才能既快速恢复又不把控制面打爆。 */
export const MAX_ERROR_BACKOFF_MS = 60_000;

function pushBounded<T>(list: T[], entry: T): void {
  list.push(entry);
  if (list.length > MAX_KEPT_ROUNDS) list.shift();
}

export interface NormalisedLoopConfig {
  workerId: string;
  instances: readonly string[];
  renewEveryMs: number;
  cancelPollMs: number;
  idleBackoffMs: number;
  probeIntervalMs: number;
  runConcurrency: number;
  probeConcurrency: number;
  maxRounds: number;
  probes: boolean;
  integrations: boolean;
}

export function normaliseLoopConfig(raw: LoopConfig): NormalisedLoopConfig {
  if (typeof raw !== "object" || raw === null) fail("invalid-input", "config 必须是对象");
  const workerId = typeof raw.workerId === "string" ? raw.workerId.trim() : "";
  if (workerId === "" || workerId.length > MAX_WORKER_ID_LENGTH) {
    fail("invalid-input", "workerId 不能为空", { field: "workerId" });
  }
  if (!Array.isArray(raw.instances)) fail("invalid-input", "instances 必须是数组", { field: "instances" });
  const instances = raw.instances.map((entry) => String(entry).trim()).filter((entry) => entry !== "");
  if (instances.length === 0) {
    // 「一个实例都不跑」和「配置写错了」在日志里长得一样，所以这里直接拒。
    fail("invalid-input", "instances 不能为空：没有实例就永远领不到运行", { field: "instances" });
  }
  if (instances.length > MAX_INSTANCES) {
    fail("invalid-input", `instances 最多 ${MAX_INSTANCES} 个`, { field: "instances", count: instances.length });
  }

  const renewEveryMs = assertTimer(raw.renewEveryMs ?? DEFAULT_RENEW_EVERY_MS, "renewEveryMs");
  const cancelPollMs = assertTimer(raw.cancelPollMs ?? DEFAULT_CANCEL_POLL_MS, "cancelPollMs");

  return {
    workerId,
    instances: Object.freeze([...instances]),
    renewEveryMs,
    cancelPollMs,
    idleBackoffMs: assertTimer(raw.idleBackoffMs ?? DEFAULT_IDLE_BACKOFF_MS, "idleBackoffMs"),
    probeIntervalMs: assertTimer(raw.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS, "probeIntervalMs"),
    runConcurrency: assertCount(raw.runConcurrency ?? DEFAULT_RUN_CONCURRENCY, "runConcurrency", 8),
    probeConcurrency: assertCount(raw.probeConcurrency ?? DEFAULT_PROBE_CONCURRENCY, "probeConcurrency", 16),
    maxRounds: assertRounds(raw.maxRounds),
    probes: raw.probes !== false,
    integrations: raw.integrations !== false,
  };
}

export function assertClaimedRun(raw: ClaimedRun): ClaimedRun {
  if (typeof raw !== "object" || raw === null) fail("invalid-input", "claim 必须是对象");
  if (typeof raw.runId !== "string" || !RUN_ID_PATTERN.test(raw.runId)) {
    fail("invalid-input", `runId 不合法：${String(raw.runId).slice(0, 80)}`, { field: "runId" });
  }
  if (!Number.isSafeInteger(raw.attempt) || raw.attempt < 1) {
    fail("invalid-input", "attempt 必须是正整数", { field: "attempt" });
  }
  const fence = typeof raw.fence === "number" ? raw.fence : Number(raw.fence);
  if (!Number.isSafeInteger(fence) || fence < 1) {
    fail("invalid-input", `fence 必须是正整数：${String(raw.fence)}`, { field: "fence" });
  }
  if (!(SHA40.test(raw.baseSha) || SHA64.test(raw.baseSha))) {
    fail("invalid-input", `baseSha 必须是 40 或 64 位十六进制`, { field: "baseSha" });
  }
  if (typeof raw.prompt !== "string" || raw.prompt.trim() === "") {
    fail("invalid-input", "prompt 不能为空", { field: "prompt" });
  }
  const orderTypes: readonly string[] = ["design", "development", "test", "acceptance"];
  if (!orderTypes.includes(raw.orderType)) {
    fail("invalid-input", `orderType 不认识：${String(raw.orderType)}`, { field: "orderType" });
  }
  if (typeof raw.workingDirectory !== "string" || raw.workingDirectory.trim() === "") {
    fail("invalid-input", "workingDirectory 不能为空", { field: "workingDirectory" });
  }
  if (typeof raw.runDirectory !== "string" || raw.runDirectory.trim() === "") {
    fail("invalid-input", "runDirectory 不能为空", { field: "runDirectory" });
  }
  const leaseUntil = Date.parse(raw.leaseUntil);
  if (!Number.isFinite(leaseUntil)) {
    fail("invalid-input", `leaseUntil 不是时刻：${String(raw.leaseUntil)}`, { field: "leaseUntil" });
  }
  return { ...raw, fence: String(fence) };
}

/** 租约还剩多久。已过期返回负数——调用方据此判断「已经不能写了」。 */
export function leaseRemainingMs(claim: ClaimedRun, at: Date): number {
  return Date.parse(claim.leaseUntil) - at.getTime();
}

/* ------------------------------------------------------------------ */
/* 续租时间线                                                          */
/* ------------------------------------------------------------------ */

export interface LeaseWatchOptions {
  claim: ClaimedRun;
  lease: LeasePort;
  renewEveryMs: number;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  /** 续租成功一次的观察。 */
  onRenew?: (reply: RenewReply, at: Date) => void;
  /** 租约丢失只通知一次。 */
  onLost?: (reason: string) => void;
  /** 控制面要求停止（不是丢失）。 */
  onStopping?: (reason: string) => void;
  /**
   * 续租上限。只给测试用：没有它，一个立即 resolve 的假 sleep 会转不停。
   * 生产用默认的 `Infinity`。
   */
  maxRenewals?: number;
}

/**
 * 启动后台续租。
 *
 * 循环体只有三件事：等、续、判。判断的三条边界是这一段的全部：
 *
 *  - 抛错不算丢租约，只算一次失败；连续失败累积到安全余量以内才算丢。
 *    一次网络抖动就把运行判死，比丢租约本身更糟。
 *  - `remainingMs` 掉到安全余量以下就算丢——不管 `renewed` 说什么。
 *  - 停止之后不再续。`stop()` 返回的 promise 在后台任务真的退出之后才 resolve，
 *    这样「先停续租再回写」这句话才有意义。
 */
export function startLeaseWatch(options: LeaseWatchOptions): LeaseWatch {
  const { claim, lease, renewEveryMs, now, sleep } = options;
  const maxRenewals = options.maxRenewals ?? Number.POSITIVE_INFINITY;
  const state: LeaseWatchState = {
    lastRenewedAt: null,
    leaseUntil: new Date(Date.parse(claim.leaseUntil)),
    renewals: 0,
    failures: 0,
    lost: false,
    lostReason: null,
    stopping: false,
    stopped: false,
  };

  let halt = false;

  const markLost = (reason: string): void => {
    if (state.lost) return;
    state.lost = true;
    state.lostReason = reason;
    options.onLost?.(reason);
  };

  // `maxRenewals` 数的是**尝试次数**，不是成功次数。按成功数限次会让一次
  // 抖动把上限顺延一格，而调用方写这个数是想说「最多试几下」。
  let attempts = 0;

  const done = (async () => {
    while (!halt && attempts < maxRenewals) {
      attempts += 1;
      await sleep(renewEveryMs);
      if (halt) break;
      if (state.lost) break;
      try {
        const reply = await lease.renew({
          runId: claim.runId,
          workerId: claim.workerId,
          fence: claim.fence,
          // 首期只做 heartbeat：`start` 的那一次已经由领取时用掉了，
          // 而 `stop` 由收尾路径负责，续租时间线不替它决定。
          scope: "heartbeat",
        });
        state.renewals += 1;
        state.failures = 0;
        state.lastRenewedAt = now();
        if (Number.isFinite(reply.remainingMs)) {
          state.leaseUntil = new Date(state.lastRenewedAt.getTime() + reply.remainingMs);
        }
        if (reply.stopping) {
          if (!state.stopping) {
            state.stopping = true;
            options.onStopping?.("control-plane-stopping");
          }
        }
        if ((TERMINAL_RUN_STATES as readonly string[]).includes(reply.state)) {
          // 运行已经终结：再续也没有对象了，而且此后的回写都会被拒。
          markLost(`run-terminal:${reply.state}`);
          break;
        }
        if (reply.remainingMs <= LEASE_SAFETY_MARGIN_MS) {
          markLost(`lease-expiring:${reply.remainingMs}`);
          break;
        }
        options.onRenew?.(reply, state.lastRenewedAt);
      } catch (error) {
        state.failures += 1;
        const reason = (error as { reason?: string }).reason ?? "transport-failed";
        if ((FATAL_WRITE_REASONS as readonly string[]).includes(reason)) {
          // 控制面明确说「这份凭据不对」：不是网络抖动，重试没有意义。
          markLost(reason);
          break;
        }
        // 攒够一个续租周期的失败量就认输：下一次尝试已经赶不上到期时刻了。
        if (state.failures >= 2) markLost(`renew-failed:${reason}`);
      }
    }
    state.stopped = true;
  })();

  const settled = done.catch(() => undefined);

  return {
    state,
    finished: settled,
    async stop(): Promise<void> {
      halt = true;
      await settled;
    },
  };
}

/* ------------------------------------------------------------------ */
/* 回写队列                                                            */
/* ------------------------------------------------------------------ */

export function outboxKey(entry: Pick<OutboxEntry, "kind" | "claim" | "intentId">): string {
  if (entry.kind === "receipt") return `receipt:${entry.intentId ?? "?"}`;
  const claim = entry.claim;
  return `${entry.kind}:${claim?.runId ?? "?"}:${claim?.attempt ?? 0}:${claim?.fence ?? 0}`;
}

/**
 * 把一条回写塞进队。同一件事（同一把 key）重复排队只留一条**还没死**的，
 * 否则一次重连会把同一个结单排三遍。
 */
export function enqueueOutbox(outbox: OutboxEntry[], entry: Omit<OutboxEntry, "key" | "attempts" | "lastReason" | "dead">): OutboxEntry[] {
  const key = outboxKey(entry);
  if (outbox.some((existing) => existing.key === key && !existing.dead)) return outbox;
  if (outbox.length >= OUTBOX_MAX) {
    fail("outbox-full", `回写队列已满（${OUTBOX_MAX} 条），有东西一直送不到`, { queued: outbox.length });
  }
  outbox.push({ ...entry, key, attempts: 0, lastReason: null, dead: false });
  return outbox;
}

/** 重放队头。成功出队，可重试的留在原地，致命的进 dead。 */
export async function replayOutbox(
  outbox: OutboxEntry[],
  ports: Pick<RunLoopPorts, "finish" | "integrations" | "claims">,
): Promise<{ replayed: number; dead: number; remaining: number }> {
  let replayed = 0;
  let deadCount = 0;

  while (outbox.length > 0) {
    const head = outbox[0];
    if (head === undefined) break;
    if (head.dead) {
      // 死信不该堵在队头。
      outbox.splice(0, 1);
      continue;
    }
    head.attempts += 1;
    try {
      await performOutboxEntry(head, ports);
      outbox.splice(0, 1);
      replayed += 1;
    } catch (error) {
      const reason = (error as { reason?: string }).reason ?? "transport-failed";
      head.lastReason = reason;
      if (classifyWriteFailure(reason) === "dead" || head.attempts >= OUTBOX_MAX_ATTEMPTS) {
        head.dead = true;
        outbox.splice(0, 1);
        deadCount += 1;
        continue;
      }
      // 可重试：**停在这里**，后面的也不发。顺序是语义的一部分。
      break;
    }
  }

  return { replayed, dead: deadCount, remaining: outbox.filter((entry) => !entry.dead).length };
}

async function performOutboxEntry(
  entry: OutboxEntry,
  ports: Pick<RunLoopPorts, "finish" | "integrations" | "claims">,
): Promise<void> {
  if (entry.kind === "finish") {
    if (entry.claim === undefined || entry.body === undefined) {
      throw Object.assign(new Error("回写条目缺少 claim 或 body"), { reason: "invalid-input" });
    }
    await ports.finish.submit(entry.claim, entry.body);
    return;
  }
  if (entry.kind === "release") {
    if (entry.claim === undefined) {
      throw Object.assign(new Error("回写条目缺少 claim"), { reason: "invalid-input" });
    }
    if (ports.claims.release === undefined) return;
    await ports.claims.release({
      runId: entry.claim.runId,
      workerId: entry.claim.workerId,
      fence: entry.claim.fence,
      reason: entry.releaseReason ?? "released",
    });
    return;
  }
  if (ports.integrations === undefined) return;
  if (entry.intentId === undefined || entry.receiptBody === undefined || entry.claim === undefined) {
    throw Object.assign(new Error("回执条目缺少 intentId 或 body"), { reason: "invalid-input" });
  }
  await ports.integrations.receipt({
    intentId: entry.intentId,
    workerId: entry.claim.workerId,
    status: entry.receiptBody.status,
    observedSha: entry.receiptBody.observedSha,
    detail: entry.receiptBody.detail,
  });
}

/* ------------------------------------------------------------------ */
/* 单轮                                                                */
/* ------------------------------------------------------------------ */

interface RoundContext {
  config: NormalisedLoopConfig;
  ports: RunLoopPorts;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
}

/**
 * 跑完一条已领取的运行：起续租 → 起取消轮询 → 执行 → 停定时器 → 收尾。
 *
 * 这里的 `try / finally` 不是礼节，是**唯一**保证「任何退出路径都停掉后台
 * 定时器」的地方：执行抛错、取消先到、收尾失败，三条路都从这里出去。
 */
async function runClaim(ctx: RoundContext, claim: ClaimedRun): Promise<RoundResult> {
  const { config, ports, now, sleep } = ctx;
  const at = now();

  let cancelled = false;
  let cancelReason: string | null = null;
  let cancelRequested = false;

  const watch = startLeaseWatch({
    claim,
    lease: ports.lease,
    renewEveryMs: config.renewEveryMs,
    now,
    sleep,
    onStopping: () => {
      // 控制面要求停止与取消是同一件事的两条来源，按取消处理。
      cancelled = true;
      cancelReason = cancelReason ?? "control-plane-stopping";
    },
    onLost: () => {
      // 丢了租约就没有资格再下令让原生停下——那条命令会带着过期 fence
      // 打到控制面。所以这里只记状态，真正的收尾交给外层的 leaseLost 分支。
    },
  });

  let stopPoll = false;
  /**
   * 「已经下令停过」的凭证。
   *
   * 下令停下的地方有两个（取消轮询、控制面说 stopping），而原生会话只能
   * 被要求停一次——第二次 `stop` 在真机器上要么是无效调用、要么会把正在
   * 收尾的容器再踢一脚。所以两条来源共用一个 promise。
   */
  let cancelIssued: Promise<void> | null = null;
  const issueCancel = (reason: string): Promise<void> => {
    if (cancelIssued === null) {
      cancelRequested = true;
      cancelReason = cancelReason ?? reason;
      cancelIssued = ports.execute.cancel(claim, reason).catch(() => undefined);
    }
    return cancelIssued;
  };

  const poller = (async () => {
    while (!stopPoll) {
      await sleep(config.cancelPollMs);
      if (stopPoll || cancelled) break;
      if (watch.state.lost) break;
      try {
        const signal = await ports.cancel.check({
          runId: claim.runId,
          workerId: claim.workerId,
          fence: claim.fence,
        });
        if (signal.cancelled) {
          cancelled = true;
          cancelReason = signal.reason ?? "cancelled";
          // **看见就下令**，不等执行那一支醒过来。让取消命令排在一次
          // 「等下一个周期」之后，用户按下停止到容器真的停下就多了一段
          // 谁也没在计时的空白。
          await issueCancel(cancelReason);
          break;
        }
      } catch {
        // 取消查询失败不该让运行停下：下一轮再问。
      }
    }
  })();

  let native: NativeOutcomeLite | null = null;
  let executeError: unknown = null;

  try {
    // 只等 `start` 自己返回。取消是**别人**的事：轮询看见取消就下令停，
    // 原生随后自己结束。这里再套一层 `Promise.race` 只会制造第二个
    // 观察者，而两个观察者对「谁先看见」的答案并不一致。
    native = await ports.execute.start(claim, {
      control: { cancelled: () => cancelled },
    });
  } catch (error) {
    executeError = error;
  } finally {
    // 任何退出路径：先停轮询，再停续租，**停完之后**才允许往控制面写。
    stopPoll = true;
    await poller.catch(() => undefined);
    await watch.stop();
  }

  const leaseLost = watch.state.lost;
  const wasCancelled = cancelRequested || cancelled;

  if (executeError !== null) {
    if (leaseLost) {
      // 凭据已经不对了：什么都不写。
      return {
        lane: "runs",
        action: "abandoned",
        runId: claim.runId,
        instanceId: claim.instanceId,
        outcome: null,
        failure: "lease-lost",
        detail: watch.state.lostReason,
        replayed: 0,
        queued: 0,
        at,
      };
    }
    return {
      lane: "runs",
      action: "ran",
      runId: claim.runId,
      instanceId: claim.instanceId,
      outcome: "failed",
      failure: "execute-failed",
      detail: (executeError as Error).message.slice(0, 500),
      replayed: 0,
      queued: 0,
      at,
    };
  }

  if (native === null) {
    // 理论上不可达（start 要么给结果要么抛），但一行防御比一个 `!` 便宜。
    fail("execute-failed", "执行既没有结果也没有错误", { runId: claim.runId });
  }

  if (leaseLost) {
    return {
      lane: "runs",
      action: "abandoned",
      runId: claim.runId,
      instanceId: claim.instanceId,
      outcome: native.outcome,
      failure: "lease-lost",
      detail: watch.state.lostReason,
      replayed: 0,
      queued: 0,
      at,
    };
  }

  const job: JobStateLite =
    ports.jobs === undefined
      ? { status: native.outcome === "ended" ? "exited" : "unknown", exitCode: native.exitCode, source: "loop-assumed" }
      : await ports.jobs().catch(() => ({
          status: "unknown" as const,
          exitCode: null,
          source: "unobserved",
        }));

  const body: FinishBody = {
    outcome: finishOutcome(native, wasCancelled),
    summary: finishSummary(native, wasCancelled, cancelReason),
    native,
    job,
    cancelled: wasCancelled,
  };

  try {
    const reply = await ports.finish.submit(claim, body);
    return {
      lane: "runs",
      action: wasCancelled ? "cancelled" : "ran",
      runId: claim.runId,
      instanceId: claim.instanceId,
      outcome: reply.state,
      failure: null,
      detail: reply.replayed ? "replayed" : null,
      replayed: 0,
      queued: 0,
      at,
    };
  } catch (error) {
    const reason = (error as { reason?: string }).reason ?? "transport-failed";
    if (classifyWriteFailure(reason) === "dead") {
      // 送不到的结单不该反复撞墙：留一条失败的轮次结果，由运维处理。
      return {
        lane: "runs",
        action: wasCancelled ? "cancelled" : "ran",
        runId: claim.runId,
        instanceId: claim.instanceId,
        outcome: null,
        failure: "finish-failed",
        detail: reason,
        replayed: 0,
        queued: 0,
        at,
      };
    }
    throw Object.assign(new Error(`结单回写可重试失败：${reason}`), { reason, claim, body });
  }
}

/** 原生终局 + 取消意图 → 结单结论。取消优先：它说的是「这次不算数」。 */
export function finishOutcome(native: NativeOutcomeLite, cancelled: boolean): FinishBody["outcome"] {
  if (cancelled) return "blocked";
  if (native.outcome !== "ended") return "failed";
  if (native.stopReason === "completed") return "completed";
  if (native.stopReason === "failed" || native.stopReason === "refused") return "failed";
  // `canceled` / `interrupted` / `unknown`：原生自己也没说清楚。
  return "blocked";
}

export function finishSummary(native: NativeOutcomeLite, cancelled: boolean, cancelReason: string | null): string {
  if (cancelled) return `运行被取消（${cancelReason ?? "未说明"}），原生终局 ${native.outcome}。`.slice(0, 500);
  if (native.outcome === "timed-out") return "等待原生结束时超时，退出码可能不足以判断结果。";
  if (native.outcome === "failed") return `原生态失败：${(native.error ?? "没有给出原因").slice(0, 400)}`;
  if (native.stopReason === "completed") return "原生报告完成。";
  return `原生结束，停止原因 ${native.stopReason ?? "未给出"}。`;
}

/* ------------------------------------------------------------------ */
/* 分道                                                                */
/* ------------------------------------------------------------------ */

async function pollIntegrations(ctx: RoundContext, stats: LoopStats): Promise<RoundResult | null> {
  const ports = ctx.ports.integrations;
  if (ports === undefined) return null;
  const at = ctx.now();
  const claim = await ports.claim({ workerId: ctx.config.workerId, instances: ctx.config.instances });
  if (claim === null) return null;
  stats.integrations += 1;
  try {
    const result = await ports.run(claim);
    await ports.receipt({
      intentId: claim.intentId,
      workerId: ctx.config.workerId,
      status: result.status,
      observedSha: result.observedSha,
      detail: result.detail,
    });
    return {
      lane: "integrations",
      action: "ran",
      runId: claim.intentId,
      instanceId: null,
      outcome: result.status,
      failure: null,
      detail: result.detail,
      replayed: 0,
      queued: 0,
      at,
    };
  } catch (error) {
    return {
      lane: "integrations",
      action: "ran",
      runId: claim.intentId,
      instanceId: null,
      outcome: null,
      failure: "integration-failed",
      detail: (error as Error).message.slice(0, 500),
      replayed: 0,
      queued: 0,
      at,
    };
  }
}

/**
 * 探测分道。它的 workerId 带后缀，**不是**运行的 workerId：
 * 控制面据此把两类负载分开计费、分开限额。
 */
async function pollProbes(ctx: RoundContext, stats: LoopStats): Promise<RoundResult | null> {
  const ports = ctx.ports.probes;
  if (ports === undefined) return null;
  const at = ctx.now();
  const workerId = `${ctx.config.workerId}${PROBE_LANE_SUFFIX}`;

  const jobs: Promise<RoundResult | null>[] = [];
  for (let slot = 0; slot < ctx.config.probeConcurrency; slot += 1) {
    const claim = await ports.claim({ workerId, instances: ctx.config.instances });
    if (claim === null) break;
    stats.probes += 1;
    jobs.push(
      (async (): Promise<RoundResult> => {
        try {
          const result = await ports.run(claim);
          await ports.report({ probeId: claim.probeId, workerId, status: result.status, reasonCode: result.reasonCode });
          return {
            lane: "probes",
            action: "ran",
            runId: claim.probeId,
            instanceId: claim.instanceId,
            outcome: result.status,
            failure: null,
            detail: result.reasonCode,
            replayed: 0,
            queued: 0,
            at,
          };
        } catch (error) {
          return {
            lane: "probes",
            action: "ran",
            runId: claim.probeId,
            instanceId: claim.instanceId,
            outcome: null,
            failure: "probe-failed",
            detail: (error as Error).message.slice(0, 500),
            replayed: 0,
            queued: 0,
            at,
          };
        }
      })(),
    );
  }

  if (jobs.length === 0) return null;
  const settled = await Promise.all(jobs);
  return settled[0] ?? null;
}

/* ------------------------------------------------------------------ */
/* 主循环                                                              */
/* ------------------------------------------------------------------ */

export interface LoopHandle {
  /** 让循环在**当前这一轮**之后停下。已领取的运行仍会被完整收尾。 */
  stop(): void;
  readonly stopped: boolean;
}

/**
 * 跑一轮：先重放队头，再领一条运行。
 *
 * 顺序不能反。上一轮没送出去的结单如果排在新运行后面，控制面会先看到
 * 「第二条运行开始」再看到「第一条运行结束」。
 */
export async function runOnce(ctx: RoundContext, outbox: OutboxEntry[], stats: LoopStats, handle?: LoopHandle): Promise<RoundResult> {
  const at = ctx.now();

  let replayed = 0;
  if (outbox.length > 0) {
    const outcome = await replayOutbox(outbox, ctx.ports);
    replayed = outcome.replayed;
    stats.replayed += outcome.replayed;
    stats.dead += outcome.dead;
  }

  if (handle?.stopped === true) {
    return {
      lane: "runs",
      action: "skipped",
      runId: null,
      instanceId: null,
      outcome: null,
      failure: "stopped",
      detail: "循环已请求停止",
      replayed,
      queued: 0,
      at,
    };
  }

  const claimed = await ctx.ports.claims.poll({
    workerId: ctx.config.workerId,
    instances: ctx.config.instances,
  });

  if (claimed === null) {
    stats.idle += 1;
    return {
      lane: "runs",
      action: "idle",
      runId: null,
      instanceId: null,
      outcome: null,
      failure: null,
      detail: null,
      replayed,
      queued: 0,
      at,
    };
  }

  const claim = assertClaimedRun(claimed);
  stats.claimed += 1;

  try {
    const result = await runClaim(ctx, claim);
    if (result.action === "abandoned") stats.abandoned += 1;
    else if (result.action === "cancelled") stats.cancelled += 1;
    else stats.finished += 1;
    return { ...result, replayed, queued: 0 };
  } catch (error) {
    // 只有「可重试的结单失败」会带着 claim 与 body 出来：排队，下一轮重发。
    const carrier = error as { reason?: string; claim?: ClaimedRun; body?: FinishBody };
    if (carrier.claim !== undefined && carrier.body !== undefined) {
      enqueueOutbox(outbox, { kind: "finish", claim: carrier.claim, body: carrier.body });
      stats.queued += 1;
      return {
        lane: "runs",
        action: "ran",
        runId: claim.runId,
        instanceId: claim.instanceId,
        outcome: null,
        failure: "finish-failed",
        detail: carrier.reason ?? "transport-failed",
        replayed,
        queued: 1,
        at,
      };
    }
    throw error;
  }
}

/**
 * 主循环。一直转到 `handle.stop()`、`maxRounds` 用完，或者队列空着并且
 * 配置了 `oneShot`（测试用）为止。
 *
 * 每一轮都会先看停止标志：停止请求发生在轮次中间时，当前这一轮**仍会
 * 完整收尾**——半途扔下一条正在跑的运行，比多转一轮糟得多。
 */
export async function runLoop(
  config: LoopConfig,
  ports: RunLoopPorts,
  options: { handle?: LoopHandle; outbox?: OutboxEntry[]; stats?: LoopStats; oneShot?: boolean } = {},
): Promise<{ stats: LoopStats; outbox: OutboxEntry[]; rounds: RoundResult[] }> {
  const normalised = normaliseLoopConfig(config);
  const now = ports.now ?? (() => new Date());
  const sleep = ports.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const ctx: RoundContext = { config: normalised, ports, now, sleep };
  const outbox = options.outbox ?? [];
  const stats = options.stats ?? emptyStats();
  const rounds: RoundResult[] = [];

  if (ports.reconcile !== undefined) {
    const pending = await ports.reconcile.pending({ workerId: normalised.workerId }).catch(() => []);
    if (pending.length > 0) {
      rounds.push({
        lane: "runs",
        action: "reconciled",
        runId: null,
        instanceId: null,
        outcome: null,
        failure: null,
        detail: `未完成 ${pending.length} 条`,
        replayed: 0,
        queued: 0,
        at: now(),
      });
    }
  }

  let lastProbeAt = 0;

  let backoff = normalised.idleBackoffMs;
  for (let round = 0; round < normalised.maxRounds; round += 1) {
    if (options.handle?.stopped === true) {
      stats.stopped = true;
      break;
    }

    // 控制面不可达不是崩溃。`main.ts` 的契约写得很清楚：500、超时、重启都按
    // 退避重试。但这里此前没有任何 try/catch，一次 `TransportError` 就会穿透
    // 整个循环，进程以退出码 1 结束，内存里的 outbox（还没送出去的结单）全丢。
    let result: RoundResult;
    try {
      result = await runOnce(ctx, outbox, stats, options.handle);
    } catch (error) {
      // 只保留最近若干轮：这个数组是给调用方看「刚才发生了几件事」的，
      // 没人会读一万条。无限累积会让长期运行的进程慢慢吃光内存。
      // 记成一条 `skipped`：这一轮确实什么都没做成，但进程没有停止。
      // `failure` 带上原因，运维能从日志里看出是控制面不可达还是别的问题。
      pushBounded(rounds, {
        lane: "runs",
        action: "skipped",
        runId: null,
        instanceId: null,
        outcome: null,
        failure: error instanceof RunLoopError ? error.reason : "claim-failed",
        detail: error instanceof Error ? error.message : String(error),
        replayed: 0,
        queued: 0,
        at: now(),
      });
      stats.rounds += 1;
      backoff = Math.min(backoff * 2, MAX_ERROR_BACKOFF_MS);
      await sleep(backoff);
      continue;
    }
    // 成功一轮就把退避收回去；连续失败才会累加。
    backoff = normalised.idleBackoffMs;
    pushBounded(rounds, result);
    stats.rounds += 1;

    if (result.action === "idle") {
      // 两条分道各判各的开关。写成「两个都开才跑」会让只配了探测的进程
      // 静默地一条探测都不发——配置里少写一个字段不该有这种后果。
      if (normalised.integrations) {
        const integrationResult = await pollIntegrations(ctx, stats);
        if (integrationResult !== null) pushBounded(rounds, integrationResult);
      }
      // `probes` 已经被 `normaliseLoopConfig` 归一成布尔值（`raw.probes !== false`），
      // 所以这里只能判真假。写成 `!== undefined` 时它对 `false` 恒成立 ——
      // 关掉探测的配置依然在发探测。
      if (normalised.probes && now().getTime() - lastProbeAt >= normalised.probeIntervalMs) {
        lastProbeAt = now().getTime();
        const probeResult = await pollProbes(ctx, stats);
        if (probeResult !== null) pushBounded(rounds, probeResult);
      }
    }

    // 单轮模式的判断放在分道之后：一条「空闲」的轮次要先把代跑的分道走完，
    // 否则一次一调的进程永远发不出探测和集成回执。
    if (options.oneShot === true) break;

    if (result.action === "idle") {
      await sleep(normalised.idleBackoffMs);
    }
  }

  return { stats, outbox, rounds };
}

function emptyStats(): LoopStats {
  return {
    rounds: 0,
    claimed: 0,
    finished: 0,
    cancelled: 0,
    abandoned: 0,
    idle: 0,
    probes: 0,
    integrations: 0,
    replayed: 0,
    queued: 0,
    dead: 0,
    stopped: false,
  };
}

/** 一次可读的轮次描述。用来打日志，不参与判断。 */
export function describeRound(result: RoundResult): string {
  const where = result.lane === "runs" ? result.runId ?? "—" : `${result.lane}:${result.runId ?? "—"}`;
  if (result.failure !== null) return `${where} ${result.action}（${result.failure}：${result.detail ?? ""}）`;
  return `${where} ${result.action}${result.outcome === null ? "" : ` → ${result.outcome}`}`;
}
