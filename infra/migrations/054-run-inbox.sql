-- depends-on: 012-project-events, 051-run-leases, 052-run-sessions
--
-- 054-run-inbox: 原生 Agent 中途要人点头时，那条请求和那条答复各自存在哪。
--
-- 这张表解决的是一件很朴素的事：Agent 跑到一半说「我要执行这条命令，允许吗」。
-- 原型里这句话叫「权限请求」，它有三个容易做错的地方，每条决定了表的一个形状。
--
-- 1. **请求是原生侧的事实，答复是人的决定，两者不能塞进同一行。**
--    请求可以在没有任何人理会的情况下自己过期；答复则绝不能没有对应的请求。
--    合成一行看着省事，但那样「已过期但从未答复」和「已答复但投递未知」就
--    共用同一批空列，读的人得靠猜。所以是两张表，答复那张带 NOT NULL 外键。
--
-- 2. **重复上报必须是同一行，靠唯一键，不靠「先查再插」。**
--    原生协议会重发同一个 requestId（网络抖动、runner 重启后回放、两条
--    连接同时收到同一个事件）。查与插之间没有任何东西能挡住第二个写者，
--    所以唯一键落在 (run_id, native_session_id, native_request_id) 上：
--    第二次上报撞索引，读回原来那行，而不是多出一条「同一个问题问了两次」。
--
-- 3. **可选答案是原生发布的那几个，原样保存。**
--    `options` 存的是原生 Agent 这次真的给出的选项（id + 标签 + 语义），
--    不是我们事后拼的一组合适的值。答复只能从这里选——一个不在列表里的
--    `option_id` 意味着控制面凭空造了一次授权，这是最不该发生的事。
--    同理，`acceptForSession` 这类「永久批准」即使原生给了也不放进这里：
--    永久批准等于一次没人看过的授权，而这张表的整个意义就是「有人看过」。
--
-- 一张请求的一生是这五个状态，外加一个不驱动状态的分支：
--
--     pending   → answered  → delivered
--         ↘         ↘           ↘
--        expired   unknown     （迟到的回执仍算 delivered）
--
--     diagnostic  原生侧根本没有审批入口，只登记事实，不动工单
--
-- 为什么 `diagnostic` 要单独一个值，而不是「插不进去就算了」：当一个实例的
-- 冻结配置里 `approval.request` 是 false，Agent 其实无法中途提问。此时收到
-- 一条权限请求，说明 runner 与实例配置对不上——这本身就是要留痕的事故。
-- 把它记成一条诊断，运维才看得见「有人试过、但这条路没通」。

