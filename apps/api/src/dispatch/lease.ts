/**
 * 租约：让「我还持有这条运行」变成一句可以查的话。
 *
 * 领取（RP-Q02）把一条 queued 运行变成一张 active 租约，并把两样东西交给
 * Runner：一个只发一次的 owner 凭据，和一个随机 fence。之后每一次写都必须
 * 带上 fence，控制面只认「当前那张活动租约上的 fence」。
 *
 * 为什么是 fence 而不是「你登录了所以你可以写」：
 *
 *  1. **进程会僵住，凭据不会。** 一个被 SIGSTOP 的 runner、一台网络分区里的
 *     机器，它的令牌依然有效。只有「租约到期」这件事能让它失去写权限，
 *     而到期是时间问题，不是授权问题。
 *
 *  2. **旧 owner 必须被挡住，而不是被劝退。** 租约过期转 lost 之后同一条 run
 *     可能被重新派给另一个 worker。此时前一个 worker 如果还活着并发起写入，
 *     它带的是旧 fence。`UPDATE ... WHERE fence = $2` 让它写不进去，
 *     而不是写进一个已经不属于它的运行。
 *
 *  3. **fence 不进原生进程。** 容器标签、工作目录、子进程环境里只有 job id。
 *     fence 只活在 Runner 进程和它向控制面的请求里。原生 Agent 拿不到它，
 *     所以它无法伪造一次「我还持有租约」的声明——这正是 plan 里那句
 *     「凭据-资源绑定，任何原生进程都拿不到平台 fence」的落点。
 *
 * 为什么续租是有界的：
 *
 *   `stopping` 是一次有人按了取消之后的收尾窗口。它需要续租（进程还在跑，
 *   得让它体面地排空），但不能无限续租——否则一次「已取消」的工单会永远
 *   停在停止中。所以停止窗口里的租约上限钉在**这张租约的签发时刻**加
 *   `STOPPING_LEASE_CAP_SECONDS`，而不是钉在「现在」加多少秒。前者收敛到
 *   一个固定时刻，后者会随每次心跳一路往前爬。
 *
 * 本模块不做的事：
 *  - 不释放名额。租约过期不等于容器死了；那不是时钟能下的判断（RP-Q06）。
 *  - 不推进 run 状态。领取之后转 running 要等原生确认（RP-Q04）。
 *  - 不写项目事件。每 10 秒一条心跳会把事件流变成噪音，而事件流是给人看的。
 */

import type { Pool, PoolClient } from "pg";

import { ApiError, apiError } from "../http/errors.ts";
import type { Principal } from "../auth/principal.ts";
import { withTransaction } from "../db/pool.ts";

/** 心跳与租约校验只对 Runner 开放。人没有 run，协调层不执行。 */
export const LEASE_REPORTER_KIND = "runner";

/** 一次写操作声明它要干什么。不同用途在同一个状态下未必都成立。 */
export const LEASE_SCOPES = ["heartbeat", "start", "progress", "stop", "artifact"] as const;
export type LeaseScope = (typeof LEASE_SCOPES)[number];

/** `runs.state` 的取值，与 050 的 `runs_state_known` 对齐。 */
export const RUN_STATES = [
  "queued",
  "claimed",
  "running",
  "stopping",
  "finished",
  "lost",
  "canceled",
] as const;
export type RunState = (typeof RUN_STATES)[number];

/**
 * 哪种用途在哪个状态下成立。
 *
 * 这张表是「错 scope 写被拒」的全部实现：不在表里的组合一律拒绝。写在
 * 这里而不是散在各调用点，是因为两处判断迟早会不一致，而不一致的那一方
 * 总是更宽松的那一方。
 */
export const SCOPE_RUN_STATES: Record<LeaseScope, readonly RunState[]> = {
  heartbeat: ["claimed", "running", "stopping"],
  start: ["claimed"],
  progress: ["running", "stopping"],
  stop: ["claimed", "running", "stopping"],
  artifact: ["running"],
};

/** 一次续租给多长的窗口。60 秒、10 秒续租：中间有六次失败机会。 */
export const LEASE_TTL_SECONDS = 60;

/** 续租窗口的下界与上界。低于下界等于没有租约，高于上界等于放弃 fencing。 */
export const MIN_LEASE_SECONDS = 10;
export const MAX_LEASE_SECONDS = 600;

/** `stopping` 里的总上限，钉在签发时刻上。 */
export const STOPPING_LEASE_CAP_SECONDS = 300;

export const MAX_WORKER_ID_LENGTH = 200;
export const MAX_FENCE_LENGTH = 32;

