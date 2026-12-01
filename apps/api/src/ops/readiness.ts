/**
 * 部署就绪与运维指标。
 *
 * 这个模块只做一件事：**把散在各张表里的「现在还好吗」汇总成一份可以告警的读数**。
 * 它不修任何东西，也不做任何决定。告警阈值是配置（`infra/ops/alerts.yml`），
 * 读数本身是事实。
 *
 * 四条规则决定了它的形状：
 *
 * 1. **每一项都是只读汇总，且必须能在数据库连不上时回答。**
 *    运维系统最有价值的一刻恰恰是数据库挂了的那一刻。如果汇总脚本在第一步就抛异常，
 *    人就只能看到「脚本崩了」，而不是「数据库连不上」。所以采集分成若干独立探测，
 *    每一个自己吞掉自己的失败并留下原因，整份读数永远能返回。
 *
 * 2. **「有实例」不等于「有实例能用」。** 注册了三个 harness 实例、三个都 `unavailable`，
 *    在「实例数」这个指标上看起来完全健康。所以 ready 与 enabled 分开计数，告警看的是后者。
 *
 * 3. **槽位占用必须把 held 的 run 一起算进去。** 租约过期不会自动让座（RP-Q06 的结论），
 *    一条 `reconcile_state='held'` 却没有活动租约的 run 仍然占着机器。只看
 *    `run_leases WHERE state='active'` 会得出「还有空位」，而机器上其实躺着一个幽灵容器。
 *
 * 4. **备份的「成功」只认发布标记。** RP-O01 的约定是：没有 `BACKUP.READY` 的目录不是备份。
 *    这里照同一条规则读，绝不用「目录存在」或「manifest 写得挺完整」来推断备份可用。
 *
 * 本模块不做的事：
 *  - 不触发备份。调度归 `infra/ops/backup.timer`（RP-O05），执行归 `create-backup.sh`（RP-O01）。
 *  - 不写任何表。读接口被反复调用是常态，一个会写库的探针迟早会把审计刷满。
 *  - 不判断工单能不能派。那是 RP-W08 的 `DISPATCH_BLOCKER_CODES`。
 */

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Pool } from "pg";

import { ApiError, apiError } from "../http/errors.ts";

/* ================================================================== */
/* 词表与常量                                                          */
/* ================================================================== */

/** 整份读数的结论。只有三种，`unknown` 用 blocked 表达（连不上就是不能上线）。 */
export const READINESS_STATES = ["ready", "degraded", "blocked"] as const;
export type ReadinessState = (typeof READINESS_STATES)[number];

export const ALERT_SEVERITIES = ["info", "warning", "critical"] as const;
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number];

/**
 * 告警码。每一个都对应一条「有人需要看一眼」的事实，而不是一个统计量。
 * 与 `infra/ops/alerts.yml` 的 `alerts[].code` 一一对应，测试会核对两边。
 */
export const ALERT_CODES = [
  "database-unreachable",
  "no-enabled-instance",
  "no-ready-instance",
  "queue-backlog",
  "oldest-queued-too-old",
  "capacity-exhausted",
  "expired-lease-unreconciled",
  "held-run-unreconciled",
  "report-lag",
  "artifact-store-usage-high",
  "disk-usage-high",
  "backup-never-run",
  "backup-failed",
  "backup-stale",
] as const;
export type AlertCode = (typeof ALERT_CODES)[number];

/** 备份目录里的发布标记。没有它，那个目录就不是一份备份（RP-O01）。 */
export const BACKUP_READY_MARKER = "BACKUP.READY";
export const BACKUP_MANIFEST_FILE = "manifest.json";

/** 备份账本里最多回看几份。够判断「最近一次成功」即可，扫全量没有意义。 */
export const MAX_BACKUPS_INSPECTED = 20;

/**
 * 阈值默认值。`infra/ops/alerts.yml` 里写的是同一组数，测试会核对。
 *
 * 这些数不是「最佳实践」，是这张部署的现状：
 *  - 队列 25：单机 `max_runs=2`，25 条排队意味着大约一整天的量堆着没动；
 *  - 最老排队 30 分钟：协调周期以分钟计，半小时还没人领就是卡住了；
 *  - 报告迟延 15 分钟：回报周期 5 分钟（RP-R02），三个周期没消息就不再是网络抖动；
 *  - 备份 36 小时：每天一次，容一次失败与一次延迟；
 *  - 磁盘 85%：PostgreSQL 与制品目录共享一块盘，超过之后 VACUUM 会开始失败。
 */