CREATE TABLE run_permission_requests (
    id                  uuid        PRIMARY KEY,
    project_id          uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    run_id              uuid        NOT NULL,
    work_order_id       uuid        NOT NULL,

    -- 第几次尝试。同一条 run 被重派之后，attempt 会变，旧会话的答复就此失效。
    attempt             integer     NOT NULL,

    -- 登记这条请求时持有的租约。三个值一起说明「是谁、在什么权限下说的」。
    instance_id         uuid        NOT NULL,
    worker_id           text        NOT NULL,
    fence               bigint      NOT NULL,

    -- 原生侧的会话与请求标识。前者用来挡「别的会话拿这条请求来插队」，
    -- 后者是幂等键的一部分。
    native_session_id   text        NOT NULL,
    native_request_id   text        NOT NULL,

    -- 这次请求要动什么。与契约里的 APPROVAL_SCOPES 对齐；
    -- 不认识的 scope 宁可登记不上，也不要猜成 'other'。
    scope               text        NOT NULL,

    -- 给人看的一句话。**已脱敏**：进库之前过一遍契约里的
    -- FORBIDDEN_WIRE_FIELDS（reasoning / apiKey / authorization / token …），
    -- 原始协议里的敏感字段不进这张表。
    summary             text        NOT NULL,

    -- 原生这次给出的全部选项，元素形如 {"id":"…","label":"…","kind":"allow"}。
    options             jsonb       NOT NULL,

    state               text        NOT NULL DEFAULT 'pending',

    -- 原生声明的截止时刻。控制面不改写它：过期是原生侧的判断，我们只记录。
    expires_at          timestamptz NOT NULL,
    observed_at         timestamptz,

    -- 登记那一刻工单原本处于什么状态，以及登记之后变成了什么。
    -- 两列都存，是因为「切成 waiting_input」只在一个方向上可逆。
    work_order_state_before text,
    work_order_state_after  text,

    recorded_by         text        NOT NULL,
    recorded_at         timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT run_permission_requests_run_fk
        FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id) ON DELETE CASCADE,
    CONSTRAINT run_permission_requests_order_fk
        FOREIGN KEY (project_id, work_order_id) REFERENCES work_orders (project_id, id) ON DELETE CASCADE,
    CONSTRAINT run_permission_requests_attempt_positive CHECK (attempt >= 1),
    CONSTRAINT run_permission_requests_worker_not_blank CHECK (btrim(worker_id) <> ''),
    CONSTRAINT run_permission_requests_fence_positive CHECK (fence > 0),
    CONSTRAINT run_permission_requests_session_not_blank CHECK (btrim(native_session_id) <> ''),
    CONSTRAINT run_permission_requests_session_length
        CHECK (char_length(native_session_id) <= 200),
    CONSTRAINT run_permission_requests_request_id_not_blank
        CHECK (btrim(native_request_id) <> ''),
    CONSTRAINT run_permission_requests_request_id_length
        CHECK (char_length(native_request_id) <= 200),
    CONSTRAINT run_permission_requests_scope_known
        CHECK (scope IN ('read', 'write', 'execute', 'network', 'other')),
    CONSTRAINT run_permission_requests_summary_not_blank CHECK (btrim(summary) <> ''),
    CONSTRAINT run_permission_requests_summary_length CHECK (char_length(summary) <= 500),
    CONSTRAINT run_permission_requests_options_is_array
        CHECK (jsonb_typeof(options) = 'array'),
    CONSTRAINT run_permission_requests_state_known
        CHECK (state IN ('pending', 'answered', 'delivered', 'unknown', 'expired', 'diagnostic')),
    CONSTRAINT run_permission_requests_before_state_known
        CHECK (work_order_state_before IS NULL OR work_order_state_before IN
               ('draft', 'ready', 'queued', 'running', 'waiting_input', 'canceling',
                'review', 'blocked', 'failed', 'done', 'canceled')),
    CONSTRAINT run_permission_requests_after_state_known
        CHECK (work_order_state_after IS NULL OR work_order_state_after IN
               ('draft', 'ready', 'queued', 'running', 'waiting_input', 'canceling',
                'review', 'blocked', 'failed', 'done', 'canceled')),
    CONSTRAINT run_permission_requests_recorded_by_not_blank CHECK (btrim(recorded_by) <> ''),

    -- 幂等键。原生重发同一个请求只能落在这一行上。
    CONSTRAINT run_permission_requests_identity
        UNIQUE (run_id, native_session_id, native_request_id)
);

-- 一次运行问过哪些问题，新的在前：「它为什么停在这里」首先看这张表。
CREATE INDEX run_permission_requests_by_run
    ON run_permission_requests (project_id, run_id, recorded_at DESC);
-- 还没收尾的请求。收件箱、唤醒与对账都只关心这几行。
CREATE INDEX run_permission_requests_open
    ON run_permission_requests (project_id, state)
    WHERE state IN ('pending', 'answered');