/** 拒绝原因。写进 details，让运维不用猜是哪一种。 */
export const LEASE_REFUSAL_REASONS = [
  "no-active-lease",
  "expired",
  "fence-mismatch",
  "worker-mismatch",
  "stopping-window-exhausted",
  "run-state",
  "scope-refused",
] as const;
export type LeaseRefusalReason = (typeof LEASE_REFUSAL_REASONS)[number];

/** 校验通过的租约，交给调用方继续做它自己的写。 */
export interface LeaseGuard {
  leaseId: string;
  projectId: string;
  runId: string;
  workOrderId: string;
  instanceId: string;
  attempt: number;
  workerId: string;
  fence: string;
  scope: LeaseScope;
  runState: RunState;
  issuedAt: string;
  leaseUntil: string;
  /** 相对 `now` 还剩多少毫秒；非负。 */
  remainingMs: number;
}

export interface HeartbeatInput {
  workerId: string;
  /** Watch the type, not the JSON: 客户端可能把 fence 当数字发过来。 */
  fence: string | number;
  /** 省略时按 `heartbeat` 处理。 */
  scope?: LeaseScope;
  /** 想续多久；省略时用 `LEASE_TTL_SECONDS`。 */
  leaseSeconds?: number;
}

export interface HeartbeatResult {
  runId: string;
  leaseId: string;
  state: RunState;
  scope: LeaseScope;
  leaseUntil: string;
  remainingMs: number;
  /** 这次心跳是否真的往后推了截止时刻。 */
  renewed: boolean;
  /** 被 `stopping` 上限截住时为 true，等于告诉 Runner「排空要抓紧」。 */
  capped: boolean;
}

export interface LeaseDeps {
  pool: Pool;
  /**
   * 签发与校验必须用同一只时钟。混用会让「t=10s 续到 t=70s」这类断言
   * 在生产里和在测试里发生在不同时刻。
   */
  now?: () => Date;
}

interface LockedRunRow {
  id: string;
  project_id: string;
  work_order_id: string;
  state: string;
}

interface LeaseRow {
  id: string;
  project_id: string;
  run_id: string;
  instance_id: string;
  attempt: number;
  worker_id: string;
  fence: string;
  issued_at: Date;
  lease_until: Date;
  state: string;
}

const FENCE_PATTERN = /^[0-9]{1,32}$/;

function assertWorkerId(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw apiError.validation("workerId 不能为空", { field: "workerId" });
  }
  const trimmed = raw.trim();
  if (trimmed.length > MAX_WORKER_ID_LENGTH) {
    throw apiError.validation(`workerId 最多 ${MAX_WORKER_ID_LENGTH} 个字符`, { field: "workerId" });
  }
  return trimmed;
}

function assertFence(raw: unknown): string {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (FENCE_PATTERN.test(trimmed)) return trimmed;
  }
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) {
    return String(raw);
  }
  throw apiError.validation("fence 必须是正整数", { field: "fence" });
}

function assertScope(raw: unknown): LeaseScope {
  if (raw === undefined || raw === null) return "heartbeat";
  if (typeof raw === "string" && (LEASE_SCOPES as readonly string[]).includes(raw)) {
    return raw as LeaseScope;
  }
  throw apiError.validation(`scope 必须是 ${LEASE_SCOPES.join(" / ")} 之一`, {
    field: "scope",
    allowed: [...LEASE_SCOPES],
  });
}

function assertLeaseSeconds(raw: unknown): number {
  if (raw === undefined || raw === null) return LEASE_TTL_SECONDS;
  if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isInteger(raw)) {
    throw apiError.validation("leaseSeconds 必须是整数秒", { field: "leaseSeconds" });
  }
  if (raw < MIN_LEASE_SECONDS || raw > MAX_LEASE_SECONDS) {
    throw apiError.validation(
      `leaseSeconds 必须在 ${MIN_LEASE_SECONDS} 到 ${MAX_LEASE_SECONDS} 之间`,
      { field: "leaseSeconds", min: MIN_LEASE_SECONDS, max: MAX_LEASE_SECONDS },
    );
  }
  return raw;
}

export function isLeaseScope(value: unknown): value is LeaseScope {
  return typeof value === "string" && (LEASE_SCOPES as readonly string[]).includes(value);
}

export function isRunState(value: unknown): value is RunState {
  return typeof value === "string" && (RUN_STATES as readonly string[]).includes(value);
}

export function scopeAllows(scope: LeaseScope, state: RunState): boolean {
  return SCOPE_RUN_STATES[scope].includes(state);
}

function asRunState(raw: string): RunState {
  // 表上的 CHECK 已经挡住别的值；这里兜底成最保守的那个。
  return isRunState(raw) ? raw : "lost";
}

