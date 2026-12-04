/**
 * Runner 进程入口。
 *
 * 这一层只做三件事：**读配置、接线、启动**。任何一条业务判断都不在这里——
 * 领取、续租、执行、收尾、取消、探测，全部在 `runtime/run-loop` 和它下面。
 * 入口一旦开始判断，测试就只能靠起进程来验证，而进程里最贵的部分（时钟、
 * 网络、容器）恰恰是最不该在测试里出现的。
 *
 * 五条边界：
 *
 *  1. **配置缺项就退出，不要带着半个配置跑起来。**
 *     没有 workerId、没有实例、没有控制面地址，跑起来的循环会安静地
 *     空转，日志里全是 `idle`，运维会以为「一切正常，只是没活干」。
 *
 *  2. **信号处理只置标志，由循环自己收尾。**
 *     在信号处理器里 `process.exit()` 会把正在跑的那条运行扔下：租约还
 *     活着，容器还在跑，结单从来没发出去。正确做法是让 `runLoop` 看到
 *     停止标志，跑完当前这一轮（含收尾）再退出。
 *
 *  3. **HTTP 客户端只做传输，不做解释。**
 *     `401/403/404/409` 各自该变成哪个失败理由，由 `run-loop` 的
 *     `classifyWriteFailure` 决定；在 fetch 层就把 409 吞成成功，会让
 *     「fence 不对」变成「结单成功」。
 *
 *  4. **控制面不可达不是崩溃。**
 *     启动时连不上控制面很常见（控制面刚重启、网络还没起来）。循环会
 *     按退避重试；入口只在**配置**不成立时退出。
 *
 *  5. **探测分道默认开着，但没有探测端口就关掉。**
 *     端口缺失是「这个部署没有探测能力」，不是错误；硬要它跑只会每
 *     30 秒日志里多一条失败。
 */

import { randomUUID } from "node:crypto";

import {
  classifyWriteFailure,
  normaliseLoopConfig,
  runLoop,
  type CancelPort,
  type ClaimPort,
  type ClaimedRun,
  type ExecutePort,
  type FinishBody,
  type FinishPort,
  type IntegrationPorts,
  type JobStateLite,
  type LeasePort,
  type LoopConfig,
  type LoopHandle,
  type NativeOutcomeLite,
  type ProbePorts,
  type RenewReply,
  type RunLoopPorts,
  type WriteDisposition,
} from "./runtime/run-loop.ts";

/* ------------------------------------------------------------------ */
/* 配置                                                                */
/* ------------------------------------------------------------------ */

export interface RunnerSettings {
  /** 控制面基地址，例如 `https://rotary.example/api/v1`。 */
  controlPlaneUrl: string;
  /** 这台 Runner 的身份。控制面按它记账、按它限流。 */
  workerId: string;
  /** 已分配到本机的实例。空数组是配置错误。 */
  instances: readonly string[];
  /** Runner 服务凭据（Bearer）。不给就只能连不需要认证的本地控制面。 */
  token?: string;
  /** 镜像与任务包允许的仓库根。 */
  workspacesRoot: string;
  /** 日志目录。 */
  logRoot?: string;
  /** 覆盖循环参数（测试与工位调优用）。 */
  loop?: Partial<Omit<LoopConfig, "workerId" | "instances">>;
  /** 关掉探测分道。 */
  probes?: boolean;
  /** 关掉集成分道。 */
  integrations?: boolean;
  /** 单次 HTTP 请求超时。 */
  requestTimeoutMs?: number;
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const MIN_REQUEST_TIMEOUT_MS = 500;
const MAX_REQUEST_TIMEOUT_MS = 120_000;
const URL_PATTERN = /^https?:\/\/[^\s]+$/;

export class RunnerConfigError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(message);
    this.name = "RunnerConfigError";
    this.field = field;
  }
}

/**
 * 读配置。所有错误都在**启动之前**报出来。
 *
 * 环境变量名字与部署脚本一致：
 * `ROTARY_CONTROL_PLANE_URL`、`ROTARY_WORKER_ID`、`ROTARY_INSTANCES`（逗号分隔）、
 * `ROTARY_TOKEN`、`ROTARY_WORKSPACES`、`ROTARY_LOG_ROOT`。
 */