export const DEFAULT_READINESS_THRESHOLDS = {
  queueBacklog: 25,
  oldestQueuedMs: 30 * 60_000,
  reportLagMs: 15 * 60_000,
  backupMaxAgeMs: 36 * 60 * 60_000,
  diskUsedRatioMax: 0.85,
  artifactBytesMax: 40 * 1024 * 1024 * 1024,
} as const;

export type ReadinessThresholds = {
  readonly [K in keyof typeof DEFAULT_READINESS_THRESHOLDS]: number;
};

/* ================================================================== */
/* 类型                                                                */
/* ================================================================== */

export interface HarnessCounts {
  /** 登记在册并且 `enabled` 的实例数。 */
  readonly enabledInstances: number;
  /** 其中 `harness_instance_health.status = 'ready'` 的数量。 */
  readonly readyInstances: number;
  /** `degraded` 或 `unavailable` 的数量。`unknown` 不计入：它只是还没探过。 */
  readonly unhealthyInstances: number;
  /** 从来没探过（没有 health 行，或状态还是 `unknown`）的数量。 */
  readonly unprobedInstances: number;
}

export interface QueueCounts {
  readonly queued: number;
  readonly claimed: number;
  readonly running: number;
  readonly stopping: number;
  /** 最早一条排队 run 的入队时刻；队列空时为 null。 */
  readonly oldestQueuedAt: string | null;
  /** 以读数时刻为准的等待毫秒数。 */
  readonly oldestQueuedAgeMs: number | null;
}

export interface CapacityCounts {
  readonly maxRuns: number;
  /** `run_leases WHERE state = 'active'` 的行数。 */
  readonly activeLeases: number;
  /** `runs.reconcile_state = 'held'` 的条数（可能没有活动租约）。 */
  readonly heldRuns: number;
  /**
   * 真正占着座位的数量：活动租约 **并上** held 的 run。
   * 后者在租约被别的路径撤销过时不再计入 activeLeases，但机器确实还在跑。
   */
  readonly occupied: number;
  readonly available: number;
}

export interface LeaseCounts {
  readonly active: number;
  /** 已经过了 `lease_until` 但还没有对账结论的。 */
  readonly expiredActive: number;
  /** 最早一条过期租约的到期时刻。 */
  readonly oldestExpiredAt: string | null;
}

export interface ReportCounts {
  /** 在跑但超过阈值没有新进度的 run 数。 */
  readonly runsBehind: number;
  /** 全库最新一条进度报告的 `recorded_at`；一条都没有时为 null。 */
  readonly latestReportAt: string | null;
  /** 距最新报告的毫秒数；没有报告时为 null。 */
  readonly lagMs: number | null;
}

export interface ArtifactCounts {
  readonly readyArtifacts: number;
  readonly readyBytes: number;
}

export interface DiskCounts {
  readonly freeBytes: number | null;
  readonly totalBytes: number | null;
  /** 已用比例 0–1；拿不到时为 null（而不是 0，0 会被读成「空间充足」）。 */
  readonly usedRatio: number | null;
}

export interface BackupRecord {
  readonly backupId: string;
  readonly completedAt: string | null;
  readonly complete: boolean;
  /** manifest 里 `issues[].kind` 的集合，去重后按字母序。 */
  readonly issueKinds: readonly string[];
  readonly artifactCount: number;
}

export interface BackupStatus {
  /** 最近一次完整发布的备份；一份都没有时为 null。 */
  readonly latest: BackupRecord | null;
  /** 距最近一次成功备份的毫秒数；没有备份时为 null。 */
  readonly ageMs: number | null;
  /** 扫到的备份目录数（含不完整的），封顶 `MAX_BACKUPS_INSPECTED`。 */
  readonly inspected: number;
  /** 读目录失败时的原因。读不到不等于没有备份，但也不能假装有。 */
  readonly probeError: string | null;
}

