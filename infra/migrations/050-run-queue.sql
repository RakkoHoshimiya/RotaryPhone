-- depends-on: 011-command-receipts, 012-project-events, 014-repository-baselines, 030-work-orders, 033-package-publications, 060-harness-instances
--
-- 050-run-queue: 派工队列。一次「把这张工单交给某台机器去跑」的意图。
--
-- 五条规则决定这张表的形状。
--
-- 1. **一行 run 就是一份冻结的派工规格。** 工单正文、方案版本、基线提交、
--    实例配置全部在这里**复制**一份，而不是派工时再回头 join。回头 join 看着
--    更「规范」，但它读的是「现在的」工单和「现在的」实例——于是昨天那次运行
--    到底是拿哪一版文本、哪个提交跑的，事后就答不出来了。工单被重新发布、
--    实例被改配置之后，已有 run 仍要能自证。
--
-- 2. **spec 与 spec_hash 成对。** 哈希覆盖 spec 全文，读路径每次重算。
--    没有哈希，「run 的规格」就只是一个可变 jsonb 字段；有哈希，改动才可发现。
--    这与 package_publications 的做法一致（并且同样把 revision 排除在哈希外，
--    revision 是顺序产物不是内容产物）。
--
-- 3. **同一工单只能有一条活动 run，靠部分唯一索引强制。**
--    不是靠「先查再插」——两个操作者同时读到「没有活动 run」然后各自插入，
--    查与插之间没有任何东西能阻止第二个。索引把这条不变量交给数据库：
--    (work_order_id) WHERE state = ANY(活动状态)。
--
-- 4. **入队不改工单的 generation。** generation 是「这一版文本被发布过几次」
--    （RP-W12 重发布时 +1），派工不是文本变更。派工推进的是 state
--    （ready → queued）与 version。
--
-- 5. **基线是快照，不是引用。** baseline_sha 存完整对象名（40/64 位十六进制），
--    ref 与仓库 id 一起冻结。只存 ref 的话，main 一动，历史 run 就换了一个起点。