/**
 * 租约失效的统一出口。
 *
 * 用的是平台的 `RUN_LEASE_EXPIRED`（409），而不是三条不同的码：「没有租约」
 * 「已过期」「fence 对不上」对 Runner 来说是同一个动作——停下来重新领取。
 * 分得太细只会让 runner 侧多出三个它本来也不该分别处理的错误分支。
 * 具体是哪一种写在 `details.reason` 里，给运维看。
 */
function refused(
  reason: LeaseRefusalReason,
  message: string,
  details: Record<string, unknown>,
): never {
  throw new ApiError("RUN_LEASE_EXPIRED", message, { ...details, reason });
}

/* ================================================================== */
/* 内部：一个事务里把「这条 run 现在归谁」读出来                        */
/* ================================================================== */

async function lockRun(client: PoolClient, runId: string): Promise<LockedRunRow | null> {
  const result = await client.query<LockedRunRow>(
    `SELECT id, project_id, work_order_id, state
       FROM runs
      WHERE id = $1
      FOR UPDATE`,
    [runId],
  );
  return result.rows[0] ?? null;
}

async function lockActiveLease(client: PoolClient, runId: string): Promise<LeaseRow | null> {
  const result = await client.query<LeaseRow>(
    `SELECT id, project_id, run_id, instance_id, attempt, worker_id, fence,
            issued_at, lease_until, state
       FROM run_leases
      WHERE run_id = $1 AND state = 'active'
      FOR UPDATE`,
    [runId],
  );
  return result.rows[0] ?? null;
}

/* ================================================================== */
/* requireLease：给别的模块用的护栏                                     */
/* ================================================================== */

export interface RequireLeaseInput {
  runId: string;
  workerId: string;
  fence: string | number;
  scope: LeaseScope;
  /** 校验用的时刻；省略时用进程时钟。 */
  now?: Date;
}

/**
 * 在已有事务里证明「这条 write 属于当前 owner」。
 *
 * 不续租、不写库、不改状态。它的全部作用是：条件不成立就抛，让调用方
 * 那条写根本执行不到。
 *
 * 抛出的三种码刻意分开：
 *  - 没有租约 / 已过期 / fence 或 worker 对不上 → `RUN_LEASE_EXPIRED`；
 *    对 Runner 来说这三者是同一件事：「你的租约不再有效，停下来重新领取」。
 *  - run 已不在可写状态 → `CONFLICT`，因为它不是租约的问题，是流程的位置问题。
 *  - run 不存在 → `NOT_FOUND`。
 */
export async function requireLease(
  client: PoolClient,
  input: RequireLeaseInput,
): Promise<LeaseGuard> {
  const workerId = assertWorkerId(input.workerId);
  const fence = assertFence(input.fence);
  if (!isLeaseScope(input.scope)) {
    throw apiError.validation(`scope 必须是 ${LEASE_SCOPES.join(" / ")} 之一`, {
      field: "scope",
      allowed: [...LEASE_SCOPES],
    });
  }
  const now = input.now ?? new Date();
  if (Number.isNaN(now.getTime())) throw apiError.internal("now 不是有效的时间点");

  const run = await lockRun(client, input.runId);
  if (run === null) throw apiError.notFound("这条运行不存在或无权访问");
  const runState = asRunState(run.state);

  const lease = await lockActiveLease(client, input.runId);
  if (lease === null) {
    throw refused("no-active-lease", "这条运行当前没有活动租约，请重新领取", {
      runId: input.runId,
    });
  }

  if (lease.fence !== fence) {
    // The correct fence is a credential for this lease. Echoing it back tells a
    // caller that guessed wrong exactly the value it needs to try again with,
    // which is the one thing fencing exists to prevent.
    throw refused("fence-mismatch", "fence 与当前租约不一致，这次写属于已失效的 owner", {
      runId: input.runId,
    });
  }

  if (lease.worker_id !== workerId) {
    throw refused("worker-mismatch", "租约属于另一台 worker，不能代它写入", {
      runId: input.runId,
    });
  }

  const remainingMs = lease.lease_until.getTime() - now.getTime();
  if (remainingMs <= 0) {
    throw refused("expired", "租约已过期，这次写不再被接受", {
      runId: input.runId,
      leaseUntil: lease.lease_until.toISOString(),
    });
  }

  if (!scopeAllows(input.scope, runState)) {
    throw new ApiError(
      "CONFLICT",
      `运行当前处于 ${runState}，不接受 ${input.scope} 用途的写入`,
      {
        runId: input.runId,
        reason: "scope-refused",
        scope: input.scope,
        state: runState,
        allowedStates: [...SCOPE_RUN_STATES[input.scope]],
      },
    );
  }

  return {
    leaseId: lease.id,
    projectId: lease.project_id,
    runId: lease.run_id,
    workOrderId: run.work_order_id,
    instanceId: lease.instance_id,
    attempt: lease.attempt,
    workerId: lease.worker_id,
    fence: lease.fence,
    scope: input.scope,
    runState,
    issuedAt: lease.issued_at.toISOString(),
    leaseUntil: lease.lease_until.toISOString(),
    remainingMs,
  };
}

