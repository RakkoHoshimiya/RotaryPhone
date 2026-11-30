/**
 * 协调循环：读发布包，按项目调度授权派工。
 *
 * 这个模块里没有数据库、没有 HTTP 客户端，也没有时钟实现。它只做一件事：
 * 给定一个已经授权的 API 端口和一个时钟，把「一个周期该派哪些工单」算出来
 * 并逐个提交。所有判断依据都来自服务端返回的事实，本模块不自行推断。
 *
 * 为什么这样切：
 *
 *  1. **协调层不是第二个真相。** 依赖是否满足、包是否冻结、实例是否可派、
 *     基线是否存在，全部由 `GET /packages/{id}/revisions/{n}` 的 `blockers`
 *     给出。如果协调进程自己再算一遍，两套规则会各自漂移，而漂移的那个
 *     总是更宽松的那一套——于是被冻结的包又能派工了。
 *
 *  2. **协调进程不取 Runner 令牌。** 本模块暴露的端口里根本没有领取、续租、
 *     心跳这类能力。执行是 Runner 用独立身份领取的，协调层连它叫什么都不知道。
 *     这不是纪律问题而是类型问题：`DispatchCycleApi` 上没有这些方法，
 *     写错也调不出来。
 *
 *  3. **派工键是不变量，不是随机数。** 命令键由 `项目 + 工单 + 代次` 派生。
 *     同一个工单同一代次重复走一遍循环，拿到的是同一条收据、同一次运行，
 *     而不是第二条运行。这就是「多次循环不会重复有效派工」的实现方式——
 *     不靠本地记账，靠服务端的幂等收据。
 *
 *  4. **限流是周期的结束条件，不是重试理由。** 收到 `Retry-After` 就把本周期
 *     停在这里，把等待时长交给调用方。在循环里 sleep 会占着进程并且让
 *     下一个周期和这一个叠在一起。
 *
 * 本模块不做的事：
 *  - 不挑选工单顺序之外的一切：谁该做先、哪个包先发，都由服务端分页顺序加
 *    本地稳定排序决定，不引入优先级启发式。
 *  - 不拆分、不改写工单。那是人的发布流程（RP-W08 的包内容）。
 *  - 不判断「做完没有」。本模块只看得到派工结果，看不到运行状态。
 */

/** 一个发布包在某个修订上的派工视图，字段与服务端一一对应。 */
export interface DispatchOrderFacts {
  workOrderId: string;
  number: number;
  key?: string;
  state: string;
  /** 工单当前版本，派工时原样回传，用于比较并设置。 */
  version: number;
  /** 派工代次，显式重试或返工才推进。 */
  generation: number;
  /** 服务端算好的可派工判定；本模块不重算。 */
  dispatchable: boolean;
  /** 服务端给出的阻塞原因，用于报告而不是用于本地决策。 */
  blockers: readonly { code: string; message: string }[];
  /** 已有的活动运行（若视图里带了）。 */
  activeRunId?: string | null;
}

export interface DispatchPackageView {
  packageId: string;
  revision: number;
  sha256?: string;
  kind?: string;
  orders: readonly DispatchOrderFacts[];
  dispatchableIds?: readonly string[];
  blockers?: readonly { code: string; message: string }[];
  packageState?: string;
}

export interface DispatchPackageSummary {
  packageId: string;
  revision: number;
  publishedAt?: string;
  orderCount?: number;
  readyCount?: number;
  packageState?: string;
}

