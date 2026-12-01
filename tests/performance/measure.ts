/**
 * 性能与事件可见性的测量。
 *
 * 这份文件只做一件事：**给出可以被复核的数字**。三个目标值写在 RP-O04 里——
 * API P95 ≤ 1s、事件从状态变更到出现在页面上 ≤ 3s、周期报告从该写到真落库
 * ≤ 30s——它们都是「界」，不是「最优值」。所以这里的重点不是把数字跑低，而是
 * 让每一次读都留下原始样本：报告里能查到「第 187 次读取花了 214ms」，而不只是
 * 一个 230 的 P95。没有原始样本的 P95 是不可复核的，也就不能用来做决定。
 *
 * 三个测量各自要钉住的具体问题：
 *
 * 1. **读侧 P95。** 20 个并发读者，一半读功能列表、一半读工单详情。只有并发的
 *    时候才能看见连接池、投影拼接和 markdown 渲染叠在一起的效果；串行测得再快
 *    也说明不了「20 个人同时开着页面」这件事。样本里保留每次的耗时与状态码，
 *    失败也算样本——把 500 从分母里剔掉，P95 会好看，那是自欺。
 * 2. **事件可见性。** 先建好 SSE 连接（`GET /projects/{id}/events/stream`），
 *    再提交一个会产生事件的命令，然后量「从命令返回第一个字节到收到那条事件
 *    帧」的毫秒数。起点选命令返回而不是提交时刻：HTTP 语义只保证响应返回时写入
 *    可见，提交时刻在客户端这一侧根本观测不到，用它当起点等于凭空多算网络时间。
 * 3. **周期报告落库延迟。** 延迟取 `recorded_at - due_at`，其中
 *    `due_at = 锚点 + n × 周期`（RP-R02 的时钟口径）。不用报告自己的
 *    `generatedAt`：那是进程决定写的那一刻，用它当基准会得到一个永远很小
 *    的数值。用户感受到的是「第 n 格该写了，页面上却还是旧进度」。
 *
 * 每个函数都返回原始样本 + 由样本算出的摘要，摘要函数是纯的，可以在没有数据库
 * 的机器上单测。
 */
import { cpus } from "node:os";
import type { Pool } from "pg";

/* ------------------------------------------------------------------ */
/* 目标与阈值                                                          */
/* ------------------------------------------------------------------ */

export const TARGETS = {
  /** API P95 上限，毫秒。 */
  apiP95Ms: 1_000,
  /** 状态变更 → 事件出现在订阅者手里，毫秒。 */
  eventMs: 3_000,
  /** 周期报告「应写时刻 → 真落库」，毫秒。 */
  reportLagMs: 30_000,
} as const;

/** 读侧默认并发数，与交付接口「20 并发读取」一致。 */
export const DEFAULT_CONCURRENCY = 20;
/** 每轮每个读者发几次请求。20 × 25 = 500 个样本，够算 P95 而又不至于跑十分钟。 */
export const DEFAULT_ROUNDS = 25;
/** P95 的分位点。 */
export const PERCENTILE = 0.95;

/* ------------------------------------------------------------------ */
/* 样本与摘要                                                          */
/* ------------------------------------------------------------------ */

export interface Sample {
  /** 被量的那个动作：`features` / `work-orders` / `work-order` / `event` / `report`。 */
  readonly kind: string;
  readonly ms: number;
  /** HTTP 状态码；非 HTTP 的样本（如报告落库）填 0。 */
  readonly status: number;
  /** 开始时刻，ISO。用于把样本和别处的日志对齐。 */
  readonly at: string;
}

export interface Summary {
  readonly count: number;
  readonly p50: number;
  readonly p95: number;
  readonly max: number;
  readonly mean: number;
  /** 失败样本数（status ≥ 400 或 < 0）。P95 仍然把失败算进去。 */
  readonly failures: number;
}

/**
 * 最近秩法（nearest-rank）取分位点。
 *
 * 不用线性插值：插值出来的「P95」在 500 个样本上等于第 475 与第 476 个样本的
 * 平均，这个数字**没有任何一次实际请求对应**。读报告的人会拿它当「最坏情况」，
 * 而最近秩法给出的是真的发生过的那一次。
 */