CREATE TABLE runs (
    id                      uuid        PRIMARY KEY,
    project_id              uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    work_order_id           uuid        NOT NULL,

    -- 派工依据的方案版本。与 work_orders.published_revision 一致，
    -- 且必须真的存在对应的 package_publications 行（写路径校验）。
    package_id              uuid        NOT NULL,
    publication_revision    integer     NOT NULL,
    publication_sha256      char(64)    NOT NULL,

    -- 入队时工单的代次与版本，用于事后判断「这次 run 针对的是哪一版」。
    generation              integer     NOT NULL,
    order_version           integer     NOT NULL,

    -- queued     已入队，等 runner 领取
    -- claimed    已被某个 runner 领走，持有租约（RP-Q02）
    -- running    原生侧已确认接收（RP-Q04）
    -- stopping   已请求停止，等退出证明（RP-Q05）
    -- finished   正常结束
    -- lost       租约过期且退出未证实（RP-Q06）
    -- canceled   从未领取就取消
    state                   text        NOT NULL DEFAULT 'queued',

    -- 冻结的基线：至少一条，写路径拒绝「项目没有任何基线」时的派工。
    baseline_repository_id  uuid        NOT NULL REFERENCES repositories (id) ON DELETE RESTRICT,
    baseline_ref            text        NOT NULL,
    baseline_sha            text        NOT NULL,

    -- 冻结的实例身份与配置版本。配置本体在 harness_instance_versions 里，
    -- (instance_id, config_version) 是外键，因此它不可能在 run 存在期间消失。
    instance_id             uuid        NOT NULL REFERENCES harness_instances (id) ON DELETE RESTRICT,
    instance_config_version integer     NOT NULL,

    -- 完整派工规格：给 runner 的一切，不含任何秘钥材料。
    spec                    jsonb       NOT NULL,
    spec_hash               char(64)    NOT NULL,

    -- 队列顺序。identity 而不是 timestamp：同一毫秒内入队的两条 run
    -- 也要有确定的先后，否则「先来先跑」不可复现。
    queue_seq               bigint      NOT NULL GENERATED ALWAYS AS IDENTITY,

    enqueued_by             text        NOT NULL,
    enqueued_at             timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT runs_order_fk
        FOREIGN KEY (project_id, work_order_id) REFERENCES work_orders (project_id, id) ON DELETE CASCADE,
    CONSTRAINT runs_publication_fk
        FOREIGN KEY (package_id, publication_revision) REFERENCES package_publications (package_id, revision) ON DELETE RESTRICT,
    CONSTRAINT runs_instance_config_fk
        FOREIGN KEY (instance_id, instance_config_version)
        REFERENCES harness_instance_versions (instance_id, version) ON DELETE RESTRICT,

    CONSTRAINT runs_state_known
        CHECK (state IN ('queued', 'claimed', 'running', 'stopping', 'finished', 'lost', 'canceled')),
    CONSTRAINT runs_publication_revision_positive CHECK (publication_revision >= 1),
    CONSTRAINT runs_generation_positive CHECK (generation >= 1),
    CONSTRAINT runs_order_version_positive CHECK (order_version >= 1),
    CONSTRAINT runs_publication_sha_shape CHECK (publication_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT runs_spec_hash_shape CHECK (spec_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT runs_baseline_sha_is_complete
        CHECK (baseline_sha ~ '^[0-9a-f]{40}$' OR baseline_sha ~ '^[0-9a-f]{64}$'),
    CONSTRAINT runs_baseline_ref_not_blank CHECK (btrim(baseline_ref) <> ''),
    CONSTRAINT runs_baseline_ref_length CHECK (char_length(baseline_ref) <= 200),
    CONSTRAINT runs_spec_is_object CHECK (jsonb_typeof(spec) = 'object'),
    CONSTRAINT runs_enqueued_by_not_blank CHECK (btrim(enqueued_by) <> ''),
    -- 下游（租约、事件）都要按 (project_id, id) 做复合外键，所以这对键必须唯一。
    -- 只建 UNIQUE (id) 是不够的：PostgreSQL 的复合外键要求引用方存在完全匹配的
    -- 唯一约束，缺了它 051 会在建表时就失败。
    CONSTRAINT runs_project_id_key UNIQUE (project_id, id),
    -- 规格会原样交给 runner 并落到 runner 的磁盘上，所以这里和实例目录用同一条
    -- 规则：可以是引用，不能是材料。一个误写进来的 token 会在日志里活很久。
    CONSTRAINT runs_spec_no_secrets
        CHECK (
            spec::text !~* '"(api_?key|access_?key|secret|password|passwd|token|authorization|private_?key|credentials?)"\s*:'
        )
);

-- 同工单活动 run 唯一。「活动」= 还没交代清楚的四种状态；finished/lost/canceled
-- 是终局，可以有多条（同一张工单历史上跑过很多次）。
CREATE UNIQUE INDEX runs_one_active_per_order
    ON runs (project_id, work_order_id)
    WHERE state IN ('queued', 'claimed', 'running', 'stopping');

-- 队列扫描：按实例取最早的 queued。Q02 的领取从这里走，所以它是热路径索引。
CREATE INDEX runs_queue_by_instance
    ON runs (instance_id, queue_seq)
    WHERE state = 'queued';

-- 「这张工单跑过什么」与「这个项目最近在跑什么」。
CREATE INDEX runs_by_order_time
    ON runs (project_id, work_order_id, enqueued_at DESC, queue_seq DESC);
CREATE INDEX runs_by_project_state
    ON runs (project_id, state, queue_seq DESC);

COMMENT ON TABLE runs IS '派工队列。每条 run 冻结一份完整的派工规格，入队即不可改写正文。';
COMMENT ON COLUMN runs.spec_hash IS 'spec 全文的 sha256；读路径每次重算，不符即拒绝返回。';
COMMENT ON COLUMN runs.generation IS '入队时工单的代次。派工不推进代次，只有重新发布才推进。';
COMMENT ON COLUMN runs.baseline_sha IS '完整对象名（40/64 位十六进制），不是短 SHA、不是 ref。';