export interface ReadinessSnapshot {
  readonly observedAt: string;
  readonly database: { readonly reachable: boolean; readonly detail: string | null };
  readonly harness: HarnessCounts;
  readonly queue: QueueCounts;
  readonly capacity: CapacityCounts;
  readonly leases: LeaseCounts;
  readonly reports: ReportCounts;
  readonly artifacts: ArtifactCounts;
  readonly disk: DiskCounts;
  readonly backup: BackupStatus;
}

export interface ReadinessAlert {
  readonly code: AlertCode;
  readonly severity: AlertSeverity;
  readonly summary: string;
  /** 触发它的实际数值，便于直接贴进告警正文而不必再查一次。 */
  readonly values: Readonly<Record<string, string | number | boolean | null>>;
}

export interface ReadinessReport {
  readonly state: ReadinessState;
  readonly alerts: readonly ReadinessAlert[];
  readonly snapshot: ReadinessSnapshot;
}

/** 磁盘探测。默认不探测：容器里 `statfs` 的宿主盘与制品盘并非同一块。 */
export interface DiskProbe {
  probe(path: string): Promise<{ freeBytes: number; totalBytes: number }>;
}

export interface ReadinessDeps {
  readonly pool: Pick<Pool, "query">;
  readonly now?: () => Date;
  /** 备份根目录；为 null 时备份一项整体判为「从未运行」。 */
  readonly backupRoot?: string | null;
  readonly disk?: DiskProbe;
  /** 给磁盘探测用的路径，通常是制品根目录。 */
  readonly diskPath?: string;
  /** 注入式文件系统，测试用。 */
  readonly fs?: {
    readdir(path: string): Promise<string[]>;
    readFile(path: string, encoding: "utf8"): Promise<string>;
  };
  readonly thresholds?: Partial<ReadinessThresholds>;
}

/* ================================================================== */
/* 小工具                                                              */
/* ================================================================== */

function iso(value: Date): string {
  return value.toISOString();
}

function asDate(raw: unknown, field: string): Date {
  const date = raw instanceof Date ? raw : new Date(String(raw));
  if (Number.isNaN(date.getTime())) {
    throw apiError.internal(`读数里的 ${field} 不是一个时间`);
  }
  return date;
}

