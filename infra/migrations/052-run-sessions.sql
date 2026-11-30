-- depends-on: 012-project-events, 051-run-leases
--
-- 052-run-sessions: 原生接收回执。一次「原生侧确实接下了这次派工」的证据。
--
-- 四条规则决定这张表的形状。
--
-- 1. **进程起来了不等于原生接下了。** `runs.state` 从 queued/claimed 推到
--    running 的唯一依据是「原生侧给出了会话」，而不是「容器还活着」。
--    容器活着但原生进程在校验参数时退出的情况很常见：先推 running 再发现
--    它没接活，工单就会以「运行中」的姿态悬在那里，谁也不知道它其实什么都没跑。
--
-- 2. **回执是按 attempt 记的，不是按 run 记的。** 同一条 run 可能被领取多次
--    （租约过期后重新领取），每次都会有自己的原生会话。只留一行「最新的会话」
--    会让历史上那次尝试的证据消失，而事后追「这条 run 到底起过几次」正是
--    对账（RP-Q06）要回答的问题。唯一键是 (run_id, attempt)。
--
-- 3. **停止意图优先，回执退化成诊断。** 回执到达时若这条 run 已经在
--    stopping，它不能把状态拽回 running——取消是人的决定，迟到的好消息不能
--    把它撤销。这一行仍然要写，因为「原生侧其实收到了」是判断「到底停没停」
--    的关键事实；它只是不驱动状态。
--
-- 4. **证据分级写在表上。** `evidence` 只能取三种「原生侧真的接下了」的形态；
--    单纯的「进程已启动」在写路径就被拒，不落这张表——把它记成一条接收回执
--    会让下一个人以为有会话可用。

CREATE TABLE run_sessions (
    id                  uuid        PRIMARY KEY,
    project_id          uuid        NOT NULL,
    run_id              uuid        NOT NULL,
    attempt             integer     NOT NULL,
    instance_id         uuid        NOT NULL REFERENCES harness_instances (id) ON DELETE RESTRICT,

    -- 原生会话与（可选的）首个回合。这是唯一能回到那个进程的把手，
    -- 所以它不能为空；空字符串与「没有」是两件事，前者是客户端 bug。
    native_session_id   text        NOT NULL,
    native_turn_id      text,

    -- 什么样的证据支撑「原生接下了」。
    --   native-receipt            原生回了一份带 session id 的确认
    --   native-turn-activity      同一会话内出现了可归属的活动
    --   native-immediate-terminal  原生立即给出终态（也算接下了，只是立刻结束）
    evidence            text        NOT NULL,
    evidence_detail     jsonb       NOT NULL DEFAULT '{}',

    accepted_by         text        NOT NULL,
    observed_at         timestamptz NOT NULL,
    recorded_at         timestamptz NOT NULL DEFAULT now(),

    -- 回执晚于启动窗口到达：仍然算「接下了」，但这个事实要留着，
    -- 因为「晚了多久」决定了这次运行的时间线可信到什么程度。
    late                boolean     NOT NULL DEFAULT false,

    -- 这次回执做了什么。
    --   running     把 run 与工单推到了 running
    --   diagnostic  只记录，不驱动状态（停止意图优先时）
    disposition         text        NOT NULL,
    -- 落库之后 run 处于什么状态，便于事后一眼看出这条回执生效了没有。
    run_state_after     text        NOT NULL,

    CONSTRAINT run_sessions_run_fk
        FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id) ON DELETE CASCADE,
    CONSTRAINT run_sessions_attempt_positive CHECK (attempt >= 1),
    CONSTRAINT run_sessions_native_session_not_blank CHECK (btrim(native_session_id) <> ''),
    CONSTRAINT run_sessions_native_session_length CHECK (char_length(native_session_id) <= 200),
    CONSTRAINT run_sessions_native_turn_length
        CHECK (native_turn_id IS NULL OR (btrim(native_turn_id) <> '' AND char_length(native_turn_id) <= 200)),
    CONSTRAINT run_sessions_evidence_known
        CHECK (evidence IN ('native-receipt', 'native-turn-activity', 'native-immediate-terminal')),
    CONSTRAINT run_sessions_evidence_detail_is_object CHECK (jsonb_typeof(evidence_detail) = 'object'),
    CONSTRAINT run_sessions_accepted_by_not_blank CHECK (btrim(accepted_by) <> ''),
    CONSTRAINT run_sessions_disposition_known CHECK (disposition IN ('running', 'diagnostic')),
    CONSTRAINT run_sessions_state_after_known
        CHECK (run_state_after IN ('queued', 'claimed', 'running', 'stopping', 'finished', 'lost', 'canceled')),
    CONSTRAINT run_sessions_attempt_unique UNIQUE (run_id, attempt)
);

-- 同一条 run 的历次尝试，新的在前。
CREATE INDEX run_sessions_by_run ON run_sessions (project_id, run_id, attempt DESC);
-- 「这台实例这段时间接下了哪些会话」——排障与容量对账共用。
CREATE INDEX run_sessions_by_instance ON run_sessions (instance_id, recorded_at DESC);

-- 被拒的回执。写进来是为了让「为什么没推进」可查，而不是只在日志里留一行。
CREATE TABLE run_start_rejections (
    run_id          uuid        NOT NULL,
    project_id      uuid        NOT NULL,
    code            text        NOT NULL,
    detail          text,
    attempts        integer     NOT NULL DEFAULT 1,
    first_seen_at   timestamptz NOT NULL DEFAULT now(),
    last_seen_at    timestamptz NOT NULL DEFAULT now(),

    PRIMARY KEY (run_id, code),
    CONSTRAINT run_start_rejections_attempts_positive CHECK (attempts >= 1),
    CONSTRAINT run_start_rejections_detail_length CHECK (detail IS NULL OR char_length(detail) <= 500)
);

CREATE INDEX run_start_rejections_by_project ON run_start_rejections (project_id, code, last_seen_at DESC);

COMMENT ON TABLE run_sessions IS '原生接收回执。running 的唯一依据；按 (run_id, attempt) 留全部历史。';
COMMENT ON COLUMN run_sessions.evidence IS '原生侧接下这次派工的证据形态；单纯的「进程已启动」不允许写入。';
COMMENT ON COLUMN run_sessions.disposition IS 'running=推进到运行中；diagnostic=只记录不驱动状态（停止意图优先）。';
COMMENT ON COLUMN run_sessions.late IS '回执晚于启动窗口到达。仍算接下，但时间线可信度要打折。';
COMMENT ON TABLE run_start_rejections IS '被拒的接收回执。让「为什么没推进」可查。';