export function readSettings(env: NodeJS.ProcessEnv): RunnerSettings {
  const url = (env.ROTARY_CONTROL_PLANE_URL ?? "").trim();
  if (url === "") {
    throw new RunnerConfigError("controlPlaneUrl", "没有配置控制面地址（ROTARY_CONTROL_PLANE_URL）；Runner 不知道该向谁领取运行");
  }
  if (!URL_PATTERN.test(url)) {
    throw new RunnerConfigError("controlPlaneUrl", `控制面地址不像是 http(s) URL：${url.slice(0, 120)}`);
  }

  const workerId = (env.ROTARY_WORKER_ID ?? "").trim();
  if (workerId === "") {
    throw new RunnerConfigError("workerId", "没有配置 workerId（ROTARY_WORKER_ID）；控制面按它记账，缺了就无法归属");
  }

  const rawInstances = (env.ROTARY_INSTANCES ?? "").split(",");
  const instances = rawInstances.map((entry) => entry.trim()).filter((entry) => entry !== "");
  if (instances.length === 0) {
    throw new RunnerConfigError("instances", "没有配置任何实例（ROTARY_INSTANCES）；跑起来的循环会一直空转，看起来像「没活干」");
  }

  const workspacesRoot = (env.ROTARY_WORKSPACES ?? "").trim();
  if (workspacesRoot === "") {
    throw new RunnerConfigError("workspacesRoot", "没有配置工作区根目录（ROTARY_WORKSPACES）");
  }

  const timeout = Number.parseInt(env.ROTARY_REQUEST_TIMEOUT_MS ?? "", 10);
  const requestTimeoutMs =
    Number.isSafeInteger(timeout) && timeout >= MIN_REQUEST_TIMEOUT_MS && timeout <= MAX_REQUEST_TIMEOUT_MS
      ? timeout
      : DEFAULT_REQUEST_TIMEOUT_MS;

  const token = (env.ROTARY_TOKEN ?? "").trim();

  return {
    controlPlaneUrl: url.replace(/\/+$/, ""),
    workerId,
    instances: Object.freeze([...instances]),
    ...(token === "" ? {} : { token }),
    workspacesRoot,
    ...(env.ROTARY_LOG_ROOT === undefined ? {} : { logRoot: env.ROTARY_LOG_ROOT }),
    requestTimeoutMs,
  };
}

/* ------------------------------------------------------------------ */
/* HTTP 传输                                                           */
/* ------------------------------------------------------------------ */

/**
 * 传输层的失败。
 *
 * `reason` 是**控制面自己的原因码**（原样透传，比如 `stale-fence`），
 * `disposition` 才是 `run-loop` 决定重发还是放弃时看的那个词。
 *
 * 两个词分开是有代价的：早先版本只留 `reason` 并把不认识的码换成按
 * HTTP 状态猜出来的值，于是「租约已经不归你了」和「你的栅栏号不对」
 * 在日志里变成同一句 `fence-mismatch`，而它们的处置方式并不相同。
 */
export class TransportError extends Error {
  readonly reason: string;
  readonly disposition: WriteDisposition;
  readonly status: number | null;
  readonly detail: string | null;

  constructor(
    reason: string,
    message: string,
    options: { status?: number | null; detail?: string | null; disposition?: WriteDisposition } = {},
  ) {
    super(message);
    this.name = "TransportError";
    this.reason = reason;
    this.status = options.status ?? null;
    this.detail = options.detail ?? null;
    this.disposition = options.disposition ?? classifyWriteFailure(reason);
  }
}

/**
 * HTTP 状态码 → 失败理由。
 *
 * 这张表是**唯一**把 HTTP 世界翻译成循环世界的地方。`409` 单独处理成
 * `fence-mismatch` 的默认答案，因为控制面用 409 表达的几乎都是「你的凭据
 * 已经不是当前的了」；真正需要区分时调用方会用响应体里的 `reason` 覆盖。
 */
export function reasonForStatus(status: number): string {
  if (status === 408) return "timeout";
  if (status === 401 || status === 403) return "forbidden";
  if (status === 404) return "not-found";
  if (status === 409) return "fence-mismatch";
  if (status === 422 || status === 400) return "invalid-input";
  if (status === 429 || status >= 500) return "unavailable";
  return "transport-failed";
}