function count(raw: unknown): number {
  const value = Number(raw ?? 0);
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function resolveThresholds(overrides?: Partial<ReadinessThresholds>): ReadinessThresholds {
  const merged = { ...DEFAULT_READINESS_THRESHOLDS, ...(overrides ?? {}) };
  for (const [key, value] of Object.entries(merged)) {
    if (!Number.isFinite(value) || value <= 0) {
      throw apiError.validation(`阈值 ${key} 必须是正数`, { field: key });
    }
  }
  return merged as ReadinessThresholds;
}

/* ================================================================== */
/* 各类计数                                                            */
/* ================================================================== */

async function readHarness(deps: ReadinessDeps): Promise<HarnessCounts> {
  const result = await deps.pool.query(
    `SELECT
        count(*) FILTER (WHERE i.enabled) AS enabled,
        count(*) FILTER (WHERE i.enabled AND h.status = 'ready') AS ready,
        count(*) FILTER (WHERE i.enabled AND h.status IN ('degraded', 'unavailable')) AS unhealthy,
        count(*) FILTER (WHERE i.enabled AND (h.status IS NULL OR h.status = 'unknown')) AS unprobed
       FROM harness_instances i
       LEFT JOIN harness_instance_health h ON h.instance_id = i.id`,
  );
  const row = result.rows[0] ?? {};
  return {
    enabledInstances: count(row.enabled),
    readyInstances: count(row.ready),
    unhealthyInstances: count(row.unhealthy),
    unprobedInstances: count(row.unprobed),
  };
}

async function readQueue(deps: ReadinessDeps, at: Date): Promise<QueueCounts> {
  const result = await deps.pool.query(
    `SELECT state, count(*) AS total, min(enqueued_at) AS oldest
       FROM runs
      WHERE state IN ('queued', 'claimed', 'running', 'stopping')
      GROUP BY state`,
  );
  const byState = new Map<string, { total: number; oldest: Date | null }>();
  for (const row of result.rows as Array<{ state: string; total: string; oldest: Date | null }>) {
    byState.set(row.state, {
      total: count(row.total),
      oldest: row.oldest === null ? null : asDate(row.oldest, "runs.enqueued_at"),
    });
  }
  const queued = byState.get("queued");
  const oldestQueuedAt = queued?.oldest ?? null;
  return {
    queued: queued?.total ?? 0,
    claimed: byState.get("claimed")?.total ?? 0,
    running: byState.get("running")?.total ?? 0,
    stopping: byState.get("stopping")?.total ?? 0,
    oldestQueuedAt: oldestQueuedAt === null ? null : iso(oldestQueuedAt),
    oldestQueuedAgeMs: oldestQueuedAt === null ? null : at.getTime() - oldestQueuedAt.getTime(),
  };
}

async function readCapacity(deps: ReadinessDeps): Promise<CapacityCounts> {
  const capacity = await deps.pool.query("SELECT max_runs FROM runner_capacity WHERE id");
  const maxRuns = count((capacity.rows[0] as { max_runs?: unknown } | undefined)?.max_runs);
  const leases = await deps.pool.query(
    "SELECT count(*) AS total FROM run_leases WHERE state = 'active'",
  );
  const activeLeases = count((leases.rows[0] as { total?: unknown } | undefined)?.total);
  const held = await deps.pool.query(
    `SELECT count(*) AS total FROM runs r
      WHERE r.reconcile_state = 'held'
        AND NOT EXISTS (
          SELECT 1 FROM run_leases l WHERE l.run_id = r.id AND l.state = 'active'
        )`,
  );
  const heldRuns = count((held.rows[0] as { total?: unknown } | undefined)?.total);
  const occupied = activeLeases + heldRuns;
  return {
    maxRuns,
    activeLeases,
    heldRuns,
    occupied,
    available: Math.max(0, maxRuns - occupied),
  };
}

async function readLeases(deps: ReadinessDeps): Promise<LeaseCounts> {
  const result = await deps.pool.query(
    `SELECT
        count(*) FILTER (WHERE state = 'active') AS active,
        count(*) FILTER (WHERE state = 'active' AND lease_until <= now()) AS expired,
        min(lease_until) FILTER (WHERE state = 'active' AND lease_until <= now()) AS oldest
       FROM run_leases`,
  );
  const row = (result.rows[0] ?? {}) as { active?: unknown; expired?: unknown; oldest?: Date | null };
  return {
    active: count(row.active),
    expiredActive: count(row.expired),
    oldestExpiredAt: row.oldest === null || row.oldest === undefined ? null : iso(asDate(row.oldest, "run_leases.lease_until")),
  };
}

async function readReports(deps: ReadinessDeps, at: Date, lagMs: number): Promise<ReportCounts> {
  const behind = await deps.pool.query(
    `SELECT count(*) AS total FROM runs r
      WHERE r.state IN ('running', 'stopping')
        AND NOT EXISTS (
          SELECT 1 FROM run_progress_reports p
           WHERE p.run_id = r.id
             AND p.recorded_at > now() - ($1::double precision * interval '1 millisecond')
        )`,
    [lagMs],
  );
  const latest = await deps.pool.query("SELECT max(recorded_at) AS latest FROM run_progress_reports");
  const raw = (latest.rows[0] as { latest?: Date | null } | undefined)?.latest ?? null;
  const latestReportAt = raw === null ? null : asDate(raw, "run_progress_reports.recorded_at");
  return {
    runsBehind: count((behind.rows[0] as { total?: unknown } | undefined)?.total),
    latestReportAt: latestReportAt === null ? null : iso(latestReportAt),
    lagMs: latestReportAt === null ? null : at.getTime() - latestReportAt.getTime(),
  };
}

async function readArtifacts(deps: ReadinessDeps): Promise<ArtifactCounts> {
  const result = await deps.pool.query(
    `SELECT count(*) AS total, coalesce(sum(byte_size), 0) AS bytes
       FROM artifacts WHERE state = 'ready'`,
  );
  const row = (result.rows[0] ?? {}) as { total?: unknown; bytes?: unknown };
  return { readyArtifacts: count(row.total), readyBytes: count(row.bytes) };
}

async function readDisk(deps: ReadinessDeps): Promise<DiskCounts> {
  if (deps.disk === undefined || deps.diskPath === undefined) {
    return { freeBytes: null, totalBytes: null, usedRatio: null };
  }
  try {
    const reading = await deps.disk.probe(deps.diskPath);
    const total = reading.totalBytes;
    const free = reading.freeBytes;
    if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(free)) {
      return { freeBytes: null, totalBytes: null, usedRatio: null };
    }
    return { freeBytes: free, totalBytes: total, usedRatio: 1 - free / total };
  } catch {
    // 盘读不到就是未知，不是「满」也不是「空」。
    return { freeBytes: null, totalBytes: null, usedRatio: null };
  }
}

