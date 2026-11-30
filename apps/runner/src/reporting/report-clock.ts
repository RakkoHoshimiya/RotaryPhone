/**
 * 周期回报的时钟。
 *
 * 这一层只回答一个问题：**现在该不该发报告，发的是哪一个槽。**
 * 报告里写什么由 R01（归纳）与 R04（落库）负责，这一层不碰内容。
 *
 * 四条规则，每条都能在测试里看见差别：
 *
 * 1. **时点从确认锚点推，不从"上一次"推。**
 *    `anchor + n * interval` 每次重算，所以采样晚了一分钟、晚了十分钟，
 *    10:10:00 这个点永远是 10:10:00。用 `lastDue + interval` 递推的话，
 *    一次 40 秒的延迟会永久留在时间轴上，跑一晚就偏出去十几分钟。
 *
 * 2. **槽键由锚点算出的序号决定，与发送次数无关。**
 *    同一次 10:05 报告无论重发几次都是 `run@p1`。服务端按这个键去重，
 *    所以断线重连后重放不会变成第二条报告。反过来，如果键里塞了时间戳或
 *    随机数，每次重发都是新报告——同一个五分钟在时间线上出现三份。
 *
 * 3. **里程碑走自己的命名空间。**
 *    10:07 的"等待输入"事件立刻要发，但它不是第 N 个周期。
 *    所以里程碑键是 `run@m<seq>`，周期键是 `run@p<index>`，两者永不相等：
 *    里程碑插队不会把 10:10 的周期槽顶掉，也不会让周期序号跳号。
 *
 * 4. **没活动也发。**
 *    这一层根本不知道有没有活动——它只按锚点产槽。上报内容为空是 R01 的事，
 *    而"这段时间什么都没有"本身就是一条要送达的事实：沉默无法与卡死区分。
 *
 * 另外两条工程约束：
 * - 关掉的钟不再产槽，且可以重复关；
 * - 每次变更都先落盘再返回，进程崩了重启还能从同一个槽重放。
 */
import { createHash } from "node:crypto";

export const REPORT_CLOCK_VERSION = 1;

/** 默认五分钟。工单写死的 300 秒。 */
export const DEFAULT_REPORT_INTERVAL_MS = 300_000;
/** 低于半分钟就没有意义：跑一次结算都不止这么久。 */
export const MIN_REPORT_INTERVAL_MS = 30_000;
/** 高于一小时会让"进度"失去意义。 */
export const MAX_REPORT_INTERVAL_MS = 3_600_000;

/** 健康 runner 应在时点后 30 秒内落库（超出记 late，但仍然发）。 */
export const HEALTHY_SETTLE_MS = 30_000;

/** 缓存上限：一小时的断线也只留这么久，再久的先发最新的一条。 */
export const MAX_CACHED_SLOTS = 120;

/** 同一个槽最多试几次；超过就放弃并留痕，免得永远卡在队首。 */
export const MAX_SLOT_ATTEMPTS = 5;

export const SLOT_KINDS = ["period", "milestone"] as const;
export type SlotKind = (typeof SLOT_KINDS)[number];

/**
 * `pending` 是"该发还没发"，`taken` 是"已经交给发送方、还没等到回执"。
 * 两个都要区分：只有 `pending` 会被 take 再次吐出，否则同一个槽在一次
 * 断线重连里会被取走两次，服务端看到两份时间为 observedAt 的同一报告。
 */
export const SLOT_STATES = ["pending", "taken", "acked", "abandoned"] as const;
export type SlotState = (typeof SLOT_STATES)[number];

export const REPORT_CLOCK_FAILURES = [
  "invalid-input",
  "io-failed",
  "slot-exhausted",
] as const;
export type ReportClockFailure = (typeof REPORT_CLOCK_FAILURES)[number];

export class ReportClockError extends Error {
  readonly reason: ReportClockFailure;
  readonly details: Record<string, unknown>;

  constructor(reason: ReportClockFailure, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "ReportClockError";
    this.reason = reason;
    this.details = details;
  }
}

/** 键的形状：`<runId>@p<index>` 或 `<runId>@m<seq>`。 */
const SLOT_KEY_PATTERN = /^([A-Za-z0-9][A-Za-z0-9._-]{0,63})@([pm])(\d{1,9})$/;