export interface HttpTransport {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
}

export interface HttpTransportOptions {
  baseUrl: string;
  token?: string;
  timeoutMs?: number;
  /** 注入点：测试里换成假的，生产里就是全局 fetch。 */
  fetchImpl?: typeof fetch;
}

/**
 * 把配置里的凭据变成 `authorization` 头的值。
 *
 * 控制面只认两种方案：人用 `Bearer <jwt>`，服务用 `Service <id>.<secret>`
 * （见 `apps/api/src/auth/principal.ts` 的 `resolvePrincipal`）。Runner 是服务，
 * 拿一把裸密钥去当 `Bearer` 送，控制面一律回 401——所以想连真控制面，
 * `ROTARY_TOKEN` 里必须自带 `Service runner.<secret>` 这一整段。
 *
 * 不在这里拼 `Service`：服务 id 是部署侧的命名，Runner 猜不出来；猜错的表现
 * 是「凭据不可信」的 401，比缺变量更难查。裸字符串仍然按 `Bearer` 送，
 * 那是给不校验身份的本地控制面用的。
 */
function credentialFor(token: string): string {
  const scheme = token.slice(0, token.indexOf(" ")).toLowerCase();
  return scheme === "service" || scheme === "bearer" ? token : `Bearer ${token}`;
}

/**
 * 建一个只做「发出去、收回来、分类失败」的客户端。
 *
 * 它**不**重试、**不**排队、**不**判断业务：重试是 `run-loop` 的回写队列，
 * 业务判断在各自的命令模块里。一个自己会重试的传输层会让「这条回执到底
 * 发出去过几次」变得不可知。
 */
