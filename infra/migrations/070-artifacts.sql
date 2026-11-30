-- depends-on: 012-project-events, 051-run-leases
--
-- 070-artifacts: 一个制品只有在「摘要与长度都对上」之后才算存在。
--
-- 四条设计规则，每条都对应一种具体的失败：
--
-- 1. **字节先落盘，再建行。** 传输不在数据库事务里：一百兆的流放在事务里，
--    会把整个连接池钉住几十秒，期间任何一次心跳都要排队。所以顺序是
--    「收到临时文件并算完摘要 → 事务内重验租约 → 原子改名 → 插行」。
--    事务里唯一做的事是「确认这个人此刻仍然有资格，然后登记」。
--
-- 2. **状态只有三档，且 ready 是唯一可被引用的那档。** pending 表示「正在收」，
--    failed 表示「收过但没对上」，ready 表示「摘要与长度都验过」。
--    质量门、下载、结单依据全部只认 ready——失败制品留在表里是为了让「为什么
--    没有制品」有答案，而不是为了能被误用。
--
-- 3. **来源互斥，且由约束保证两种来源各自字段齐全。** 运行产物带
--    (run_id, work_order_id)；人工附件 run_id 为空，带 (work_order_id, actor_id)。
--    没有约束的话，「人工附件挂到某条 run 上」这种错配只会在读取时才发现。
--
-- 4. **同一来源同一内容只登记一次。** 部分唯一索引按来源分开：
--    运行内 (run_id, sha256, kind)，人工侧 (work_order_id, sha256, kind)。
--    重复上传返回同一条记录，而不是写出两份同样的字节。

CREATE TABLE artifacts (
    id              uuid        PRIMARY KEY,
    project_id      uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,

    -- 来源一：某条运行的产物。人工附件这一列为空。
    run_id          uuid,

    -- 两种来源都有工单归属：运行产物可以顺着 run 推出来，这里显式存一份，
    -- 是为了让「这条工单的制品」不必 join runs 才能查。
    work_order_id   uuid        NOT NULL,

    -- 来源二：人直接上传。actor_id 记录是谁，运行产物这一列为空。
    actor_id        text,
    uploaded_by     text        NOT NULL,

    source          text        NOT NULL,
    kind            text        NOT NULL,
    filename        text        NOT NULL,

    byte_size       bigint      NOT NULL,
    sha256          char(64)    NOT NULL,
    content_type    text        NOT NULL DEFAULT 'application/octet-stream',

    -- 受控存储里的相对路径（相对 artifacts 根目录）。不以 / 开头。
    storage_key     text        NOT NULL,

    state           text        NOT NULL DEFAULT 'pending',
    failure_reason  text,
    failure_detail  text,

    created_at      timestamptz NOT NULL DEFAULT now(),
    ready_at        timestamptz,

    CONSTRAINT artifacts_run_fk
        FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id) ON DELETE CASCADE,
    CONSTRAINT artifacts_order_fk
        FOREIGN KEY (project_id, work_order_id) REFERENCES work_orders (project_id, id) ON DELETE CASCADE,

    CONSTRAINT artifacts_source_known CHECK (source IN ('run', 'human')),
    -- 运行产物：必须有 run，没有人工 actor。
    CONSTRAINT artifacts_run_source_complete
        CHECK (
            source <> 'run'
            OR (run_id IS NOT NULL AND actor_id IS NULL)
        ),
    -- 人工附件：run 必须为空，必须有 actor。
    CONSTRAINT artifacts_human_source_complete
        CHECK (
            source <> 'human'
            OR (run_id IS NULL AND actor_id IS NOT NULL AND btrim(actor_id) <> '')
        ),

    CONSTRAINT artifacts_kind_known
        CHECK (kind IN ('patch', 'bundle', 'report', 'log', 'test-output', 'attachment', 'screenshot')),
    CONSTRAINT artifacts_state_known CHECK (state IN ('pending', 'ready', 'failed')),

    CONSTRAINT artifacts_size_positive CHECK (byte_size > 0),
    CONSTRAINT artifacts_sha_shape CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT artifacts_filename_not_blank CHECK (btrim(filename) <> ''),
    CONSTRAINT artifacts_filename_length CHECK (char_length(filename) <= 255),
    CONSTRAINT artifacts_storage_key_relative
        CHECK (storage_key <> '' AND storage_key !~ '^/' AND storage_key !~ '(^|/)\.\.(/|$)'),

    CONSTRAINT artifacts_uploader_not_blank CHECK (btrim(uploaded_by) <> ''),

    -- ready 与失败原因互斥：ready 的有 ready_at，failed 的有原因，pending 两者都没有。
    CONSTRAINT artifacts_ready_consistent
        CHECK ((state = 'ready') = (ready_at IS NOT NULL)),
    CONSTRAINT artifacts_failure_reason_required
        CHECK (state <> 'failed' OR (failure_reason IS NOT NULL AND btrim(failure_reason) <> '')),
    CONSTRAINT artifacts_failure_reason_absent
        CHECK (state = 'failed' OR failure_reason IS NULL)
);

-- 同一运行里同一内容同一用途只登记一次。重复上传返回这一条。
CREATE UNIQUE INDEX artifacts_run_identity
    ON artifacts (run_id, sha256, kind)
    WHERE run_id IS NOT NULL AND state <> 'failed';

-- 人工附件按工单去重：同一个人重复点两次上传，不该出现两份。
CREATE UNIQUE INDEX artifacts_human_identity
    ON artifacts (work_order_id, sha256, kind)
    WHERE run_id IS NULL AND state <> 'failed';

CREATE INDEX artifacts_by_run ON artifacts (project_id, run_id, created_at DESC);
CREATE INDEX artifacts_by_order ON artifacts (project_id, work_order_id, state, created_at DESC);
CREATE INDEX artifacts_ready_by_project ON artifacts (project_id, kind, created_at DESC) WHERE state = 'ready';

-- 受控存储的根目录。制品按 project/run/sha256 分桶放，路径由代码拼，
-- 但「根在哪」必须是可配置的事实而不是硬编码，备份任务（O01）要读它。
COMMENT ON TABLE artifacts IS '运行产物与人工附件的登记表；只有 state=ready 的记录可被质量门与下载引用。';
COMMENT ON COLUMN artifacts.storage_key IS '相对受控存储根目录的路径；不以 / 开头，且不含 .. 段。';
COMMENT ON COLUMN artifacts.sha256 IS '收到字节流时边读边算；与请求声明的 hash 不一致时整条记为 failed。';
COMMENT ON COLUMN artifacts.state IS 'pending=正在收；ready=摘要与长度都验过；failed=收过但没对上，保留以便解释缺失。';