interface ManifestShape {
  backupId?: unknown;
  completedAt?: unknown;
  complete?: unknown;
  issues?: unknown;
}

function parseManifest(backupId: string, raw: string): BackupRecord {
  const parsed = JSON.parse(raw) as ManifestShape;
  const issues = Array.isArray(parsed.issues) ? parsed.issues : [];
  const kinds = new Set<string>();
  for (const issue of issues) {
    if (issue !== null && typeof issue === "object") {
      const kind = (issue as { kind?: unknown }).kind;
      if (typeof kind === "string" && kind.length > 0) kinds.add(kind);
    }
  }
  const artifacts = Array.isArray((parsed as { artifacts?: unknown }).artifacts)
    ? ((parsed as { artifacts: unknown[] }).artifacts.length)
    : 0;
  return {
    backupId,
    completedAt: typeof parsed.completedAt === "string" ? parsed.completedAt : null,
    complete: parsed.complete === true,
    issueKinds: [...kinds].sort(),
    artifactCount: artifacts,
  };
}

async function readBackup(deps: ReadinessDeps, at: Date): Promise<BackupStatus> {
  const root = deps.backupRoot ?? null;
  if (root === null) {
    return { latest: null, ageMs: null, inspected: 0, probeError: null };
  }
  const fs = deps.fs ?? { readdir, readFile };
  let entries: string[];
  try {
    entries = await fs.readdir(root);
  } catch (error) {
    return {
      latest: null,
      ageMs: null,
      inspected: 0,
      probeError: (error as NodeJS.ErrnoException).code ?? "readdir-failed",
    };
  }
  const candidates = entries.filter((name) => !name.startsWith(".")).sort().reverse();
  let inspected = 0;
  let latest: BackupRecord | null = null;
  for (const name of candidates) {
    if (inspected >= MAX_BACKUPS_INSPECTED) break;
    const directory = join(root, name);
    try {
      // 发布标记是唯一的「这是备份」证据；目录存在只说明有人跑过。
      await fs.readFile(join(directory, BACKUP_READY_MARKER), "utf8");
    } catch {
      continue;
    }
    inspected += 1;
    try {
      const manifest = await fs.readFile(join(directory, BACKUP_MANIFEST_FILE), "utf8");
      const record = parseManifest(name, manifest);
      if (record.complete) {
        latest = record;
        break;
      }
      // 不完整的备份不算「最近一次成功」，但也要继续往前找。
    } catch {
      continue;
    }
  }
  const completedAt = latest?.completedAt ?? null;
  const when = completedAt === null ? null : new Date(completedAt);
  const valid = when !== null && !Number.isNaN(when.getTime());
  return {
    latest,
    ageMs: valid ? at.getTime() - (when as Date).getTime() : null,
    inspected,
    probeError: null,
  };
}

/* ================================================================== */
/* 采集                                                                */
/* ================================================================== */

/**
 * 采集一份读数。**永远返回**，每一项自己承担失败：
 * 数据库连不上时把整份读数标成不可达，其余项留零，告警里只有一条 critical。
 */