-- 人的答复，以及它是否真的送到了原生进程手里。
--
-- 「已答复」不等于「已送达」：控制面写好一行答复时，runner 可能正好断线。
-- 把这两种状态强行合并，就会在断线时把工单推回 running——而 Agent 其实
-- 还在原地等一个永远不会来的答案，工单却已经显示在跑了。所以投递状态是
-- 独立一列，并且 `unknown` 是一个**终态**：它只能由对账来关闭，绝不自动重发。
CREATE TABLE run_inbox_messages (
    id                  uuid        PRIMARY KEY,
    project_id          uuid        NOT NULL,
    run_id              uuid        NOT NULL,
    request_id          uuid        NOT NULL,
    attempt             integer     NOT NULL,

    -- 从请求的 options 里选中的那一个，以及它对应的原生决策语义。
    -- 两个都存：option_id 回答「人点了哪个按钮」，decision 回答「这等于什么」。
    option_id           text        NOT NULL,
    decision            text        NOT NULL,

    -- queued=等 runner 来取；delivered=已确认送达；unknown=送没送到不知道；
    -- expired=请求在投递之前就过期了。
    delivery_state      text        NOT NULL DEFAULT 'queued',

    answered_by         text        NOT NULL,
    answered_at         timestamptz NOT NULL DEFAULT now(),
    delivered_at        timestamptz,
    receipt             jsonb,
    receipt_at          timestamptz,

    CONSTRAINT run_inbox_messages_request_fk
        FOREIGN KEY (request_id) REFERENCES run_permission_requests (id) ON DELETE CASCADE,
    CONSTRAINT run_inbox_messages_run_fk
        FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id) ON DELETE CASCADE,
    CONSTRAINT run_inbox_messages_attempt_positive CHECK (attempt >= 1),
    CONSTRAINT run_inbox_messages_option_not_blank CHECK (btrim(option_id) <> ''),
    CONSTRAINT run_inbox_messages_decision_known
        CHECK (decision IN ('allow', 'deny', 'deny_and_interrupt')),
    CONSTRAINT run_inbox_messages_delivery_known
        CHECK (delivery_state IN ('queued', 'delivered', 'unknown', 'expired')),
    CONSTRAINT run_inbox_messages_answered_by_not_blank CHECK (btrim(answered_by) <> ''),
    CONSTRAINT run_inbox_messages_receipt_is_object
        CHECK (receipt IS NULL OR jsonb_typeof(receipt) = 'object'),
    -- 已送达必须有送达时刻；反之亦然。这两个字段只有一个真相。
    CONSTRAINT run_inbox_messages_delivered_consistency
        CHECK ((delivery_state = 'delivered') = (delivered_at IS NOT NULL)),
    CONSTRAINT run_inbox_messages_receipt_consistency
        CHECK ((receipt IS NULL) = (receipt_at IS NULL)),

    -- 一条请求只允许一份答复。「改主意」不是第二行，是一次新的请求。
    CONSTRAINT run_inbox_messages_one_per_request UNIQUE (request_id)
);

-- 收件箱读取：一条 run 的待投递答复，按提出顺序。
CREATE INDEX run_inbox_messages_by_run
    ON run_inbox_messages (project_id, run_id, answered_at);
CREATE INDEX run_inbox_messages_pending
    ON run_inbox_messages (project_id, delivery_state)
    WHERE delivery_state IN ('queued', 'unknown');

COMMENT ON TABLE run_permission_requests IS
    '原生 Agent 中途提出的权限请求。一个原生 requestId 只对应一行；选项原样保存。';
COMMENT ON COLUMN run_permission_requests.state IS
    'pending=等裁决；answered=已裁决待投递；delivered=已送达；unknown=送达未知；expired=过期；diagnostic=无审批入口，只记录不驱动。';
COMMENT ON COLUMN run_permission_requests.options IS
    '原生这次真的给出的选项。答复只能从中选；永久批准类选项不登记。';
COMMENT ON COLUMN run_permission_requests.summary IS
    '给人看的一句话，已按 FORBIDDEN_WIRE_FIELDS 脱敏。';
COMMENT ON COLUMN run_permission_requests.expires_at IS
    '原生声明的截止时刻。控制面不改写它，过期由原生判断。';
COMMENT ON COLUMN run_permission_requests.work_order_state_after IS
    '登记之后工单所处的状态。diagnostic 时与 before 相同。';
COMMENT ON TABLE run_inbox_messages IS
    '人对权限请求的答复与它的投递状态。答复不等于送达，unknown 只能由对账关闭。';
COMMENT ON COLUMN run_inbox_messages.delivery_state IS
    'queued=等待 runner 取走；delivered=已确认送达；unknown=不可自动重发；expired=未投递先过期。';