export interface DispatchPackagePage {
  packages: readonly DispatchPackageSummary[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface DispatchRequest {
  projectId: string;
  workOrderId: string;
  expectedVersion: number;
  generation: number;
  commandKey: string;
}

export interface DispatchOutcome {
  runId: string;
  workOrderId: string;
  state?: string;
  queueSeq?: number | string;
  /** 收据回放或同内容幂等命中时为 true。 */
  reused?: boolean;
}

/**
 * 协调进程能看到的那一面 API。
 *
 * 只有三个动作：列已发布包、读某修订的派工视图、派工。没有领取、没有续租、
 * 没有心跳——那些属于 Runner 的独立身份。
 */
export interface DispatchCycleApi {
  /** 这个周期要覆盖的项目。空数组表示无事可做。 */
  listProjects(): Promise<readonly { projectId: string; name?: string }[]>;
  listPublishedPackages(input: {
    projectId: string;
    cursor?: string | null;
    limit?: number;
  }): Promise<DispatchPackagePage>;
  readDispatchRevision(input: {
    projectId: string;
    packageId: string;
    revision: number;
  }): Promise<DispatchPackageView>;
  dispatch(request: DispatchRequest): Promise<DispatchOutcome>;
}

/** 端口抛出的错误。协调逻辑只认这几个字段，不解析 HTTP 细节。 */
export interface DispatchApiError extends Error {
  code?: string;
  status?: number;
  details?: unknown;
  /** 服务端要求的等待毫秒数（来自 Retry-After）。 */
  retryAfterMs?: number;
}

export interface DispatchClock {
  now(): Date;
}

export interface DispatchCycleOptions {
  /** 本周期最多提交几次派工。默认 8。 */
  budget?: number;
  /** 每个项目的分页上限，防止一个病态项目吃掉整个周期。默认 20 页。 */
  maxPages?: number;
  /** 每页包数，透传给服务端。默认 20。 */
  pageSize?: number;
  /** 只处理这些项目；省略表示全部。 */
  projectIds?: readonly string[];
  /** 遇到这些错误码时停止整个周期（其余错误只跳过当前工单）。 */
  fatalCodes?: readonly string[];
}

export interface DispatchedOrder {
  projectId: string;
  packageId: string;
  revision: number;
  workOrderId: string;
  key?: string;
  runId: string;
  generation: number;
  /** 收据回放：同一请求之前已经成功过。 */
  replayed: boolean;
  commandKey: string;
}

export interface SkippedOrder {
  projectId: string;
  packageId: string;
  revision: number;
  workOrderId: string;
  key?: string;
  /** 服务端给出的阻塞码，原样透传。 */
  code: string;
  message: string;
}

export interface FailedOrder {
  projectId: string;
  packageId: string | null;
  revision: number | null;
  workOrderId: string | null;
  code: string;
  message: string;
  retryable: boolean;
}

export type StopReason = "budget" | "rate-limited" | "page-limit" | "fatal-error" | null;

export interface DispatchCycleReport {
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  projects: number;
  packages: number;
  candidates: number;
  dispatched: readonly DispatchedOrder[];
  /** 服务端判定不可派工的工单，带原因。 */
  skipped: readonly SkippedOrder[];
  /** 已有活动运行、因此不再派工的工单。 */
  alreadyQueued: readonly SkippedOrder[];
  failures: readonly FailedOrder[];
  stopReason: StopReason;
  /** 非 null 时，调用方至少等这么久再跑下一个周期。 */
  retryAfterMs: number | null;
}

export const DEFAULT_DISPATCH_BUDGET = 8;
export const DEFAULT_MAX_PAGES = 20;
export const DEFAULT_PAGE_SIZE = 20;
export const DEFAULT_FATAL_CODES: readonly string[] = ["FORBIDDEN", "UNAUTHENTICATED"];

/** 已有活动运行时服务端返回的冲突码；这不是失败，是本周期无需再做的事。 */
export const ACTIVE_RUN_EXISTS = "ACTIVE_RUN_EXISTS";

/** 这些阻塞码说明「现在派不了，但原因会在下一周期变化」，其余同理，这里只做分组。 */
export const TRANSIENT_BLOCKER_CODES: readonly string[] = [
  "noHarness",
  "harnessDisabled",
  "harnessUnhealthy",
  "noBaseline",
  "dependencyUnmet",
  "notBefore",
];

/**
 * 派工命令键。
 *
 * 键里刻意不含时间、不含随机数、不含批次号：同一工单同一代次在任何时候
 * 由任何协调进程算出来的键都必须相同，否则「重复循环」就不再安全。
 */
export function dispatchCommandKey(input: {
  projectId: string;
  workOrderId: string;
  generation: number;
}): string {
  return `dispatch:${input.projectId}:${input.workOrderId}:g${input.generation}`;
}

function readError(error: unknown): { code: string; message: string; retryAfterMs: number | null } {
  if (error instanceof Error) {
    const candidate = error as DispatchApiError;
    const code = typeof candidate.code === "string" && candidate.code.length > 0 ? candidate.code : "UNKNOWN";
    const retryAfterMs =
      typeof candidate.retryAfterMs === "number" && Number.isFinite(candidate.retryAfterMs) && candidate.retryAfterMs >= 0
        ? candidate.retryAfterMs
        : null;
    return { code, message: error.message, retryAfterMs };
  }
  return { code: "UNKNOWN", message: String(error), retryAfterMs: null };
}

/** 稳定排序：编号升序，编号相同按 id 兜底，保证两次循环看到的顺序一致。 */
function compareOrders(left: DispatchOrderFacts, right: DispatchOrderFacts): number {
  if (left.number !== right.number) return left.number - right.number;
  return left.workOrderId < right.workOrderId ? -1 : left.workOrderId > right.workOrderId ? 1 : 0;
}

function comparePackages(left: DispatchPackageSummary, right: DispatchPackageSummary): number {
  if (left.packageId !== right.packageId) return left.packageId < right.packageId ? -1 : 1;
  return left.revision - right.revision;
}

/**
 * 跑一个派工周期。
 *
 * 周期是幂等的：`budget` 内没有可派的工单时，再跑一次得到的是空报告，
 * 而不是重复的运行。中途失败不会回滚已经提交的派工——已经进入队列的运行
 * 是事实，回滚它需要的是取消（RP-Q05），而不是把报告抹掉。
 */
export async function runDispatchCycle(
  api: DispatchCycleApi,
  clock: DispatchClock,
  options: DispatchCycleOptions = {},
): Promise<DispatchCycleReport> {
  const budget = Math.max(1, Math.trunc(options.budget ?? DEFAULT_DISPATCH_BUDGET));
  const maxPages = Math.max(1, Math.trunc(options.maxPages ?? DEFAULT_MAX_PAGES));
  const pageSize = Math.min(100, Math.max(1, Math.trunc(options.pageSize ?? DEFAULT_PAGE_SIZE)));
  const fatalCodes = new Set(options.fatalCodes ?? DEFAULT_FATAL_CODES);
  const only = options.projectIds === undefined ? null : new Set(options.projectIds);

  const startedAt = clock.now().toISOString();
  const startedTick = Date.now();

  const dispatched: DispatchedOrder[] = [];
  const skipped: SkippedOrder[] = [];
  const alreadyQueued: SkippedOrder[] = [];
  const failures: FailedOrder[] = [];
  let packages = 0;
  let candidates = 0;
  let stopReason: StopReason = null;
  let retryAfterMs: number | null = null;

  /** 本周期停止派工，但已完成的部分照常返回。 */
  const stop = (reason: StopReason, retry: number | null = null): void => {
    if (stopReason === null) {
      stopReason = reason;
      retryAfterMs = retry;
    }
  };

  let projects: readonly { projectId: string }[];
  try {
    projects = await api.listProjects();
  } catch (error) {
    const read = readError(error);
    failures.push({
      projectId: "",
      packageId: null,
      revision: null,
      workOrderId: null,
      code: read.code,
      message: read.message,
      retryable: read.code !== "FORBIDDEN" && read.code !== "UNAUTHENTICATED",
    });
    return finish(null);
  }

  const scoped = projects.filter((project) => only === null || only.has(project.projectId));

  projectLoop: for (const project of scoped) {
    const projectId = project.projectId;
    let cursor: string | null = null;
    let pagesRead = 0;

    while (true) {
      if (pagesRead >= maxPages) {
        // 分页没走完就停，但要说明是分页上限而不是「没有更多」。
        stop("page-limit");
        break projectLoop;
      }

      let page: DispatchPackagePage;
      try {
        page = await api.listPublishedPackages({
          projectId,
          cursor,
          limit: pageSize,
        });
      } catch (error) {
        const read = readError(error);
        failures.push({
          projectId,
          packageId: null,
          revision: null,
          workOrderId: null,
          code: read.code,
          message: read.message,
          retryable: read.retryAfterMs === null,
        });
        if (fatalCodes.has(read.code)) {
          stop("fatal-error");
          break projectLoop;
        }
        if (read.retryAfterMs !== null) {
          stop("rate-limited", read.retryAfterMs);
          break projectLoop;
        }
        // 这个项目列不出来，跳过它继续下一个；一个项目的授权问题不该
        // 让其它项目整个周期都停摆。
        break;
      }

      pagesRead += 1;
      const ordered = [...page.packages].sort(comparePackages);

      for (const summary of ordered) {
        packages += 1;

        let view: DispatchPackageView;
        try {
          view = await api.readDispatchRevision({
            projectId,
            packageId: summary.packageId,
            revision: summary.revision,
          });
        } catch (error) {
          const read = readError(error);
          failures.push({
            projectId,
            packageId: summary.packageId,
            revision: summary.revision,
            workOrderId: null,
            code: read.code,
            message: read.message,
            retryable: read.retryAfterMs === null,
          });
          if (fatalCodes.has(read.code)) {
            stop("fatal-error");
            break projectLoop;
          }
          if (read.retryAfterMs !== null) {
            stop("rate-limited", read.retryAfterMs);
            break projectLoop;
          }
          continue;
        }

        const facts = [...view.orders].sort(compareOrders);
        for (const order of facts) {
          if (!order.dispatchable) {
            const blocker = order.blockers[0];
            skipped.push({
              projectId,
              packageId: view.packageId,
              revision: view.revision,
              workOrderId: order.workOrderId,
              key: order.key,
              code: blocker?.code ?? "not-dispatchable",
              message: blocker?.message ?? "服务端判定该工单当前不可派工",
            });
            continue;
          }

          if (typeof order.activeRunId === "string" && order.activeRunId.length > 0) {
            alreadyQueued.push({
              projectId,
              packageId: view.packageId,
              revision: view.revision,
              workOrderId: order.workOrderId,
              key: order.key,
              code: ACTIVE_RUN_EXISTS,
              message: "该工单已有活动运行，本周期不再派工",
            });
            continue;
          }

          if (dispatched.length >= budget) {
            stop("budget");
            break projectLoop;
          }

          candidates += 1;
          const commandKey = dispatchCommandKey({
            projectId,
            workOrderId: order.workOrderId,
            generation: order.generation,
          });

          try {
            const outcome = await api.dispatch({
              projectId,
              workOrderId: order.workOrderId,
              expectedVersion: order.version,
              generation: order.generation,
              commandKey,
            });
            dispatched.push({
              projectId,
              packageId: view.packageId,
              revision: view.revision,
              workOrderId: order.workOrderId,
              key: order.key,
              runId: outcome.runId,
              generation: order.generation,
              replayed: outcome.reused === true,
              commandKey,
            });
          } catch (error) {
            const read = readError(error);

            // 已有活动运行不是失败：这条工单在别的协调进程手里已经派过了，
            // 或者本周期之前的一次尝试留下了运行。记进另一个桶，不重试。
            if (read.code === ACTIVE_RUN_EXISTS) {
              alreadyQueued.push({
                projectId,
                packageId: view.packageId,
                revision: view.revision,
                workOrderId: order.workOrderId,
                key: order.key,
                code: ACTIVE_RUN_EXISTS,
                message: read.message,
              });
              continue;
            }

            // 版本或代次已变化：本周期看到的视图过期了，下一周期重新读。
            if (read.code === "STALE_VERSION") {
              failures.push({
                projectId,
                packageId: view.packageId,
                revision: view.revision,
                workOrderId: order.workOrderId,
                code: read.code,
                message: read.message,
                retryable: true,
              });
              continue;
            }

            failures.push({
              projectId,
              packageId: view.packageId,
              revision: view.revision,
              workOrderId: order.workOrderId,
              code: read.code,
              message: read.message,
              retryable: read.retryAfterMs === null && !fatalCodes.has(read.code),
            });

            if (fatalCodes.has(read.code)) {
              stop("fatal-error");
              break projectLoop;
            }
            if (read.retryAfterMs !== null) {
              stop("rate-limited", read.retryAfterMs);
              break projectLoop;
            }
          }
        }
      }

      if (page.hasMore !== true || page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
  }

  return finish(scoped.length);

  function finish(projectCount: number | null): DispatchCycleReport {
    const finishedAt = clock.now().toISOString();
    return {
      startedAt,
      finishedAt,
      durationMs: Date.now() - startedTick,
      projects: projectCount ?? 0,
      packages,
      candidates,
      dispatched,
      skipped,
      alreadyQueued,
      failures,
      stopReason,
      retryAfterMs,
    };
  }
}

/** 下一个周期最早什么时候可以跑；没有限流时返回 0。 */
export function nextCycleDelayMs(report: DispatchCycleReport): number {
  return report.retryAfterMs ?? 0;
}

/** 报告里是否有需要人看一眼的东西（而不是只有正常派工）。 */
export function needsAttention(report: DispatchCycleReport): boolean {
  if (report.failures.length > 0) return true;
  return report.stopReason === "fatal-error" || report.stopReason === "page-limit";
}

/** 一行摘要，供日志或人读界面直接打印。 */
export function summarizeCycle(report: DispatchCycleReport): string {
  const parts = [
    `周期 ${report.startedAt} 覆盖 ${report.projects} 个项目 / ${report.packages} 个发布包`,
    `派工 ${report.dispatched.length}（其中回放 ${report.dispatched.filter((order) => order.replayed).length}）`,
    `跳过 ${report.skipped.length}`,
    `已在队列 ${report.alreadyQueued.length}`,
    `失败 ${report.failures.length}`,
  ];
  if (report.stopReason !== null) {
    const retry = report.retryAfterMs === null ? "" : `，等待 ${report.retryAfterMs}ms 后继续`;
    parts.push(`停止原因 ${report.stopReason}${retry}`);
  }
  return parts.join("；");
}