export async function readReadiness(deps: ReadinessDeps): Promise<ReadinessSnapshot> {
  const at = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(at.getTime())) {
    throw apiError.internal("读数时刻不是一个时间");
  }
  const thresholds = resolveThresholds(deps.thresholds);

  const empty: HarnessCounts = {
    enabledInstances: 0,
    readyInstances: 0,
    unhealthyInstances: 0,
    unprobedInstances: 0,
  };
  const emptyQueue: QueueCounts = {
    queued: 0,
    claimed: 0,
    running: 0,
    stopping: 0,
    oldestQueuedAt: null,
    oldestQueuedAgeMs: null,
  };
  const emptyCapacity: CapacityCounts = {
    maxRuns: 0,
    activeLeases: 0,
    heldRuns: 0,
    occupied: 0,
    available: 0,
  };
  const emptyLeases: LeaseCounts = { active: 0, expiredActive: 0, oldestExpiredAt: null };
  const emptyReports: ReportCounts = { runsBehind: 0, latestReportAt: null, lagMs: null };
  const emptyArtifacts: ArtifactCounts = { readyArtifacts: 0, readyBytes: 0 };
  const emptyDisk: DiskCounts = { freeBytes: null, totalBytes: null, usedRatio: null };

  // 备份与磁盘不依赖数据库：数据库挂了，人反而更想知道备份还好不好。
  const [backup, disk] = await Promise.all([readBackup(deps, at), readDisk(deps)]);

  try {
    const [harness, queue, capacity, leases, reports, artifacts] = await Promise.all([
      readHarness(deps),
      readQueue(deps, at),
      readCapacity(deps),
      readLeases(deps),
      readReports(deps, at, thresholds.reportLagMs),
      readArtifacts(deps),
    ]);
    return {
      observedAt: iso(at),
      database: { reachable: true, detail: null },
      harness,
      queue,
      capacity,
      leases,
      reports,
      artifacts,
      disk,
      backup,
    };
  } catch (error) {
    return {
      observedAt: iso(at),
      database: {
        reachable: false,
        detail: error instanceof ApiError ? error.message : (error as Error).message,
      },
      harness: empty,
      queue: emptyQueue,
      capacity: emptyCapacity,
      leases: emptyLeases,
      reports: emptyReports,
      artifacts: emptyArtifacts,
      disk,
      backup,
    };
  }
}

/* ================================================================== */
/* 判定                                                                */
/* ================================================================== */

function alert(
  code: AlertCode,
  severity: AlertSeverity,
  summary: string,
  values: Readonly<Record<string, string | number | boolean | null>>,
): ReadinessAlert {
  return { code, severity, summary, values };
}

/**
 * 把读数变成告警列表。纯函数：同一份读数永远得到同一组告警，
 * 调它不会改变任何东西，也就不会因为多调了一次而报警。
 */