export function percentile(samples: readonly number[], fraction: number): number {
  if (samples.length === 0) return 0;
  if (!(fraction > 0 && fraction <= 1)) throw new TypeError(`分位点必须落在 (0,1]，收到 ${String(fraction)}`);
  const sorted = [...samples].sort((left, right) => left - right);
  const rank = Math.ceil(fraction * sorted.length);
  return sorted[Math.min(Math.max(rank, 1), sorted.length) - 1]!;
}

export function summarise(samples: readonly Sample[]): Summary {
  if (samples.length === 0) {
    return { count: 0, p50: 0, p95: 0, max: 0, mean: 0, failures: 0 };
  }
  const values = samples.map((sample) => sample.ms);
  const total = values.reduce((sum, value) => sum + value, 0);
  return {
    count: values.length,
    p50: round(percentile(values, 0.5)),
    p95: round(percentile(values, PERCENTILE)),
    max: round(Math.max(...values)),
    mean: round(total / values.length),
    failures: samples.filter((sample) => sample.status >= 400 || sample.status < 0).length,
  };
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

export interface TargetVerdict {
  readonly metric: string;
  readonly actual: number;
  readonly target: number;
  readonly unit: "ms";
  readonly ok: boolean;
}

/**
 * 把摘要与目标值对照。
 *
 * `ok` 只写在样本足够的时候：3 个样本的 P95 不是 P95。样本不足时返回
 * `ok: false` 且 `metric` 带「样本不足」，而不是给一个好看的绿勾。
 */
export function judge(summary: Summary, target: number, metric: string, minimumSamples = 20): TargetVerdict {
  const enough = summary.count >= minimumSamples;
  return {
    metric: enough ? metric : `${metric}（样本不足：${summary.count}/${minimumSamples}）`,
    actual: summary.p95,
    target,
    unit: "ms",
    ok: enough && summary.p95 <= target && summary.failures === 0,
  };
}

/* ------------------------------------------------------------------ */
/* 读侧                                                                */
/* ------------------------------------------------------------------ */

export interface ReadMeasurementOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly projectId: string;
  readonly workOrderId: string;
  /** 并发读者数。 */
  readonly concurrency?: number;
  /** 每个读者发几个请求。 */
  readonly rounds?: number;
  readonly fetchImpl?: typeof fetch;
  readonly apiPrefix?: string;
  /** 每个请求的超时；超时样本记为 status -1，不静默丢弃。 */
  readonly timeoutMs?: number;
}

export interface ReadMeasurement {
  readonly samples: readonly Sample[];
  readonly features: Summary;
  readonly workOrders: Summary;
  readonly orderDetail: Summary;
  /** 全部读样本合起来的摘要——判 P95 用它。 */
  readonly overall: Summary;
  readonly verdict: TargetVerdict;
  readonly concurrency: number;
  readonly rounds: number;
}

/**
 * 20 个并发读者各发 N 轮，一半走功能列表、一半走工单详情。
 *
 * 两种路径交替而不是全读同一条：只读列表会让 P95 只反映索引扫描，只读详情会让
 * 它只反映字符串拼接，而页面上是两者同时发生。
 */
export async function measureReads(options: ReadMeasurementOptions): Promise<ReadMeasurement> {
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  const rounds = options.rounds ?? DEFAULT_ROUNDS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const prefix = options.apiPrefix ?? "/api/v1";
  const timeoutMs = options.timeoutMs ?? 10_000;

  const featuresUrl = `${options.baseUrl}${prefix}/projects/${options.projectId}/features?limit=50`;
  const ordersUrl = `${options.baseUrl}${prefix}/projects/${options.projectId}/work-orders?limit=50`;
  const detailUrl = `${options.baseUrl}${prefix}/projects/${options.projectId}/work-orders/${options.workOrderId}`;

  const samples: Sample[] = [];
  const readers = Array.from({ length: concurrency }, (_, index) => async () => {
    for (let round = 0; round < rounds; round += 1) {
      // 偶数号读列表（功能与工单交替），奇数号读详情：并发里两种负载同时在飞。
      const kind = index % 2 === 0 ? (round % 2 === 0 ? "features" : "work-orders") : "work-order";
      const url = kind === "features" ? featuresUrl : kind === "work-orders" ? ordersUrl : detailUrl;
      samples.push(await timed(kind, url, options.token, fetchImpl, timeoutMs));
    }
  });

  await Promise.all(readers.map((reader) => reader()));

  const pick = (kind: string): Sample[] => samples.filter((sample) => sample.kind === kind);
  return {
    samples,
    features: summarise(pick("features")),
    workOrders: summarise(pick("work-orders")),
    orderDetail: summarise(pick("work-order")),
    overall: summarise(samples),
    verdict: judge(summarise(samples), TARGETS.apiP95Ms, "API P95"),
    concurrency,
    rounds,
  };
}

