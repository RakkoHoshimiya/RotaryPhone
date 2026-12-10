/**
 * 事务内的行锁顺序。
 *
 * ## 为什么需要一个共享定义
 *
 * PostgreSQL 的死锁检测会把其中一个事务杀掉（`40P01`），它不会等。两个事务
 * 只要以相反的顺序拿同一对行，就足以触发——这不是理论风险，本项目实测过：
 * 结单持 `runs` 等 `work_orders`、退出确认持 `work_orders` 等 `runs`，一次并发
 * 就报 `40P01 deadlock_detected`。
 *
 * 项目里本来就有约定（见 `events/project-log.ts` 的注释）：容量行 → 项目 →
 * 工单 → 运行。问题在于每个写路径各自实现了一遍，顺序慢慢分叉。所以这里只做一
 * 件事：**把顺序写成代码**，让调用方没有机会把工单和运行反过来。
 *
 * ## 用法
 *
 * ```ts
 * const run = await lockRunByOrder(client, runId);
 * ```
 *
 * 它会按「工单 → 运行」的顺序拿锁：先在事务内无锁读一次 `work_order_id` 决定锁
 * 谁，再依次锁工单、锁运行。那次无锁读只用于选址，不用于判断业务状态——锁到之
 * 后仍然以加锁读回来的行做判断。
 *
 * 调用方如果已经持有 `projects` 行锁，直接调这里即可；如果还没拿，先拿项目锁再
 * 调这里。
 */

import type { PoolClient } from "pg";

/** 运行行的最小形状，够决定加锁顺序。 */
export interface RunRowForLock {
  id: string;
  project_id: string;
  work_order_id: string;
  state: string;
  /** 运行固定在哪个 harness 实例上；拿到锁之后才可信。 */
  instance_id: string;
  instance_config_version: number;
}

/**
 * 锁一个运行，但先锁它的工单。
 *
 * 返回 `null` 表示这条运行不存在。`work_order_id` 与无锁读不一致时抛
 * `CONFLICT`：那条运行在事务期间被改了工单，此时在错误的行上继续等待比重试更
 * 危险。
 */
export async function lockRunByOrder(
  client: PoolClient,
  runId: string,
): Promise<RunRowForLock | null> {
  const peek = await client.query<{ project_id: string; work_order_id: string }>(
    "SELECT project_id, work_order_id FROM runs WHERE id = $1",
    [runId],
  );
  const located = peek.rows[0];
  if (located === undefined) return null;

  // 工单在前，运行在后。
  await client.query(
    "SELECT id FROM work_orders WHERE project_id = $1 AND id = $2 FOR UPDATE",
    [located.project_id, located.work_order_id],
  );
  const locked = await client.query<RunRowForLock>(
    `SELECT id, project_id, work_order_id, state, instance_id, instance_config_version
       FROM runs WHERE id = $1 FOR UPDATE`,
    [runId],
  );
  const row = locked.rows[0];
  if (row === undefined) return null;
  if (row.work_order_id !== located.work_order_id) {
    throw new Error(
      `运行的工单在加锁期间发生变化（${located.work_order_id} → ${row.work_order_id}）；请重试`,
    );
  }
  return row;
}
