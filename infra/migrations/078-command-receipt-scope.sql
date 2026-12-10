-- 078-command-receipt-scope.sql
--
-- 幂等收据的唯一键补上 `project_id`。
--
-- 011 的键是 (principal_id, operation, resource_id, idempotency_key)：对一个
-- 创建类命令，`resource_id` 是空串、`principal_id` 是同一个人，于是**幂等键
-- 成了跨项目的命名空间**。同一个人在项目 A 用过 `init-overview` 之后，他在项目
-- B 用同一个键、同样的正文，会直接命中 A 的收据：
--
--   * 请求哈希一致 → 静默返回项目 A 的对象，项目 B 什么都没创建；
--   * 请求哈希不一致 → 抛 409 IDEMPOTENCY_MISMATCH，而这次命令其实完全合法。
--
-- 两种都不是「幂等」，是本该隔离的两个项目共用了一张表。收据里一直存着
-- `project_id`，它只是没进键。
--
-- 为什么不是给 `principal_id` 加前缀来区分人和服务：键的语义是「谁的这次命令」，
-- 项目是它的作用域。作用域进键，比把两个维度塞进同一个字符串更直接。

-- depends-on: 011-command-receipts

-- 旧键先去掉。既有记录在新键下仍然唯一：旧键更窄，旧键唯一意味着加上
-- `project_id` 之后不可能重复。
ALTER TABLE command_receipts
  DROP CONSTRAINT IF EXISTS command_receipts_unique_key;

ALTER TABLE command_receipts
  ADD CONSTRAINT command_receipts_unique_key UNIQUE (
    project_id, principal_id, operation, resource_id, idempotency_key
  );

-- 按项目清理旧收据走这条索引；`created_at` 留在后面，因为删除总是按时间切。
CREATE INDEX IF NOT EXISTS command_receipts_by_project_key
  ON command_receipts (project_id, principal_id, created_at);

COMMENT ON CONSTRAINT command_receipts_unique_key ON command_receipts IS
  '一次幂等命令的身份：同一项目、同一调用方、同一操作、同一资源、同一键。项目在键内，两个项目的同名键互不相干。';