export function evaluateReadiness(
  snapshot: ReadinessSnapshot,
  overrides?: Partial<ReadinessThresholds>,
): ReadinessReport {
  const thresholds = resolveThresholds(overrides);
  const alerts: ReadinessAlert[] = [];

  if (!snapshot.database.reachable) {
    alerts.push(
      alert("database-unreachable", "critical", "数据库连不上，控制面无法工作。", {
        detail: snapshot.database.detail,
      }),
    );
  } else {
    if (snapshot.harness.enabledInstances === 0) {
      alerts.push(
        alert("no-enabled-instance", "critical", "没有启用的 harness 实例，任何工单都派不出去。", {
          enabled: snapshot.harness.enabledInstances,
        }),
      );
    } else if (snapshot.harness.readyInstances === 0) {
      alerts.push(
        alert(
          "no-ready-instance",
          "critical",
          "启用的 harness 实例没有一个处于 ready，领取会在健康检查处被拒。",
          {
            enabled: snapshot.harness.enabledInstances,
            ready: snapshot.harness.readyInstances,
            unhealthy: snapshot.harness.unhealthyInstances,
            unprobed: snapshot.harness.unprobedInstances,
          },
        ),
      );
    }

    if (snapshot.queue.queued > thresholds.queueBacklog) {
      alerts.push(
        alert("queue-backlog", "warning", `排队 ${snapshot.queue.queued} 条，超过阈值。`, {
          queued: snapshot.queue.queued,
          threshold: thresholds.queueBacklog,
        }),
      );
    }
    if (
      snapshot.queue.oldestQueuedAgeMs !== null &&
      snapshot.queue.oldestQueuedAgeMs > thresholds.oldestQueuedMs
    ) {
      alerts.push(
        alert("oldest-queued-too-old", "warning", "最老的一条排队等待过久，可能没人能领。", {
          oldestQueuedAt: snapshot.queue.oldestQueuedAt,
          ageMs: snapshot.queue.oldestQueuedAgeMs,
          threshold: thresholds.oldestQueuedMs,
        }),
      );
    }

    if (snapshot.capacity.occupied >= snapshot.capacity.maxRuns && snapshot.capacity.maxRuns > 0) {
      alerts.push(
        alert("capacity-exhausted", "warning", "槽位已满，新的派工要等有人退出。", {
          occupied: snapshot.capacity.occupied,
          maxRuns: snapshot.capacity.maxRuns,
          held: snapshot.capacity.heldRuns,
        }),
      );
    }

    if (snapshot.leases.expiredActive > 0) {
      alerts.push(
        alert("expired-lease-unreconciled", "warning", "有过期未对账的租约；它们仍占着槽位。", {
          expired: snapshot.leases.expiredActive,
          oldestExpiredAt: snapshot.leases.oldestExpiredAt,
        }),
      );
    }
    if (snapshot.capacity.heldRuns > 0) {
      alerts.push(
        alert(
          "held-run-unreconciled",
          "critical",
          "有 run 停在 held 等退出证明；在拿到证据之前它一直占着机器。",
          { held: snapshot.capacity.heldRuns },
        ),
      );
    }

    if (snapshot.reports.runsBehind > 0) {
      alerts.push(
        alert("report-lag", "warning", "有在跑的 run 超过一个回报周期没有新进度。", {
          runsBehind: snapshot.reports.runsBehind,
          latestReportAt: snapshot.reports.latestReportAt,
          lagMs: snapshot.reports.lagMs,
          threshold: thresholds.reportLagMs,
        }),
      );
    }

    if (snapshot.artifacts.readyBytes > thresholds.artifactBytesMax) {
      alerts.push(
        alert("artifact-store-usage-high", "warning", "制品占用超过阈值。", {
          bytes: snapshot.artifacts.readyBytes,
          threshold: thresholds.artifactBytesMax,
        }),
      );
    }
  }

  if (snapshot.disk.usedRatio !== null && snapshot.disk.usedRatio > thresholds.diskUsedRatioMax) {
    alerts.push(
      alert("disk-usage-high", "critical", "磁盘使用率过高，写库与写制品都会失败。", {
        usedRatio: Number(snapshot.disk.usedRatio.toFixed(4)),
        threshold: thresholds.diskUsedRatioMax,
      }),
    );
  }

  if (snapshot.backup.probeError !== null) {
    alerts.push(
      alert("backup-failed", "critical", "读不到备份目录，无法确认最近一次备份是否可用。", {
        probeError: snapshot.backup.probeError,
      }),
    );
  } else if (snapshot.backup.latest === null) {
    alerts.push(
      alert("backup-never-run", "critical", "没有任何一份完整备份。", {
        inspected: snapshot.backup.inspected,
      }),
    );
  } else if (snapshot.backup.ageMs !== null && snapshot.backup.ageMs > thresholds.backupMaxAgeMs) {
    alerts.push(
      alert("backup-stale", "warning", "最近一次成功备份已经过期。", {
        backupId: snapshot.backup.latest.backupId,
        ageMs: snapshot.backup.ageMs,
        threshold: thresholds.backupMaxAgeMs,
      }),
    );
  }
  if (snapshot.backup.latest !== null && !snapshot.backup.latest.complete) {
    alerts.push(
      alert("backup-failed", "critical", "最近一次备份没有完整发布。", {
        backupId: snapshot.backup.latest.backupId,
        issues: snapshot.backup.latest.issueKinds.join(","),
      }),
    );
  }

  const severity = alerts.some((entry) => entry.severity === "critical")
    ? "blocked"
    : alerts.some((entry) => entry.severity === "warning")
      ? "degraded"
      : "ready";

  return { state: severity, alerts, snapshot };
}

/** 一次调用拿到「读数 + 判定」。路由层用它，测试也用它。 */
export async function checkReadiness(
  deps: ReadinessDeps,
): Promise<ReadinessReport> {
  const snapshot = await readReadiness(deps);
  return evaluateReadiness(snapshot, deps.thresholds);
}

