-- 080-index-hygiene-and-hot-paths.sql
--
-- 两件事：去掉完全重复的索引，补上高频巡检缺的部分索引。
--
-- ## 为什么重复索引值得单独一条迁移
--
-- PostgreSQL 不会因为两个索引定义相同就把它们合并 —— 实测确认过：一个
-- `UNIQUE (project_id, name)` 加一个手写 `CREATE INDEX … (project_id, name)`，
-- 两条 indexdef 一模一样，库照样都建。代价是每次写入维护两棵 B-tree、每次
-- VACUUM 扫两遍，换来的读收益是零。
--
-- 逐组核对过（不是照抄清单）：
--   * 013 `repositories_by_project (project_id, name)` 与
--     `repositories_project_name_key UNIQUE (project_id, name)` —— 完全同形，删；
--   * 060 `harness_instances_by_name (name)` 与
--     `harness_instances_name_key UNIQUE (name)` —— 完全同形，删；
--   * 040 `working_calendars_by_project (project_id, name)` 与
--     `working_calendars_project_name_key UNIQUE (project_id, name)` —— 完全同形，删；
--   * 040 的 `working_calendar_exceptions_by_date (calendar_id, exception_date)`
--     与主键 `(calendar_id, exception_date)` 完全同形；
--   * 040 的 `schedule_capacities_by_resource (project_id, resource_kind, resource_id)`
--     与主键 `(project_id, resource_kind, resource_id)` 完全同形。
--     这两条也删（删手写的，主键留着）。
--
-- 判据是「同表 + 同列序列含排序方向 + 同谓词」：只比列名会把
-- `requested_at DESC` 与 `requested_at`、`WHERE x` 与全量索引误报成重复。
--
-- ## 为什么补部分索引
--
-- 这几条查询都在热路径上，且都只关心表里很小的一部分行：
--   * 过期租约扫描每秒跑一次（`state = 'active' AND lease_until < now()`）；
--   * held 占座统计在每次 claim 时算一遍（`reconcile_state = 'held'`）；
--   * 备份导出按 `storage_key` 排序拉 ready 制品（`state = 'ready'`）；
--   * 悬挂 pending 回执的排查（`status = 'pending'`）。
-- 全表索引会把「历史行」也算进去，而这些表的绝大多数行都是历史。

-- depends-on: 011-command-receipts
-- depends-on: 013-repositories
-- depends-on: 040-schedule-calendars
-- depends-on: 051-run-leases
-- depends-on: 058-reconciliations
-- depends-on: 060-harness-instances
-- depends-on: 070-artifacts
-- depends-on: 075-validation-results

-- ---------------------------------------------------------------- 去重

DROP INDEX IF EXISTS repositories_by_project;
DROP INDEX IF EXISTS harness_instances_by_name;
DROP INDEX IF EXISTS working_calendars_by_project;
DROP INDEX IF EXISTS working_calendar_exceptions_by_date;
DROP INDEX IF EXISTS schedule_capacities_by_resource;

-- ---------------------------------------------------------------- 热路径

-- 过期租约扫描：`WHERE state = 'active' AND lease_until < now()`。
-- 活动租约在同一时刻只有个位数，部分索引让它小到能整棵驻留内存。
CREATE INDEX IF NOT EXISTS run_leases_active_expiry
  ON run_leases (lease_until)
  WHERE state = 'active';

COMMENT ON INDEX run_leases_active_expiry IS
  '过期租约扫描专用：只覆盖活动租约，历史租约不进来。';

-- 占座核算：claim 与 readiness 都按实例统计 held。
CREATE INDEX IF NOT EXISTS runs_held_by_instance
  ON runs (instance_id)
  WHERE reconcile_state = 'held';

COMMENT ON INDEX runs_held_by_instance IS
  '对账占座核算：只覆盖 reconcile_state = held 的运行。';

-- 备份导出：`WHERE state = 'ready' ORDER BY storage_key`。
CREATE INDEX IF NOT EXISTS artifacts_ready_by_key
  ON artifacts (storage_key)
  WHERE state = 'ready';

COMMENT ON INDEX artifacts_ready_by_key IS
  '备份导出按存储键排序拉 ready 制品；pending/failed 不进来。';

-- 悬挂回执排查：等一个永远不完成的 pending 是幂等层唯一会「卡住」的方式。
CREATE INDEX IF NOT EXISTS command_receipts_pending
  ON command_receipts (created_at)
  WHERE status = 'pending';

COMMENT ON INDEX command_receipts_pending IS
  '排查悬挂 pending 回执：正常路径上这张表的 pending 行应当接近零。';

-- 按标准 ID 反查测试历史。断言表按 validation_id 建了索引，
-- 但「这条标准历史上跑过几次」是另一条查询，需要 (project_id, assertion_id)。
CREATE INDEX IF NOT EXISTS run_validation_assertions_by_criterion
  ON run_validation_assertions (project_id, assertion_id);
