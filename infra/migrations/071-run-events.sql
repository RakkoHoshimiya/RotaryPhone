-- depends-on: 012-project-events, 051-run-leases, 052-run-sessions
--
-- 071-run-events：运行的活动事件，是「Agent 刚才在干什么」的唯一持久记录。
--
-- 四条设计规则，每条都对应一种具体的失败：
--
-- 1. **序号由 runner 给，不由数据库给。** 事件不是请求，是流水：runner 在
--    本地已经知道事件是第几条。如果让数据库用 identity 分配，那么一次网络
--    超时后的重发会得到一个新序号，同一件事在时间线上出现两次，而「第 3 条
--    事件丢了」这种缺口永远查不出来。所以 `source_seq` 由上报方提供，
--    `(run_id, source_seq)` 唯一：重发是幂等回放，不是新事件。
--
-- 2. **活动是运行私有的，共享时间线只拿摘要。** `run_events` 属于那条运行，
--    读取要按 run 授权。项目时间线（012）是给全项目看的，只放「这段运行发生
--    了几条某类活动」，绝不放文本本身——文本里可能有路径、代码片段、
--    甚至测试输出里的令牌。
--
-- 3. **文本是已经脱敏过的一句话，不是原始负载。** 列名叫 `text`，上限 1000
--    字符，注释写死「adapter 投影后的可读文本，绝不是 reasoning」。原生事件
--    的原始 JSON 属于 H03/H09 的适配层，不进这张表。
--
-- 4. **一次上报是一个批次，批次要能整批回放。** `batch_id` 让「这一批到底
--    写进去了几条」可以事后核对；整批在一个事务里，半批落地不会发生。

CREATE TABLE run_events (
    id              uuid        PRIMARY KEY,

    project_id      uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    run_id          uuid        NOT NULL,
    -- 显式存一份工单归属，免得「这条工单跑过什么」每次都要 join runs。
    work_order_id   uuid        NOT NULL,

    -- 事件属于第几次尝试。旧尝试的事件留在表里，但不会被当成当前进度。
    attempt         integer     NOT NULL,
    instance_id     uuid        NOT NULL REFERENCES harness_instances (id) ON DELETE RESTRICT,

    -- 上报方给的序号：单调递增，重发保持不变。
    source_seq      bigint      NOT NULL,

    kind            text        NOT NULL,
    -- 只对 tool_call / tool_result 有意义。
    tool            text,
    -- 已脱敏的可读文本。可以为空（比如一次没有输出的工具调用）。
    text            text,
    -- 原生方法名，用于把「没识别的事件」编成目录。
    native_type     text,

    -- 事件在原生侧发生的时刻，允许与写入时刻不同（补报）。
    observed_at     timestamptz NOT NULL,
    recorded_at     timestamptz NOT NULL DEFAULT now(),

    worker_id       text        NOT NULL,
    -- 这一条属于哪次上报。同一批次的行共享它。
    batch_id        uuid        NOT NULL,

    CONSTRAINT run_events_run_fk
        FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id) ON DELETE CASCADE,
    CONSTRAINT run_events_order_fk
        FOREIGN KEY (project_id, work_order_id) REFERENCES work_orders (project_id, id) ON DELETE CASCADE,

    CONSTRAINT run_events_attempt_positive CHECK (attempt > 0),
    CONSTRAINT run_events_source_seq_positive CHECK (source_seq > 0),
    CONSTRAINT run_events_worker_not_blank CHECK (btrim(worker_id) <> ''),
    CONSTRAINT run_events_kind_known
        CHECK (kind IN ('message', 'tool_call', 'tool_result', 'file_change', 'plan', 'status')),
    CONSTRAINT run_events_text_length CHECK (text IS NULL OR char_length(text) <= 1000),
    CONSTRAINT run_events_tool_length CHECK (tool IS NULL OR char_length(tool) <= 200),
    CONSTRAINT run_events_native_type_length
        CHECK (native_type IS NULL OR char_length(native_type) <= 200),
    -- 工具类事件必须带工具名：没有工具名的 tool_call 无法归因，留着就是噪声。
    CONSTRAINT run_events_tool_needs_name
        CHECK (kind NOT IN ('tool_call', 'tool_result') OR tool IS NOT NULL),

    -- 流水线的幂等键：同一条运行同一个序号只有一条事件。
    CONSTRAINT run_events_identity UNIQUE (run_id, source_seq)
);

COMMENT ON TABLE run_events IS
    'Append-only activity stream per run. source_seq is assigned by the runner and makes retries idempotent.';

COMMENT ON COLUMN run_events.source_seq IS
    'Monotonic per run, supplied by the reporter. A resend keeps its number; a gap stays visible.';
COMMENT ON COLUMN run_events.text IS
    'Already-redacted readable text from the adapter projection. Never raw reasoning or wire payloads.';
COMMENT ON COLUMN run_events.kind IS
    'Coarse activity category. Mirrors ACTIVITY_KINDS in packages/contracts.';
COMMENT ON COLUMN run_events.native_type IS
    'Native method name for events the adapter could not project, so gaps can be catalogued.';
COMMENT ON COLUMN run_events.batch_id IS
    'Groups the rows written by one report, so a partial or duplicated batch can be audited.';

CREATE INDEX run_events_by_run ON run_events (project_id, run_id, source_seq);
CREATE INDEX run_events_by_order ON run_events (work_order_id, recorded_at DESC);