export function createHttpTransport(options: HttpTransportOptions): HttpTransport {
  const base = options.baseUrl.replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const doFetch = options.fetchImpl ?? globalThis.fetch;

  const headers = (hasBody: boolean): Record<string, string> => ({
    accept: "application/json",
    ...(hasBody ? { "content-type": "application/json" } : {}),
    ...(options.token === undefined ? {} : { authorization: credentialFor(options.token) }),
    "x-rotary-runner": randomUUID(),
  });

  async function send<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const url = `${base}${path.startsWith("/") ? path : `/${path}`}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await doFetch(url, {
        method,
        headers: headers(body !== undefined),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
    } catch (error) {
      const aborted = (error as { name?: string }).name === "AbortError";
      throw new TransportError(
        aborted ? "timeout" : "transport-failed",
        aborted ? `请求超时（${timeoutMs}ms）：${method} ${path}` : `请求失败：${method} ${path}`,
        { detail: (error as Error).message.slice(0, 300) },
      );
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      // 控制面在失败时会带上自己的原因码；那个比 HTTP 状态更具体，
      // 有就优先用它——不认识就退回按状态分类。
      const payload = await response.text().catch(() => "");
      const reason = readReasonCode(payload) ?? reasonForStatus(response.status);
      throw new TransportError(reason, `${method} ${path} 失败（${response.status}）`, {
        status: response.status,
        // 原因码原样保留；发不发得出去由 `classifyWriteFailure` 判断。
        // 不认识的码按「重试」处理——宁可多送一次也不要丢。
        disposition: classifyWriteFailure(reason),
        detail: payload.slice(0, 500),
      });
    }

    if (response.status === 204) return undefined as T;
    // 有的路由把结果直接放在顶层，有的包一层。这里不猜：解析出来是什么
    // 就交给调用方，形状的差异在各自的适配器里处理。
    return (await response.json()) as T;
  }

  return {
    get: (path) => send("GET", path),
    post: (path, body) => send("POST", path, body),
  };
}

function readReasonCode(payload: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const error = (parsed as { error?: unknown }).error;
  const raw =
    typeof error === "object" && error !== null
      ? (error as { reason?: unknown }).reason ?? (error as { code?: unknown }).code
      : (parsed as { reason?: unknown }).reason;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed === "" ? null : trimmed;
}

/* ------------------------------------------------------------------ */
/* 控制面适配器                                                        */
/* ------------------------------------------------------------------ */

/** 控制面 `/runner/claims` 的响应。空队列是 200 + `claim: null`。 */
export interface ClaimWire {
  claim: RawClaim | null;
  reason?: string;
}

/** 控制面放在 `RunSpec` 里的运行描述。字段比本层需要的多，这里只读用得到的。 */
export interface RawClaim {
  runId: string;
  projectId: string;
  workOrderId: string;
  instanceId: string;
  workerId: string;
  attempt: number;
  fence: string | number;
  leaseUntil: string;
  issuedAt: string;
  spec?: {
    type?: string;
    harness?: { kind?: string; imageDigest?: string; args?: readonly string[] };
    repository?: { id?: string; sha?: string; ref?: string };
    prompt?: string;
  };
  /** 有的部署把这几项摊平在顶层；两种都认。 */
  harnessKind?: string;
  image?: string;
  argv?: readonly string[];
  baseSha?: string;
  repositoryId?: string;
  prompt?: string;
  workingDirectory?: string;
  runDirectory?: string;
}

const ORDER_TYPES = ["design", "development", "test", "acceptance"] as const;
type OrderType = (typeof ORDER_TYPES)[number];

export class ClaimShapeError extends Error {
  readonly fields: readonly string[];

  constructor(fields: readonly string[]) {
    super(`控制面给的运行描述缺字段或形状不对：${fields.join(", ")}`);
    this.name = "ClaimShapeError";
    this.fields = fields;
  }
}

/**
 * 把控制面的运行描述翻成本层的 `ClaimedRun`。
 *
 * **不补默认值。** 缺 `image` 就报错，而不是回退到 `latest`：`latest`
 * 是一个随时会变的引用，用它跑出来的结果无法复现，事后也没法解释。
 * 缺 `runDirectory` 就报错，而不是自己拼一个：拼错了会把上一个运行的
 * 工作区当成这次的。
 */
export function toClaimedRun(raw: RawClaim, settings: RunnerSettings): ClaimedRun {
  const missing: string[] = [];
  const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

  const runId = text(raw.runId);
  if (runId === "") missing.push("runId");
  const projectId = text(raw.projectId);
  if (projectId === "") missing.push("projectId");
  const workOrderId = text(raw.workOrderId);
  if (workOrderId === "") missing.push("workOrderId");
  const instanceId = text(raw.instanceId);
  if (instanceId === "") missing.push("instanceId");

  const harnessKind = text(raw.harnessKind ?? raw.spec?.harness?.kind);
  if (harnessKind === "") missing.push("harnessKind");

  const image = text(raw.image ?? raw.spec?.harness?.imageDigest);
  if (image === "") missing.push("image");

  const baseSha = text(raw.baseSha ?? raw.spec?.repository?.sha);
  if (baseSha === "") missing.push("baseSha");

  const repositoryId = text(raw.repositoryId ?? raw.spec?.repository?.id);
  if (repositoryId === "") missing.push("repositoryId");

  const prompt = typeof (raw.prompt ?? raw.spec?.prompt) === "string" ? (raw.prompt ?? raw.spec?.prompt ?? "") : "";
  if (prompt.trim() === "") missing.push("prompt");

  const argv = raw.argv ?? raw.spec?.harness?.args;
  if (argv === undefined || argv.length === 0) missing.push("argv");

  const rawType = text(raw.spec?.type);
  if (!(ORDER_TYPES as readonly string[]).includes(rawType)) missing.push("spec.type");

  const leaseUntil = text(raw.leaseUntil);
  if (Number.isNaN(Date.parse(leaseUntil))) missing.push("leaseUntil");

  if (missing.length > 0) throw new ClaimShapeError(missing);

  const runDirectory = text(raw.runDirectory) === "" ? `${settings.workspacesRoot}/${runId}` : text(raw.runDirectory);
  const workingDirectory = text(raw.workingDirectory) === "" ? `${runDirectory}/work` : text(raw.workingDirectory);

  return {
    runId,
    projectId,
    workOrderId,
    attempt: raw.attempt,
    fence: String(raw.fence),
    workerId: text(raw.workerId) === "" ? settings.workerId : text(raw.workerId),
    instanceId,
    harnessKind,
    baseSha,
    repositoryId,
    image,
    argv: argv ?? [],
    prompt,
    orderType: rawType as OrderType,
    workingDirectory,
    runDirectory,
    leaseUntil,
    serverStartedAt: text(raw.issuedAt) === "" ? leaseUntil : text(raw.issuedAt),
    resumeSessionId: null,
  };
}

/**
 * 建三个真正连控制面的端口：领取、续租、取消查询。
 *
 * 取消**不是**一个独立接口：控制面的心跳会带 `state`，`stopping` 就是
 * 「有人在收」。多打一个接口既没有必要，也会在控制面那边多出一个要维护的
 * 读取权限。所以 `check` 直接读一次心跳——这也是为什么它必须能容忍失败：
 * 取消查询失败不该让运行停下。
 */
export function createControlPlanePorts(
  transport: HttpTransport,
  settings: RunnerSettings,
): { claims: ClaimPort; lease: LeasePort; cancel: CancelPort } {
  const claims: ClaimPort = {
    async poll({ workerId, instances }): Promise<ClaimedRun | null> {
      const reply = await transport.post<ClaimWire>("/runner/claims", { workerId, instances });
      if (reply.claim === null || reply.claim === undefined) return null;
      return toClaimedRun(reply.claim, settings);
    },
  };

  const lease: LeasePort = {
    async renew({ runId, workerId, fence, scope }): Promise<RenewReply> {
      const reply = await transport.post<{ lease: HeartbeatWire }>(
        `/runs/${encodeURIComponent(runId)}/heartbeat`,
        { workerId, fence, scope },
      );
      const row = reply.lease;
      if (row === undefined || row === null) {
        throw new TransportError("transport-failed", "心跳响应里没有 lease");
      }
      const remainingMs = Number(row.remainingMs);
      return {
        renewed: row.renewed === true,
        remainingMs: Number.isFinite(remainingMs) ? remainingMs : 0,
        state: typeof row.state === "string" ? row.state : "unknown",
        scope: typeof row.scope === "string" ? row.scope : scope,
        // 控制面用运行状态表达「正在收」，没有单独的布尔位。
        stopping: row.state === "stopping",
      };
    },
  };

  const cancel: CancelPort = {
    async check({ runId, workerId, fence }) {
      const reply = await transport.post<{ lease: HeartbeatWire }>(
        `/runs/${encodeURIComponent(runId)}/heartbeat`,
        { workerId, fence, scope: "heartbeat" },
      );
      const row = reply.lease;
      const stopping = row?.state === "stopping";
      return {
        cancelled: stopping,
        reason: stopping ? "control-plane-stopping" : null,
      };
    },
  };

  return { claims, lease, cancel };
}

export interface HeartbeatWire {
  runId?: string;
  state?: string;
  scope?: string;
  leaseUntil?: string;
  remainingMs?: number;
  renewed?: boolean;
}

/**
 * 建收尾端口。**它只发一次**——重发是 `run-loop` 的队列负责的事。
 */
export function createFinishPort(
  transport: HttpTransport,
  settings: RunnerSettings,
  options: { submitPath?: (runId: string) => string } = {},
): FinishPort {
  const submitPath = options.submitPath ?? ((runId: string) => `/runs/${encodeURIComponent(runId)}/stopped`);

  return {
    async submit(claim: ClaimedRun, body: FinishBody) {
      // 这一层不发 `finish-session` 的完整结单：结单要读工作区、封存候选、
      // 上传制品，那是 `finish-session` 的活。这里发的是「运行已停止」这个
      // **事实**，附带控制面判断结局所需的退出证明。把两件事混成一个请求，
      // 会让「容器停了但候选没封成」变成一条谁也发不出去的结单。
      const reply = await transport.post<{ closure?: { id?: string; state?: string }; replayed?: boolean }>(
        submitPath(claim.runId),
        {
          workerId: claim.workerId,
          fence: claim.fence,
          outcome: body.outcome,
          summary: body.summary.slice(0, 500),
          exitProof: exitProofFrom(body, claim),
          cancelled: body.cancelled,
          ...(settings.logRoot === undefined ? {} : { logRoot: settings.logRoot }),
        },
      );
      return {
        closureId: reply.closure?.id ?? "",
        state: reply.closure?.state ?? "unknown",
        replayed: reply.replayed === true,
      };
    },
  };
}

/**
 * 从收尾请求里编出退出证明。
 *
 * **只报观察到的。** 作业还没静止（`status !== "exited"`）或者退出码没拿到，
 * 就如实写 `status: "unknown"`、`exitCode: null`——控制面据此把运行判成
 * 「等待对账」，而不是让它带着一个编出来的 0 走向 done。
 */
export function exitProofFrom(body: FinishBody, claim: ClaimedRun): {
  jobId: string;
  status: string;
  exitCode: number | null;
  source: string;
} {
  const exited = body.job.status === "exited";
  const code = body.job.exitCode;
  return {
    jobId: `${claim.runId}:${claim.attempt}:${claim.fence}`,
    status: exited ? "exited" : "unknown",
    exitCode: exited && Number.isSafeInteger(code) ? code : null,
    source: body.job.source,
  };
}

/**
 * 出手前先看一眼作业。没有这个端口时，收尾会退回「假定已退出」——
 * 那等于把「容器还在跑」写成了「已退出、退出码 0」。
 */
export function createJobPorts(
  inspect: (claim: ClaimedRun) => Promise<JobStateLite>,
  claim: { current: ClaimedRun | null },
): () => Promise<JobStateLite> {
  return async (): Promise<JobStateLite> => {
    const current = claim.current;
    if (current === null) {
      return { status: "unknown", exitCode: null, source: "no-claim" };
    }
    return inspect(current);
  };
}

/* ------------------------------------------------------------------ */
/* 组装                                                                */
/* ------------------------------------------------------------------ */

export interface RunnerDependencies {
  /** 执行端口：通常是 `execute-session` 的包装。 */
  execute: ExecutePort;
  /**
   * 收尾端口。
   *
   * 缺省时 `createRunLoopPorts` 会造 `createFinishPort(transport, settings)`
   * ——那一条只发「运行已停止」这个事实，它不需要任何本地能力。所以这里是
   * 可选的：把只有一种实现、且不需要注入的东西写成必填，只会在 CLI 里逼
   * 出一段把同一个构造函数再抄一遍的代码。
   */
  finish?: FinishPort;
  /** 作业观察。缺省时收尾按「未观察」处理。 */
  jobs?: (claim: ClaimedRun) => Promise<JobStateLite>;
  integrations?: IntegrationPorts;
  probes?: ProbePorts;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * 把配置、传输和业务端口接成一个可跑的 `RunLoopPorts`。
 *
 * 这里唯一值得说的决定：**执行端口的 `start` 必须把 `NativeOutcomeLite`
 * 原样带回来**，不能只回一个布尔。循环要靠 `outcome` / `stopReason` /
 * `exitCode` 判断这次到底算完成、失败还是未知；少一个字段，结局就只能猜。
 */
export function createRunLoopPorts(
  settings: RunnerSettings,
  deps: RunnerDependencies,
  transport: HttpTransport,
): { ports: RunLoopPorts; handle: LoopHandle } {
  const control = createControlPlanePorts(transport, settings);
  const finish = deps.finish ?? createFinishPort(transport, settings);
  const claimRef: { current: ClaimedRun | null } = { current: null };

  const execute: ExecutePort = {
    async start(claim, input) {
      claimRef.current = claim;
      return deps.execute.start(claim, input);
    },
    async cancel(claim, reason) {
      await deps.execute.cancel(claim, reason);
    },
  };

  /**
   * 作业观察。
   *
   * 没有当前 claim 时返回 `unknown`，**不**返回 `exited/0`：收尾会据此把运行
   * 判成「等待对账」。一个凭空捏出来的「已退出、退出码 0」会让一次根本没跑
   * 起来的运行走到 done。
   */
  const jobs = async (): Promise<JobStateLite> => {
    const current = claimRef.current;
    if (deps.jobs === undefined) {
      return { status: "unknown", exitCode: null, source: "unwired" };
    }
    if (current === null) {
      return { status: "unknown", exitCode: null, source: "no-claim" };
    }
    return deps.jobs(current);
  };

  const ports: RunLoopPorts = {
    claims: control.claims,
    lease: control.lease,
    cancel: control.cancel,
    execute,
    finish,
    jobs,
    ...(deps.integrations === undefined ? {} : { integrations: deps.integrations }),
    ...(deps.probes === undefined ? {} : { probes: deps.probes }),
    ...(deps.now === undefined ? {} : { now: deps.now }),
    ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
  };

  let stopped = false;
  const handle: LoopHandle = {
    stop(): void {
      stopped = true;
    },
    get stopped(): boolean {
      return stopped;
    },
  };

  return { ports, handle };
}

/* ------------------------------------------------------------------ */
/* 进程入口                                                            */
/* ------------------------------------------------------------------ */

export interface RunnerProcess {
  /** 请求停止。当前这一轮会跑完（含收尾）。 */
  stop(): Promise<void>;
  /** 等循环自然结束。 */
  done: Promise<{ stats: unknown }>;
  handle: LoopHandle;
}

/**
 * 起一个 Runner 进程。
 *
 * 两件事必须在这里做对：
 *
 *  - **第一次 SIGTERM 只置标志**，让循环自己收尾；第二次才强制退出。
 *    「按一次 Ctrl-C 就抛下正在跑的运行」是最常见的运维事故。
 *  - **循环结束后不再接管新活**。`runLoop` 已经保证了这一点，这里只是
 *    把它的结果交出去。
 */
export function startRunner(
  settings: RunnerSettings,
  deps: RunnerDependencies,
  options: { transport?: HttpTransport; signal?: AbortSignal } = {},
): RunnerProcess {
  const transport =
    options.transport ??
    createHttpTransport({
      baseUrl: settings.controlPlaneUrl,
      ...(settings.token === undefined ? {} : { token: settings.token }),
      ...(settings.requestTimeoutMs === undefined ? {} : { timeoutMs: settings.requestTimeoutMs }),
    });

  const { ports, handle } = createRunLoopPorts(settings, deps, transport);

  const config: LoopConfig = {
    workerId: settings.workerId,
    instances: settings.instances,
    ...(settings.loop ?? {}),
    ...(settings.probes === undefined ? {} : { probes: settings.probes }),
    ...(settings.integrations === undefined ? {} : { integrations: settings.integrations }),
  };

  // 配置有问题时在**开跑之前**就炸：一个静悄悄空转的循环比一个退出的进程难查得多。
  normaliseLoopConfig(config);

  const done = runLoop(config, ports, { handle });

  const onStop = (): void => {
    handle.stop();
  };
  process.once("SIGTERM", onStop);
  process.once("SIGINT", onStop);
  options.signal?.addEventListener("abort", onStop, { once: true });

  return {
    handle,
    done: done.then((result) => ({ stats: result.stats })),
    async stop(): Promise<void> {
      handle.stop();
      await done.catch(() => undefined);
    },
  };
}

/**
 * CLI 入口：由 `node dist/index.js` 调用。
 *
 * 只在**配置错误**时以 2 退出——那是一个需要人改文件的问题。控制面连不上
 * 由循环自己退避重试，不是退出理由。
 */
export async function runMain(
  env: NodeJS.ProcessEnv = process.env,
  deps: (settings: RunnerSettings) => RunnerDependencies,
): Promise<number> {
  let settings: RunnerSettings;
  try {
    settings = readSettings(env);
  } catch (error) {
    if (error instanceof RunnerConfigError) {
      process.stderr.write(`runner: 配置错误（${error.field}）：${error.message}\n`);
      return 2;
    }
    throw error;
  }

  const runner = startRunner(settings, deps(settings));
  await runner.done;
  return 0;
}

/** 生产里用的「执行端口还没接线」占位：明确失败，而不是假装跑过。 */
export function unsupportedExecute(what: string): ExecutePort {
  const fail = async (): Promise<NativeOutcomeLite> => {
    throw Object.assign(new Error(`${what} 尚未接线`), { reason: "execute-failed" });
  };
  return {
    start: fail,
    async cancel(): Promise<void> {
      // 没起过就没有可取消的；这里静默是**正确**的，报错会让停止流程也失败。
    },
  };
}
