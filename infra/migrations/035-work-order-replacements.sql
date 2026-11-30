-- 035-work-order-replacements
--
-- depends-on: 011-command-receipts, 012-project-events, 033-package-publications, 074-delivery-reviews
--
-- 一张失败的工单之后的替代关系：「这项工作不再由 A 承担，改由 B 承担」。
--
-- 为什么是一条关系行，而不是「把 A 重新打开」或「给 A 加一个 superseded 列」：
--
--  1. A 的结论是证据。A 的失败报告、验证结果、审核判断都指向 A 的 id，并且
--     按各自表上的只追加约束不能再改。把 A 重新打开会让那些证据指向一张「还在
--     进行」的工单，读者再也分不清「当时失败的是什么」。所以 A 永远不动，替代
--     这件事本身要另存一行。
--
--  2. 「谁替代了谁」是两个工单之间的关系，不是任一工单的属性。B 可能同时替代
--     两张失败的测试单（一次修复解决两个缺陷），A 也可能先后被 B、C 替代。放在
--     列上只能表达其中一半。
--
--  3. 替代必须带上它被批准的依据：第几条发布修订把 B 纳入了范围。没有这一列，
--     「批准的替代单」就只是调用方的一面之词，而进度分母只能由批准的替代改变
--     （见 packages/domain/src/features/progress.ts 顶部的说明）。所以这里存
--     publication_id 与 package_revision 两者，且修订号必须比 A 当初发布的更新。
--
-- 一行只记录关系与依据。它不改 A 的状态，不改任何证据表，也不自己算进度：
-- 依赖的重写在同一事务里做（见 apps/api/src/work-orders/replace-failed.ts），
-- 分母的移动发生在下一次发布基线时（RP-P05），因为分母属于那一份基线。
--
-- depends 里的 074 不是外键依赖，而是语义依赖：审核退回（reject → blocked）
-- 是把一张测试单送进「可替代」状态的主要途径，本表的可替代状态集合与它对齐。

CREATE TABLE work_order_replacements (
    id                uuid        PRIMARY KEY,
    project_id        uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,

    -- 被替代的工单：失败、阻塞或已取消的那一张。它此后不再承载任何工作。
    original_id       uuid        NOT NULL,
    -- 接手的工单：修复或复测。它必须已经在这条发布修订里，否则不算被批准。
    replacement_id    uuid        NOT NULL,

    -- 为什么替代。自由文本：一次失败的原因不是一个下拉框能装下的。
    reason            text        NOT NULL,

    -- 批准依据。publication_id 指向具体的那一版发布，package_revision 是它的
    -- 修订号（冗余一份是为了读的时候不必 JOIN，也为了让「必须更新」这条约束
    -- 在库里就能表达）。
    publication_id    uuid        NOT NULL REFERENCES package_publications (id),
    package_revision  integer     NOT NULL,

    -- 替代发生的那一刻，两张工单各自的版本。之后它们再怎么变，这里仍是当时
    -- 的事实——与 delivery_reviews.order_version 同一个理由。
    original_version    integer   NOT NULL,
    replacement_version integer   NOT NULL,

    -- 被改写的下游：原本依赖 A 的工单，现在依赖 B。按 id 排序存，读的时候
    -- 不必再猜顺序，也让「这次替代动了哪几张单」可以直接回答。
    moved_dependents  jsonb       NOT NULL DEFAULT '[]'::jsonb,

    recorded_by       text        NOT NULL,
    recorded_at       timestamptz NOT NULL DEFAULT now(),

    -- 复合外键：替代关系不可能跨越项目。
    CONSTRAINT work_order_replacements_original
      FOREIGN KEY (project_id, original_id) REFERENCES work_orders (project_id, id) ON DELETE CASCADE,
    CONSTRAINT work_order_replacements_replacement
      FOREIGN KEY (project_id, replacement_id) REFERENCES work_orders (project_id, id) ON DELETE CASCADE,

    CONSTRAINT work_order_replacements_distinct CHECK (original_id <> replacement_id),
    CONSTRAINT work_order_replacements_reason_not_blank CHECK (btrim(reason) <> ''),
    CONSTRAINT work_order_replacements_reason_length CHECK (char_length(reason) <= 500),
    CONSTRAINT work_order_replacements_revision_positive CHECK (package_revision >= 1),
    CONSTRAINT work_order_replacements_versions_positive
      CHECK (original_version >= 1 AND replacement_version >= 1),
    CONSTRAINT work_order_replacements_recorded_by_not_blank CHECK (btrim(recorded_by) <> ''),
    CONSTRAINT work_order_replacements_moved_is_array CHECK (jsonb_typeof(moved_dependents) = 'array')
);

-- 一张失败单只能有一个替代。第二个替代要么是同一件事的重试（回执里回放），
-- 要么是另一件事——而两张单同时「接替 A」会让下游该等谁变成没有答案的问题。
-- 需要再换人时，换的是新单本身（发一张再替代它），不是给 A 加第二条关系。
CREATE UNIQUE INDEX work_order_replacements_original_unique
    ON work_order_replacements (project_id, original_id);

CREATE INDEX work_order_replacements_by_replacement
    ON work_order_replacements (project_id, replacement_id, recorded_at DESC);

CREATE INDEX work_order_replacements_by_time
    ON work_order_replacements (project_id, recorded_at DESC);

-- 替代关系是证据的一部分：能改写的行证明不了当时是谁接手的。
CREATE FUNCTION work_order_replacements_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'work order replacements are append-only: replacement % cannot be updated', OLD.id
        USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER work_order_replacements_no_update
    BEFORE UPDATE ON work_order_replacements
    FOR EACH ROW EXECUTE FUNCTION work_order_replacements_append_only();

CREATE FUNCTION work_order_replacements_delete_forbidden() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'work order replacements are append-only: replacement % cannot be deleted', OLD.id
        USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER work_order_replacements_no_delete
    BEFORE DELETE ON work_order_replacements
    FOR EACH ROW EXECUTE FUNCTION work_order_replacements_delete_forbidden();

COMMENT ON TABLE work_order_replacements IS
    'Work order A no longer carries this work; B does. Append-only. Never changes A, never touches evidence tables.';
COMMENT ON COLUMN work_order_replacements.publication_id IS
    'The published revision that put the replacement in scope. Approval is a document, not a flag.';
COMMENT ON COLUMN work_order_replacements.package_revision IS
    'Redundant copy of package_publications.revision, so "the revision must be newer than the failed order" holds in SQL too.';
COMMENT ON COLUMN work_order_replacements.moved_dependents IS
    'Work orders whose edge moved from the original to the replacement, sorted by id.';
COMMENT ON COLUMN work_order_replacements.original_version IS
    'Version of the failed order when the replacement was recorded; pinned so later edits cannot rewrite history.';