/** 与工作区目录名同一条规则：run id 会变成路径段。 */
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function assertRunId(raw: unknown): string {
  if (typeof raw !== "string" || !RUN_ID_PATTERN.test(raw)) {
    throw new ReportClockError("invalid-input", "runId 必须是 1–64 位的安全路径段", {
      field: "runId",
    });
  }
  return raw;
}

export function assertInterval(raw: unknown): number {
  const value = raw ?? DEFAULT_REPORT_INTERVAL_MS;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new ReportClockError("invalid-input", "intervalMs 必须是整数毫秒", {
      field: "intervalMs",
    });
  }
  if (value < MIN_REPORT_INTERVAL_MS || value > MAX_REPORT_INTERVAL_MS) {
    throw new ReportClockError(
      "invalid-input",
      `intervalMs 必须在 ${MIN_REPORT_INTERVAL_MS} 到 ${MAX_REPORT_INTERVAL_MS} 之间`,
      { field: "intervalMs", min: MIN_REPORT_INTERVAL_MS, max: MAX_REPORT_INTERVAL_MS },
    );
  }
  return value;
}

export function assertInstant(raw: unknown, field: string): Date {
  const value = raw instanceof Date ? raw : new Date(String(raw));
  if (Number.isNaN(value.getTime())) {
    throw new ReportClockError("invalid-input", `${field} 必须是可解析的时刻`, { field });
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* 时点算术：全部从锚点重算，没有任何累加                              */
/* ------------------------------------------------------------------ */

export function periodIndexAt(anchor: Date, intervalMs: number, at: Date): number {
  return Math.floor((at.getTime() - anchor.getTime()) / intervalMs);
}

/** 第 `index` 个周期的时点。index 为 0 就是锚点本身。 */
export function periodStart(anchor: Date, intervalMs: number, index: number): Date {
  return new Date(anchor.getTime() + index * intervalMs);
}

export function buildSlotKey(runId: string, index: number): string {
  return `${runId}@p${index}`;
}

export function buildMilestoneKey(runId: string, seq: number): string {
  return `${runId}@m${seq}`;
}

export interface ParsedSlotKey {
  readonly runId: string;
  readonly kind: SlotKind;
  readonly index: number;
}

export function parseSlotKey(raw: string): ParsedSlotKey | null {
  const match = SLOT_KEY_PATTERN.exec(raw);
  if (match === null) return null;
  return {
    runId: match[1] as string,
    kind: match[2] === "p" ? "period" : "milestone",
    index: Number(match[3]),
  };
}

/* ------------------------------------------------------------------ */
/* 状态：可落盘、可重放                                                */
/* ------------------------------------------------------------------ */

export interface StoredSlot {
  readonly slotKey: string;
  readonly kind: SlotKind;
  readonly index: number;
  /** 该发的时点。周期槽是锚点算出来的，里程碑槽就是事件时刻。 */
  readonly dueAtMs: number;
  /** 最近一次被取走时的时钟读数。 */
  observedAtMs: number;
  attempts: number;
  state: SlotState;
  lastError: string | null;
}

export interface ClockState {
  readonly version: number;
  readonly runId: string;
  /** 锚点与周期在恢复时可能被新的确认覆盖，所以这两个不是只读。 */
  anchorMs: number;
  intervalMs: number;
  /** 下一个还没发出的周期序号。 */
  nextIndex: number;
  /** 里程碑序号，只增不减，永不复用。 */
  milestoneSeq: number;
  closed: { readonly reason: string; readonly atMs: number } | null;
  slots: StoredSlot[];
  lastActivityMs: number | null;
}

/** 落盘接口。runner 用文件实现，测试用内存实现。 */
export interface ReportClockStore {
  load(runId: string): Promise<ClockState | null>;
  save(state: ClockState): Promise<void>;
}

export function emptyState(runId: string, anchor: Date, intervalMs: number): ClockState {
  return {
    version: REPORT_CLOCK_VERSION,
    runId,
    anchorMs: anchor.getTime(),
    intervalMs,
    // 锚点本身不是待发的报告：启动那一刻没什么可汇报的。
    nextIndex: 1,
    milestoneSeq: 0,
    closed: null,
    slots: [],
    lastActivityMs: null,
  };
}

export function parseClockState(raw: unknown): ClockState | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Partial<ClockState>;
  if (value.version !== REPORT_CLOCK_VERSION) return null;
  if (typeof value.runId !== "string" || !RUN_ID_PATTERN.test(value.runId)) return null;
  if (typeof value.anchorMs !== "number" || !Number.isFinite(value.anchorMs)) return null;
  if (typeof value.intervalMs !== "number" || value.intervalMs <= 0) return null;
  if (typeof value.nextIndex !== "number" || value.nextIndex < 0) return null;
  if (typeof value.milestoneSeq !== "number" || value.milestoneSeq < 0) return null;
  if (!Array.isArray(value.slots)) return null;
  const slots: StoredSlot[] = [];
  for (const candidate of value.slots) {
    if (typeof candidate !== "object" || candidate === null) return null;
    const slot = candidate as Partial<StoredSlot>;
    if (typeof slot.slotKey !== "string") return null;
    if (parseSlotKey(slot.slotKey) === null) return null;
    if (slot.kind !== "period" && slot.kind !== "milestone") return null;
    if (typeof slot.index !== "number" || slot.index < 0) return null;
    if (typeof slot.dueAtMs !== "number" || !Number.isFinite(slot.dueAtMs)) return null;
    if (typeof slot.observedAtMs !== "number" || !Number.isFinite(slot.observedAtMs)) return null;
    if (typeof slot.attempts !== "number" || slot.attempts < 0) return null;
    if (!SLOT_STATES.includes(slot.state as SlotState)) return null;
    slots.push({
      slotKey: slot.slotKey,
      kind: slot.kind,
      index: slot.index,
      dueAtMs: slot.dueAtMs,
      observedAtMs: slot.observedAtMs,
      attempts: slot.attempts,
      state: slot.state as SlotState,
      lastError: typeof slot.lastError === "string" ? slot.lastError : null,
    });
  }
  const closed = value.closed;
  return {
    version: REPORT_CLOCK_VERSION,
    runId: value.runId,
    anchorMs: value.anchorMs,
    intervalMs: value.intervalMs,
    nextIndex: value.nextIndex,
    milestoneSeq: value.milestoneSeq,
    closed:
      closed === null || closed === undefined
        ? null
        : { reason: String(closed.reason ?? ""), atMs: Number(closed.atMs ?? 0) },
    slots,
    lastActivityMs: typeof value.lastActivityMs === "number" ? value.lastActivityMs : null,
  };
}

/* ------------------------------------------------------------------ */
/* 取槽结果                                                            */
/* ------------------------------------------------------------------ */

export interface ReportSlot {
  readonly slotKey: string;
  readonly kind: SlotKind;
  readonly index: number;
  /** 该发的时点。 */
  readonly dueAt: Date;
  /** 时钟被读到的时刻。晚于 dueAt 多少就是 `lateByMs`。 */
  readonly observedAt: Date;
  readonly lateByMs: number;
  /** 超过 HEALTHY_SETTLE_MS 才算晚；晚也照发，只是要能看见。 */
  readonly late: boolean;
  /** 第几次尝试，从 1 开始。重放会得到同样的 slotKey 和更大的 attempts。 */
  readonly attempt: number;
  /** 这一段时间里有没有看到活动。没活动照样要发。 */
  readonly activitySeen: boolean;
  readonly idleMs: number | null;
}

export interface ClockStatus {
  readonly runId: string;
  readonly anchor: Date;
  readonly intervalMs: number;
  readonly nextIndex: number;
  readonly nextDueAt: Date | null;
  readonly milestoneSeq: number;
  readonly pending: number;
  readonly acked: number;
  readonly abandoned: number;
  readonly closed: { readonly reason: string; readonly atMs: number } | null;
}

export interface ReportClockOptions {
  readonly runId: string;
  /** 控制面确认的启动时刻——不是本地时钟。 */
  readonly serverStartedAt: Date;
  readonly intervalMs?: number;
  readonly now?: () => Date;
  readonly store?: ReportClockStore;
  /** 从已确认的回执恢复时，把 nextIndex 推到这里。 */
  readonly resumeFromIndex?: number;
}

/* ------------------------------------------------------------------ */
/* 时钟本体                                                            */
/* ------------------------------------------------------------------ */

export class ReportClock {
  private state: ClockState;
  private readonly now: () => Date;
  private readonly store: ReportClockStore | null;
  private queue: Promise<void> = Promise.resolve();

  /** Plain field, not a parameter property: see ProgressError for why. */
  private readonly runId: string;

  constructor(
    runId: string,
    anchor: Date,
    intervalMs: number,
    options: { now?: () => Date; store?: ReportClockStore } = {},
  ) {
    this.runId = runId;
    this.state = emptyState(runId, anchor, intervalMs);
    this.now = options.now ?? (() => new Date());
    this.store = options.store ?? null;
  }

  /** 从落盘状态恢复。文件不存在就是新钟。 */
  static async restore(
    runId: string,
    anchor: Date,
    intervalMs: number,
    options: { now?: () => Date; store?: ReportClockStore; resumeFromIndex?: number } = {},
  ): Promise<ReportClock> {
    const clock = new ReportClock(runId, anchor, intervalMs, options);
    if (options.store != null) {
      const loaded = parseClockState(await options.store.load(runId));
      if (loaded !== null && loaded.runId === runId) {
        clock.state = loaded;
        // 锚点或周期变了就从新的算起；槽已经发过的不受影响。
        if (loaded.anchorMs !== anchor.getTime() || loaded.intervalMs !== intervalMs) {
          clock.state.anchorMs = anchor.getTime();
          clock.state.intervalMs = intervalMs;
        }
      }
    }
    // 在途状态活不过重启：进程没了，"已经交给发送方"这件事就不再成立，
    // 那些槽必须回到队里重发——否则一次崩溃会让那五分钟永远消失。
    for (const slot of clock.state.slots) {
      if (slot.state === "taken") slot.state = "pending";
    }
    if (options.resumeFromIndex !== undefined) {
      clock.state.nextIndex = Math.max(clock.state.nextIndex, Math.floor(options.resumeFromIndex) + 1);
    }
    return clock;
  }

  get anchor(): Date {
    return new Date(this.state.anchorMs);
  }

  get intervalMs(): number {
    return this.state.intervalMs;
  }

  get closedReason(): string | null {
    return this.state.closed?.reason ?? null;
  }

  /** 下一个该发的时点（含已缓存但没发出去的槽）。关掉的钟返回 null。 */
  nextDueAt(): Date | null {
    if (this.state.closed !== null) return null;
    let earliest = periodStart(this.anchor, this.state.intervalMs, this.state.nextIndex).getTime();
    for (const slot of this.state.slots) {
      if (slot.state === "pending" && slot.dueAtMs < earliest) earliest = slot.dueAtMs;
    }
    return new Date(earliest);
  }

  /**
   * 取出现在该发的槽。按 dueAt 升序——断线久了会一次吐出好几个，
   * 必须按序号送，否则服务端看到的是「先到的是 10:15，后到的是 10:05」。
   */
  async take(now?: Date): Promise<ReportSlot[]> {
    const at = now ?? this.now();
    if (this.state.closed !== null) return [];

    const advanced = this.pushDuePeriods(at);

    const due = this.state.slots
      .filter((slot) => slot.state === "pending" && slot.dueAtMs <= at.getTime())
      .filter((slot) => slot.attempts < MAX_SLOT_ATTEMPTS)
      .sort((left, right) => {
        if (left.dueAtMs !== right.dueAtMs) return left.dueAtMs - right.dueAtMs;
        return left.slotKey < right.slotKey ? -1 : left.slotKey > right.slotKey ? 1 : 0;
      });

    const taken: ReportSlot[] = [];
    for (const slot of due) {
      slot.attempts += 1;
      slot.observedAtMs = at.getTime();
      slot.state = "taken";
      taken.push(this.toSlot(slot));
    }
    // 周期序号推进了也要落盘：否则重启后会把同一批槽再生一遍。
    if (taken.length > 0 || advanced) await this.persist();
    return taken;
  }

  /**
   * 记一条里程碑（例如"开始独立等待输入"）。返回它的槽键。
   * 立刻可取，不排队到下一个周期；也不会占用任何周期序号。
   */
  async recordMilestone(kind: string, at?: Date): Promise<ReportSlot> {
    if (this.state.closed !== null) {
      throw new ReportClockError("invalid-input", "钟已关闭，不再登记里程碑", {
        field: "kind",
        closed: this.state.closed.reason,
      });
    }
    const observedAt = at ?? this.now();
    this.state.milestoneSeq += 1;
    const index = this.state.milestoneSeq;
    const slot: StoredSlot = {
      slotKey: buildMilestoneKey(this.runId, index),
      kind: "milestone",
      index,
      dueAtMs: observedAt.getTime(),
      observedAtMs: observedAt.getTime(),
      // 里程碑是"现在就要发"，登记即交付；take() 不会把它再吐一遍。
      // 发失败走 fail() 放回队里，键不变。
      attempts: 1,
      state: "taken",
      lastError: null,
    };
    this.state.slots.push(slot);
    this.state.lastActivityMs = observedAt.getTime();
    await this.persist();
    return this.toSlot(slot);
  }

  /** 记一次"我看到了活动"，报告里据此区分"没事可做"与"在干活"。 */
  async noteActivity(at?: Date): Promise<void> {
    const observedAt = at ?? this.now();
    this.state.lastActivityMs = observedAt.getTime();
    await this.persist();
  }

  /** 服务端确认收到。同一个键重复 ack 不报错——重放本来就会撞上。 */
  async ack(slotKey: string): Promise<boolean> {
    const slot = this.state.slots.find((candidate) => candidate.slotKey === slotKey);
    if (slot === undefined) return false;
    if (slot.state === "acked") return true;
    slot.state = "acked";
    slot.lastError = null;
    if (slot.kind === "period" && slot.index >= this.state.nextIndex) {
      this.state.nextIndex = slot.index + 1;
    }
    await this.prune();
    await this.persist();
    return true;
  }

  /**
   * 发送失败。丢回队里等下一次 take，键不变。
   * 试满 MAX_SLOT_ATTEMPTS 之后标记 abandoned 并留痕——不能永远堵在队首。
   */
  async fail(slotKey: string, reason: string): Promise<SlotState | null> {
    const slot = this.state.slots.find((candidate) => candidate.slotKey === slotKey);
    if (slot === undefined) return null;
    if (slot.state === "acked") return "acked";
    slot.lastError = reason.slice(0, 200);
    if (slot.attempts >= MAX_SLOT_ATTEMPTS) {
      slot.state = "abandoned";
      if (slot.kind === "period" && slot.index >= this.state.nextIndex) {
        this.state.nextIndex = slot.index + 1;
      }
    } else {
      slot.state = "pending";
    }
    await this.persist();
    return slot.state;
  }

  /** 还没被确认的槽（含已放弃的，排障要看）。 */
  pending(): StoredSlot[] {
    return this.state.slots
      .filter((slot) => slot.state !== "acked")
      .sort((left, right) => left.dueAtMs - right.dueAtMs)
      .map((slot) => ({ ...slot }));
  }

  /**
   * 关钟。运行终态之后定时器必须停——否则一条已被取消的运行
   * 会继续每五分钟往控制面写"进度"，看起来像还在跑。
   */
  async close(reason: string): Promise<boolean> {
    if (this.state.closed !== null) return false;
    this.state.closed = { reason: reason.slice(0, 200), atMs: this.now().getTime() };
    await this.persist();
    return true;
  }

  status(now?: Date): ClockStatus {
    const at = now ?? this.now();
    const pending = this.state.slots.filter(
      (slot) => slot.state === "pending" || slot.state === "taken",
    ).length;
    const acked = this.state.slots.filter((slot) => slot.state === "acked").length;
    const abandoned = this.state.slots.filter((slot) => slot.state === "abandoned").length;
    const nextIndex = this.state.nextIndex;
    return {
      runId: this.runId,
      anchor: this.anchor,
      intervalMs: this.state.intervalMs,
      nextIndex,
      nextDueAt: this.nextDueAt(),
      milestoneSeq: this.state.milestoneSeq,
      pending,
      acked,
      abandoned,
      closed: this.state.closed,
    };
  }

  snapshot(): ClockState {
    return JSON.parse(JSON.stringify(this.state)) as ClockState;
  }

  /* ---------------------------------------------------------------- */

  /**
   * 把 now 之前到点的周期槽补进来。
   * 断线一小时回来，这里一次补 12 个——按序号发，服务端按 slotKey 去重。
   */
  private pushDuePeriods(at: Date): boolean {
    const before = this.state.nextIndex;
    const index = periodIndexAt(this.anchor, this.state.intervalMs, at);
    while (this.state.nextIndex <= index) {
      const slotIndex = this.state.nextIndex;
      const key = buildSlotKey(this.runId, slotIndex);
      if (!this.state.slots.some((slot) => slot.slotKey === key)) {
        this.state.slots.push({
          slotKey: key,
          kind: "period",
          index: slotIndex,
          dueAtMs: periodStart(this.anchor, this.state.intervalMs, slotIndex).getTime(),
          observedAtMs: 0,
          attempts: 0,
          state: "pending",
          lastError: null,
        });
      }
      this.state.nextIndex = slotIndex + 1;
    }
    // 缓存上限：断线一天会产生 288 个槽，全留着没有意义——最老的几个
    // 早就不代表当前进度了。丢掉最老的、还没被确认的周期槽，但要留痕，
    // 而且不回收它们的序号：序号必须继续往前走。
    const open = this.state.slots
      .filter((slot) => slot.kind === "period" && (slot.state === "pending" || slot.state === "taken"))
      .sort((left, right) => left.dueAtMs - right.dueAtMs);
    const overflow = open.length - MAX_CACHED_SLOTS;
    for (let drop = 0; drop < overflow; drop += 1) {
      const victim = open[drop];
      if (victim === undefined) break;
      victim.state = "abandoned";
      victim.lastError = "cached-limit";
    }
    return this.state.nextIndex !== before;
  }

  private toSlot(slot: StoredSlot): ReportSlot {
    const dueAt = new Date(slot.dueAtMs);
    const observedAt = new Date(slot.observedAtMs);
    const lateByMs = Math.max(0, observedAt.getTime() - slot.dueAtMs);
    return {
      slotKey: slot.slotKey,
      kind: slot.kind,
      index: slot.index,
      dueAt,
      observedAt,
      lateByMs,
      late: lateByMs > HEALTHY_SETTLE_MS,
      attempt: Math.max(1, slot.attempts),
      activitySeen: this.state.lastActivityMs !== null && this.state.lastActivityMs > slot.dueAtMs - this.state.intervalMs,
      idleMs: this.state.lastActivityMs === null ? null : Math.max(0, observedAt.getTime() - this.state.lastActivityMs),
    };
  }

  /** 已确认的槽留最近一批就够，日志不该无限长。 */
  private async prune(): Promise<void> {
    if (this.state.slots.length <= MAX_CACHED_SLOTS) return;
    const acked = this.state.slots
      .filter((slot) => slot.state === "acked")
      .sort((left, right) => left.dueAtMs - right.dueAtMs);
    const overflow = this.state.slots.length - MAX_CACHED_SLOTS;
    if (overflow <= 0 || acked.length === 0) return;
    const victims = new Set(acked.slice(0, Math.min(overflow, acked.length)).map((slot) => slot.slotKey));
    this.state.slots = this.state.slots.filter((slot) => !victims.has(slot.slotKey));
  }

  /** 串行落盘：并发 take 不该互相覆盖文件。 */
  private persist(): Promise<void> {
    const store = this.store;
    if (store === null) return Promise.resolve();
    const body = this.snapshot();
    this.queue = this.queue.then(async () => {
      try {
        await store.save(body);
      } catch (error) {
        throw new ReportClockError("io-failed", `回报时钟状态写盘失败：${(error as Error).message}`, {
          runId: this.runId,
        });
      }
    });
    return this.queue;
  }
}

/**
 * 工单里的入口名：`reportClock(serverStartedAt, interval = 300s)`。
 * 恢复场景用 `ReportClock.restore`。
 */
export function reportClock(options: ReportClockOptions): ReportClock {
  const runId = assertRunId(options.runId);
  const anchor = assertInstant(options.serverStartedAt, "serverStartedAt");
  const intervalMs = assertInterval(options.intervalMs);
  return new ReportClock(runId, anchor, intervalMs, {
    now: options.now,
    store: options.store,
  });
}

/* ------------------------------------------------------------------ */
/* 落盘实现：一个文件一个 run                                          */
/* ------------------------------------------------------------------ */

export interface ClockFs {
  readFile(path: string): Promise<string>;
  writeFileAtomic(path: string, body: string): Promise<void>;
}

/** 文件名里的人间可读部分只作排障用，不是身份。 */
export function clockPath(dir: string, runId: string): string {
  const digest = createHash("sha256").update(runId).digest("hex").slice(0, 12);
  return `${dir.replace(/\/+$/, "")}/${runId}-${digest}.clock.json`;
}

export function fileStore(fs: ClockFs, dir: string): ReportClockStore {
  return {
    async load(runId: string): Promise<ClockState | null> {
      try {
        const body = await fs.readFile(clockPath(dir, runId));
        return parseClockState(JSON.parse(body));
      } catch {
        // 不存在、读不了、不是 JSON——都按"没有状态"处理，从锚点重来。
        return null;
      }
    },
    async save(state: ClockState): Promise<void> {
      await fs.writeFileAtomic(clockPath(dir, state.runId), JSON.stringify(state, null, 2));
    },
  };
}