/* ================================================================== */
/* 指标文本                                                            */
/* ================================================================== */

/**
 * 按 Prometheus 文本格式输出。只输出数值，不输出任何活动内容：
 * 工单标题、报告正文、仓库地址都不该出现在指标里——指标会被长期保存，
 * 而这些东西的保留规则完全不一样。
 */
export function metricsLines(snapshot: ReadinessSnapshot): string[] {
  const lines: string[] = [];
  const gauge = (name: string, help: string, value: number | null): void => {
    lines.push(`# HELP ${name} ${help}`);
    lines.push(`# TYPE ${name} gauge`);
    // 未知就干脆不输出这一行：0 会被读成「健康」。
    if (value !== null && Number.isFinite(value)) lines.push(`${name} ${value}`);
  };

  gauge("rotaryphone_database_reachable", "1 when the control-plane database answered.", snapshot.database.reachable ? 1 : 0);
  gauge("rotaryphone_harness_instances_enabled", "Registered harness instances with enabled = true.", snapshot.harness.enabledInstances);
  gauge("rotaryphone_harness_instances_ready", "Enabled instances whose health is ready.", snapshot.harness.readyInstances);
  gauge("rotaryphone_harness_instances_unhealthy", "Enabled instances that are degraded or unavailable.", snapshot.harness.unhealthyInstances);
  gauge("rotaryphone_harness_instances_unprobed", "Enabled instances never probed.", snapshot.harness.unprobedInstances);
  gauge("rotaryphone_runs_queued", "Runs waiting to be claimed.", snapshot.queue.queued);
  gauge("rotaryphone_runs_running", "Runs the native side has accepted.", snapshot.queue.running);
  gauge("rotaryphone_runs_stopping", "Runs with a stop request in flight.", snapshot.queue.stopping);
  gauge("rotaryphone_queue_oldest_age_seconds", "Age of the oldest queued run.", snapshot.queue.oldestQueuedAgeMs === null ? null : Math.round(snapshot.queue.oldestQueuedAgeMs / 1000));
  gauge("rotaryphone_capacity_max_runs", "Configured host capacity.", snapshot.capacity.maxRuns);
  gauge("rotaryphone_capacity_occupied", "Slots held by active leases plus held runs.", snapshot.capacity.occupied);
  gauge("rotaryphone_capacity_available", "Slots still free.", snapshot.capacity.available);
  gauge("rotaryphone_leases_active", "Active leases.", snapshot.leases.active);
  gauge("rotaryphone_leases_expired", "Active leases whose window has passed.", snapshot.leases.expiredActive);
  gauge("rotaryphone_runs_held", "Runs held awaiting an exit proof.", snapshot.capacity.heldRuns);
  gauge("rotaryphone_runs_report_lagging", "Running runs with no recent progress report.", snapshot.reports.runsBehind);
  gauge("rotaryphone_progress_age_seconds", "Age of the newest progress report.", snapshot.reports.lagMs === null ? null : Math.round(snapshot.reports.lagMs / 1000));
  gauge("rotaryphone_artifacts_ready", "Artifacts in the ready state.", snapshot.artifacts.readyArtifacts);
  gauge("rotaryphone_artifacts_bytes", "Bytes held by ready artifacts.", snapshot.artifacts.readyBytes);
  gauge("rotaryphone_disk_used_ratio", "Disk used ratio where artifacts live.", snapshot.disk.usedRatio === null ? null : Number(snapshot.disk.usedRatio.toFixed(4)));
  gauge("rotaryphone_disk_free_bytes", "Free bytes where artifacts live.", snapshot.disk.freeBytes);
  gauge("rotaryphone_backup_age_seconds", "Age of the newest complete backup.", snapshot.backup.ageMs === null ? null : Math.round(snapshot.backup.ageMs / 1000));
  gauge("rotaryphone_backup_present", "1 when a complete backup exists.", snapshot.backup.latest === null ? 0 : 1);

  return lines;
}

/** 指标正文，结尾带换行，可以直接作为响应体。 */
export function metricsText(snapshot: ReadinessSnapshot): string {
  return `${metricsLines(snapshot).join("\n")}\n`;
}