/* ================================================================== */
/* heartbeat：原子地往后推一次截止时刻                                  */
/* ================================================================== */

export async function heartbeat(
  deps: LeaseDeps,
  principal: Principal,
  runId: string,
  input: HeartbeatInput,
): Promise<HeartbeatResult> {
  if (principal.kind !== LEASE_REPORTER_KIND) {
    throw apiError.forbidden("只有 Runner 身份可以续租");
  }
  const workerId = assertWorkerId(input.workerId);
  const fence = assertFence(input.fence);
  const scope = assertScope(input.scope);
  const seconds = assertLeaseSeconds(input.leaseSeconds);
  const now = (deps.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) throw apiError.internal("now 不是有效的时间点");

  return withTransaction(deps.pool, async (client) => {
    const run = await lockRun(client, runId);
    if (run === null) throw apiError.notFound("这条运行不存在或无权访问");
    const runState = asRunState(run.state);

    const lease = await lockActiveLease(client, runId);
    if (lease === null) {
      throw refused("no-active-lease", "这条运行当前没有活动租约，请重新领取", { runId });
    }
    if (lease.fence !== fence) {
      throw refused("fence-mismatch", "fence 与当前租约不一致，续租被拒绝", { runId });
    }
    if (lease.worker_id !== workerId) {
      throw refused("worker-mismatch", "租约属于另一台 worker，不能替它续租", {
        runId,
      });
    }
    if (lease.lease_until.getTime() <= now.getTime()) {
      // 过期不能续。续上就等于承认「这台机器还在跑」——而控制面无从判断
      // 它是不是已经被重新派给别人了。转 lost 与重新派工是 RP-Q06 的事。
      throw refused("expired", "租约已过期，续租被拒绝；请重新领取", {
        runId,
        leaseUntil: lease.lease_until.toISOString(),
      });
    }
    if (!scopeAllows(scope, runState)) {
      throw new ApiError("CONFLICT", `运行当前处于 ${runState}，不接受 ${scope} 用途的写入`, {
        runId,
        reason: "scope-refused",
        scope,
        state: runState,
        allowedStates: [...SCOPE_RUN_STATES[scope]],
      });
    }

    let target = new Date(now.getTime() + seconds * 1000);
    let capped = false;
    if (runState === "stopping") {
      const cap = new Date(lease.issued_at.getTime() + STOPPING_LEASE_CAP_SECONDS * 1000);
      if (cap.getTime() <= now.getTime()) {
        throw refused(
          "stopping-window-exhausted",
          "停止窗口已用尽，不能再续租；请结束本次运行",
          { runId, cap: cap.toISOString() },
        );
      }
      if (target.getTime() > cap.getTime()) {
        target = cap;
        capped = true;
      }
    }

    // 条件与写入在同一条语句里：这是「原子推进有效期」的全部含义。先查后写
    // 会在两步之间放进来第二个心跳，而两个心跳各自算出的截止时刻只留一个。
    const updated = await client.query<{ lease_until: Date }>(
      `UPDATE run_leases
          SET lease_until = $3
        WHERE id = $1
          AND state = 'active'
          AND fence = $2
        RETURNING lease_until`,
      [lease.id, fence, target],
    );
    const row = updated.rows[0];
    if (row === undefined) {
      throw refused("no-active-lease", "租约在续租过程中被收回", { runId });
    }

    return {
      runId,
      leaseId: lease.id,
      state: runState,
      scope,
      leaseUntil: row.lease_until.toISOString(),
      remainingMs: Math.max(0, row.lease_until.getTime() - now.getTime()),
      renewed: row.lease_until.getTime() > lease.lease_until.getTime(),
      capped,
    };
  });
}

/** 读一眼当前租约，不做任何判断。给看板与测试用。 */
export async function readLease(
  pool: Pick<Pool, "query">,
  runId: string,
): Promise<{
  leaseId: string;
  workerId: string;
  fence: string;
  attempt: number;
  issuedAt: string;
  leaseUntil: string;
} | null> {
  const result = await pool.query<LeaseRow>(
    `SELECT id, project_id, run_id, instance_id, attempt, worker_id, fence,
            issued_at, lease_until, state
       FROM run_leases
      WHERE run_id = $1 AND state = 'active'`,
    [runId],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    leaseId: row.id,
    workerId: row.worker_id,
    fence: row.fence,
    attempt: row.attempt,
    issuedAt: row.issued_at.toISOString(),
    leaseUntil: row.lease_until.toISOString(),
  };
}
