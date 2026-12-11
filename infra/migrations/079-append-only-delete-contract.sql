-- 079-append-only-delete-contract.sql
--
-- 让「只追加」的表在**数据库层面**自洽。
--
-- 035 / 044 / 077 给这三组审计表都加了无条件拒绝 DELETE / UPDATE 的触发器，
-- 但同一批表的外键又写着 `ON DELETE CASCADE` 或 `ON DELETE SET NULL`。
-- 两者不可能同时成立：
--
--   * 删除 `projects` 时，`ON DELETE CASCADE` 会去删子行，触发器报 42501；
--   * 删除 `work_orders` 时，`ON DELETE SET NULL (work_order_id)` 会去改子行，
--     而 `_no_update` 触发器同样无条件拒绝。
--
-- 实测（真库、最小复刻）：`DELETE FROM parent` 直接返回 `42501 no update`。
-- 也就是说，任何带签署/冻结/替代记录的工单或项目都删不掉，而这条规则从来没有
-- 写进设计文档，只在运行时以数据库异常的形式出现。
--
-- 正确的关系是「有证据就不许删」：既然触发器已经表达了这个意思，外键也应该说
-- 同一句话。`ON DELETE RESTRICT` 会让删除在**引用检查阶段**就被挡住，报的是清楚
-- 的 `23503`，而不是让人去猜 42501 是哪个触发器发的。
--
-- 反方向（保留级联、放宽触发器）没有采用：审计证据被父行的删除顺手带走，
-- 与这三张表存在的理由正好相反。
--
-- 约束名是从 `pg_constraint` 里按形状查出来的，不是手抄的：`project_id` 这类
-- 内联外键由 PostgreSQL 自动命名，写死一个猜出来的名字会让整篇迁移在
-- `DROP CONSTRAINT IF EXISTS` 处静默变成空操作。

-- depends-on: 035-work-order-replacements
-- depends-on: 044-package-freezes
-- depends-on: 077-acceptance-signatures

DO $$
DECLARE
    target record;
BEGIN
    -- 这些表上的每一条外键都要从「删父行时动子行」改成「直接挡住删除」。
    -- 逐个按 (表, 引用表) 定位，不依赖约束名。
    FOR target IN
        SELECT c.conname AS name, c.conrelid::regclass AS table_name
          FROM pg_constraint c
          JOIN pg_class t ON t.oid = c.conrelid
          JOIN pg_namespace n ON n.oid = t.relnamespace
         WHERE c.contype = 'f'
           AND t.relname IN (
                 'work_order_replacements',
                 'package_freezes',
                 'acceptance_signatures',
                 'acceptance_signature_revocations'
               )
           AND c.confdeltype IN ('c', 'n', 'd')   -- cascade / set null / set default
           AND n.nspname = current_schema()
    LOOP
        EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', target.table_name, target.name);
        RAISE NOTICE '079: 丢弃 % 上的外键 %（原本会在删父行时动子行）', target.table_name, target.name;
    END LOOP;
END
$$;

-- 外键全部删掉之后，按「有证据就不许删」重新加一遍。
-- 全部用 RESTRICT：审计行存在时，父行删不掉。
ALTER TABLE work_order_replacements
  ADD CONSTRAINT work_order_replacements_project_fk
  FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT;
ALTER TABLE work_order_replacements
  ADD CONSTRAINT work_order_replacements_original
  FOREIGN KEY (project_id, original_id) REFERENCES work_orders (project_id, id) ON DELETE RESTRICT;
ALTER TABLE work_order_replacements
  ADD CONSTRAINT work_order_replacements_replacement
  FOREIGN KEY (project_id, replacement_id) REFERENCES work_orders (project_id, id) ON DELETE RESTRICT;

ALTER TABLE package_freezes
  ADD CONSTRAINT package_freezes_project_fk
  FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT;
ALTER TABLE package_freezes
  ADD CONSTRAINT package_freezes_package
  FOREIGN KEY (project_id, package_id) REFERENCES task_packages (project_id, id) ON DELETE RESTRICT;

ALTER TABLE acceptance_signatures
  ADD CONSTRAINT acceptance_signatures_project_fk
  FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT;
ALTER TABLE acceptance_signatures
  ADD CONSTRAINT acceptance_signatures_feature_fk
  FOREIGN KEY (project_id, feature_id) REFERENCES features (project_id, id) ON DELETE RESTRICT;
ALTER TABLE acceptance_signatures
  ADD CONSTRAINT acceptance_signatures_work_order_fk
  FOREIGN KEY (project_id, work_order_id) REFERENCES work_orders (project_id, id) ON DELETE RESTRICT;

ALTER TABLE acceptance_signature_revocations
  ADD CONSTRAINT acceptance_signature_revocations_project_fk
  FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT;

COMMENT ON TABLE acceptance_signatures IS
  '一次验收签署。只追加：有签署记录的工单或项目不能被删除（外键 RESTRICT），删除审计证据必须走显式的撤销与归档流程。';
COMMENT ON TABLE package_freezes IS
  '任务包冻结记录。只追加：有冻结记录的项目或任务包不能被删除。';
COMMENT ON TABLE work_order_replacements IS
  '失败工单被替代的记录。只追加：有替代记录的工单不能被删除。';