async function timed(
  kind: string,
  url: string,
  token: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<Sample> {
  const at = new Date().toISOString();
  const started = performance.now();
  try {
    const response = await fetchImpl(url, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    // 读掉响应体：只拿到响应头不算读完，而页面要的是正文。
    await response.arrayBuffer();
    return { kind, ms: performance.now() - started, status: response.status, at };
  } catch {
    // 超时与连接失败都记成 -1：它们是最慢的样本，从样本里删掉 P95 就会变好看。
    return { kind, ms: performance.now() - started, status: -1, at };
  }
}

/* ------------------------------------------------------------------ */
/* 事件可见性                                                          */
/* ------------------------------------------------------------------ */

export interface EventVisibilityOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly projectId: string;
  /** 触发一次会产生事件的命令；返回后开始计时。 */
  readonly trigger: () => Promise<void>;
  /** 要等的事件类型前缀（如 `work_order.`）；null 表示任何一条数据帧。 */
  readonly expect?: string | null;
  readonly timeoutMs?: number;
  readonly apiPrefix?: string;
  readonly after?: string;
}

export interface EventVisibilityResult {
  readonly ok: boolean;
  readonly ms: number;
  /** 收到的那条事件的 `type`，没收到则为 null。 */
  readonly type: string | null;
  readonly seq: string | null;
  /** 超时或出错时的说明；成功时为 null。 */
  readonly detail: string | null;
  readonly sample: Sample;
}

/**
 * 量「命令返回 → 事件帧到达订阅者」。
 *
 * 三步分开做，因为把顺序写错就会量到别的东西：
 *
 *   1. 先连上流并**读到第一帧**（心跳或 retry 提示也算）。不先读到帧就发命令，
 *      测到的是建连时间 + 事件时间，而目标值只承诺后者。
 *   2. 再触发命令，记录命令返回的时刻。
 *   3. 继续读，直到出现一条 `event: <type>` 的数据帧。
 */
export async function measureEventVisibility(options: EventVisibilityOptions): Promise<EventVisibilityResult> {
  const prefix = options.apiPrefix ?? "/api/v1";
  const timeoutMs = options.timeoutMs ?? 10_000;
  const query = options.after === undefined ? "" : `?after=${encodeURIComponent(options.after)}`;
  const url = `${options.baseUrl}${prefix}/projects/${options.projectId}/events/stream${query}`;
  const at = new Date().toISOString();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // 这条 reader 是整个函数唯一握着的资源。任何一个 return 分支忘了放它，
  // 调用方的 `api.close()` 就会一直等一条没人读的 socket——测出来的数字是准的，
  // 测试却跑不完。所以收尾只写在一处。
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  try {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${options.token}`, accept: "text/event-stream" },
      signal: controller.signal,
    });
    if (!response.ok || response.body === null) {
      return {
        ok: false,
        ms: 0,
        type: null,
        seq: null,
        detail: `事件流没建立起来：HTTP ${response.status}`,
        sample: { kind: "event", ms: 0, status: response.status, at },
      };
    }

    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    // 第 1 步：先拿到至少一帧，证明流是通的。
    const first = await readFrame(reader, () => buffer, (text) => (buffer = text), decoder);
    if (first === null) {
      return {
        ok: false,
        ms: 0,
        type: null,
        seq: null,
        detail: "事件流连上了但一帧都没来，无法确定基线",
        sample: { kind: "event", ms: 0, status: 200, at },
      };
    }

    // 第 2 步：触发命令，命令返回即计时起点。
    const fired = new Date().toISOString();
    const started = performance.now();
    await options.trigger();

    // 第 3 步：等下一条**匹配**的数据帧。
    const deadline = started + timeoutMs;
    for (;;) {
      const frame = await readFrame(reader, () => buffer, (text) => (buffer = text), decoder);
      if (frame === null) {
        return {
          ok: false,
          ms: performance.now() - started,
          type: null,
          seq: null,
          detail: "事件流提前结束，没等到目标事件",
          sample: { kind: "event", ms: performance.now() - started, status: 200, at: fired },
        };
      }
      const ms = performance.now() - started;
      const parsed = parseEventFrame(frame);
      if (!parsed.matches(options.expect ?? null)) {
        if (performance.now() > deadline) {
          return {
            ok: false,
            ms,
            type: parsed.type,
            seq: parsed.id,
            detail: `等了 ${timeoutMs}ms 没出现 ${String(options.expect ?? "任何")} 事件`,
            sample: { kind: "event", ms, status: 200, at: fired },
          };
        }
        continue;
      }
      return {
        ok: ms <= TARGETS.eventMs,
        ms,
        type: parsed.type,
        seq: parsed.id,
        detail: null,
        sample: { kind: "event", ms, status: 200, at: fired },
      };
    }
  } catch (error) {
    return {
      ok: false,
      ms: 0,
      type: null,
      seq: null,
      detail: `事件流异常：${(error as Error).message}`,
      sample: { kind: "event", ms: 0, status: -1, at },
    };
  } finally {
    clearTimeout(timer);
    await reader?.cancel().catch(() => undefined);
  }
}

interface ParsedFrame {
  readonly type: string | null;
  readonly id: string | null;
  readonly data: string | null;
}

/** 只认 `event:`/`id:`/`data:` 三行；注释帧（心跳）返回 type=null。 */
export function parseEventFrame(frame: string): ParsedFrame & { matches(expect: string | null): boolean } {
  let type: string | null = null;
  let id: string | null = null;
  let data: string | null = null;
  for (const line of frame.split("\n")) {
    if (line.startsWith("event:")) type = line.slice(6).trim();
    else if (line.startsWith("id:")) id = line.slice(3).trim();
    else if (line.startsWith("data:")) data = line.slice(5).trim();
  }
  return {
    type,
    id,
    data,
    matches(expect: string | null): boolean {
      if (type === null) return false;
      if (type === "resetRequired" || type === "streamClosed") return false;
      if (expect === null) return true;
      return type === expect || type.startsWith(expect);
    },
  };
}

async function readFrame(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  getBuffer: () => string,
  setBuffer: (text: string) => void,
  decoder: TextDecoder,
): Promise<string | null> {
  for (;;) {
    let buffer = getBuffer();
    const boundary = buffer.indexOf("\n\n");
    if (boundary >= 0) {
      const frame = buffer.slice(0, boundary);
      setBuffer(buffer.slice(boundary + 2));
      return frame;
    }
    const { value, done } = await reader.read();
    if (done) {
      // 收尾：剩下的字节里可能还有一帧。
      buffer = getBuffer();
      setBuffer("");
      return buffer.trim() === "" ? null : buffer;
    }
    setBuffer(getBuffer() + decoder.decode(value, { stream: true }));
  }
}

/* ------------------------------------------------------------------ */
/* 周期报告落库延迟                                                    */
/* ------------------------------------------------------------------ */

export interface ReportLagOptions {
  readonly pool: Pool;
  readonly runId: string;
  /**
   * RP-R02 时钟的锚点（run 开始写第一份报告的那一刻）。
   *
   * 不给就从库里反推：取该 run 最早那份报告的 `generated_at` 减去它自己的周期
   * 偏移。反推只在「最早那份也是准时写的」时成立，所以宁可调用方给。
   */
  readonly anchor?: Date;
  /** 周期长度，默认 RP-R02 的五分钟。 */
  readonly intervalMs?: number;
  /** 观察窗口，毫秒。窗口内没出现任何报告，就算没测到——不拿空样本报绿。 */
  readonly windowMs?: number;
  readonly pollMs?: number;
  readonly now?: () => Date;
}

export interface ReportLagResult {
  readonly samples: readonly Sample[];
  readonly summary: Summary;
  readonly verdict: TargetVerdict;
  readonly detail: string | null;
  /** 实际用的锚点与周期，报告里要写出来，否则两次测量没法比。 */
  readonly anchor: string | null;
  readonly intervalMs: number;
}

/**
 * 量「该写 → 真落库」。
 *
 * 延迟定义成 `recorded_at - due_at`，其中 `due_at = anchor + n × interval` ——
 * 第 n 个周期槽的应写时刻由锚点与周期唯一决定，与这份报告是什么时候生成的无关。
 *
 * 这一点值得强调，因为用 `generated_at` 当基准会得到一个永远很小、也永远没有
 * 意义的数字：报告是进程自己决定什么时候写的，它当然会在「刚想起来」的那一刻
 * 生成。真正要问的是「第 n 个周期该写了，实际晚多久才写进去」——晚了多久，页面
 * 上就显示了多久的旧进度。
 */
export async function measureReportLag(options: ReportLagOptions): Promise<ReportLagResult> {
  const windowMs = options.windowMs ?? TARGETS.reportLagMs * 4;
  const pollMs = options.pollMs ?? 500;
  const intervalMs = options.intervalMs ?? DEFAULT_REPORT_INTERVAL_MS;
  const now = options.now ?? (() => new Date());
  const deadline = now().getTime() + windowMs;

  const seen = new Map<string, Sample>();
  let anchor: Date | null = options.anchor ?? null;
  for (;;) {
    const rows = await options.pool.query<{ slot_key: string; recorded_at: Date; generated_at: Date | null }>(
      `SELECT slot_key, recorded_at, generated_at
         FROM run_progress_reports
        WHERE run_id = $1::uuid
        ORDER BY ordinal ASC`,
      [options.runId],
    );
    // 没给锚点时从最早那份周期报告反推：它在自己那一格里，减去 n×周期就是锚点。
    if (anchor === null) anchor = deriveAnchor(rows.rows, intervalMs);
    const base = anchor;
    for (const row of rows.rows) {
      if (seen.has(row.slot_key) || base === null) continue;
      const due = dueAtFromSlot(row.slot_key, base, intervalMs);
      if (due === null) continue;
      const ms = row.recorded_at.getTime() - due.getTime();
      // 负数是「早于应写时刻」——客户端时钟偏差或早到的报告，不该被算成负延迟。
      seen.set(row.slot_key, { kind: "report", ms: Math.max(ms, 0), status: 0, at: row.recorded_at.toISOString() });
    }
    if (now().getTime() >= deadline) break;
    await new Promise<void>((resolve) => setTimeout(resolve, pollMs).unref());
  }

  const samples = [...seen.values()];
  const summary = summarise(samples);
  return {
    samples,
    summary,
    verdict: judge(summary, TARGETS.reportLagMs, "周期报告落库延迟", 1),
    detail:
      samples.length === 0
        ? `${windowMs}ms 窗口内没有任何可计时的周期报告落库`
        : anchor === null
          ? "没有锚点，无法反推应写时刻"
          : null,
    anchor: anchor === null ? null : anchor.toISOString(),
    intervalMs,
  };
}

/** RP-R02 的默认周期。放这里而不是 import，是为了让测量脚本能独立于 runner 运行。 */
export const DEFAULT_REPORT_INTERVAL_MS = 300_000;

/**
 * 从槽键与锚点算出应写时刻。
 *
 * 只有周期槽（`@p<n>`）有确定的应写时刻；里程碑槽（`@m<n>`）是「发生了就写」，
 * 没有「该写」可言，返回 null 表示不计入延迟——把它算进来只会稀释一个本来
 * 就存在的延迟分布。
 */
export function dueAtFromSlot(slotKey: string, anchor: Date, intervalMs: number): Date | null {
  const match = /@p(\d+)$/.exec(slotKey);
  if (match === null) return null;
  const index = Number(match[1]);
  if (!Number.isFinite(index) || index < 0 || !Number.isInteger(index)) return null;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return null;
  return new Date(anchor.getTime() + index * intervalMs);
}

/**
 * 从已落库的报告反推锚点。
 *
 * 取「周期序号最小的那一份」，它的应写时刻是 `anchor + n×interval`，那么
 * `anchor = generated_at - n×interval`。用最早的而不是最新的：越晚的报告
 * 越可能已经晚到了，拿它反推会把整条时间轴一起往后挪，于是所有延迟都被算小。
 */
function deriveAnchor(
  rows: readonly { slot_key: string; generated_at: Date | null }[],
  intervalMs: number,
): Date | null {
  let best: { index: number; at: Date } | null = null;
  for (const row of rows) {
    const match = /@p(\d+)$/.exec(row.slot_key);
    if (match === null || row.generated_at === null) continue;
    const index = Number(match[1]);
    if (!Number.isInteger(index) || index < 0) continue;
    if (best === null || index < best.index) best = { index, at: row.generated_at };
  }
  if (best === null) return null;
  return new Date(best.at.getTime() - best.index * intervalMs);
}

/* ------------------------------------------------------------------ */
/* 报告                                                                */
/* ------------------------------------------------------------------ */

export interface MeasurementReport {
  readonly schema: "rotaryphone.perf.report.v1";
  /** 采样的起止时刻。 */
  readonly startedAt: string;
  readonly finishedAt: string;
  /** 这台机器的实际参数：没有它们，数字无法被比较。 */
  readonly environment: Environment;
  readonly seed: { readonly seed: number; readonly digest: string; readonly workOrders: number; readonly features: number };
  readonly reads: ReadMeasurement;
  readonly event: EventVisibilityResult;
  readonly reportLag: ReportLagResult;
  readonly verdicts: readonly TargetVerdict[];
  readonly ok: boolean;
}

export interface Environment {
  readonly node: string;
  readonly platform: string;
  readonly cpus: number;
  readonly totalMemoryMb: number;
  readonly databaseVersion: string | null;
  /** 被测量的对象：API 前缀与并发数。 */
  readonly apiConcurrency: number;
  readonly readRounds: number;
}

export function readEnvironment(pool: Pool | null, options: { concurrency: number; rounds: number }): Promise<Environment> {
  return (async () => {
    const version = pool === null ? null : await poolVersion(pool);
    return {
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      cpus: cpus().length,
      totalMemoryMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
      databaseVersion: version,
      apiConcurrency: options.concurrency,
      readRounds: options.rounds,
    };
  })();
}

async function poolVersion(pool: Pool): Promise<string | null> {
  try {
    const { rows } = await pool.query<{ version: string }>("SELECT version() AS version");
    return rows[0]?.version ?? null;
  } catch {
    return null;
  }
}

/**
 * 人读的摘要。
 *
 * 刻意把「超标」写在摘要最前面：报告最常见的误读是只看 P95 那一行，而它下面的
 * 「事件可见性 4200ms（目标 3000ms）」没人看。超标项提前，就没法漏掉。
 */
export function formatReport(report: MeasurementReport): string {
  const lines: string[] = [];
  const failed = report.verdicts.filter((verdict) => !verdict.ok);
  lines.push(`RP-O04 性能与事件可见性  ${report.ok ? "全部达标" : `${failed.length} 项超标`}`);
  lines.push("");
  lines.push(`  采样窗口   ${report.startedAt} → ${report.finishedAt}`);
  lines.push(`  环境       Node ${report.environment.node} / ${report.environment.platform} / ${report.environment.cpus} CPU`);
  lines.push(`  数据库     ${report.environment.databaseVersion ?? "未连接"}`);
  lines.push(
    `  数据集     seed=${report.seed.seed} digest=${report.seed.digest.slice(0, 12)}… ${report.seed.features} 功能 / ${report.seed.workOrders} 工单`,
  );
  lines.push("");
  lines.push(`  读侧       ${report.reads.concurrency} 并发 × ${report.reads.rounds} 轮 = ${report.reads.overall.count} 样本`);
  lines.push(
    `            P50 ${report.reads.overall.p50}ms  P95 ${report.reads.overall.p95}ms  max ${report.reads.overall.max}ms  失败 ${report.reads.overall.failures}`,
  );
  lines.push(`  事件可见   ${report.event.ms}ms（${report.event.type ?? "未收到"}）`);
  lines.push(
    `  报告落库   ${report.reportLag.summary.count} 条，P95 ${report.reportLag.summary.p95}ms${report.reportLag.detail === null ? "" : `（${report.reportLag.detail}）`}`,
  );
  lines.push(
    `            锚点 ${report.reportLag.anchor ?? "未确定"} / 周期 ${report.reportLag.intervalMs}ms`,
  );
  lines.push("");
  for (const verdict of report.verdicts) {
    lines.push(`  ${verdict.ok ? "达标" : "超标"}  ${verdict.metric}: ${verdict.actual}ms / 目标 ${verdict.target}ms`);
  }
  return lines.join("\n");
}
