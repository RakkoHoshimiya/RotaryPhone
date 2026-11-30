-- depends-on: 011-command-receipts, 012-project-events, 051-run-leases
--
-- 053-run-stop: 取消是「预约」，不是「结束」。
--
-- 四条规则决定这张表的形状。
--
-- 1. **取消一个已领取的运行，只能写意图。** 控制面能做的最后一件事是让
--    runner 知道「别再往下走了」，它没有任何办法把容器掐死。真正的结束
--    证据来自 exit（RP-Q12）与原生停止（RP-G05）。所以已领取的运行只把
--    state 推到 `stopping`，槽位照样占着——在退出被证实之前释放槽位，
--    等于让下一张工单和一只幽灵容器共用同一台机器。
--
-- 2. **未领取的排队是唯一可以原子结束的情况。** `queued` 的 run 没有任何
--    进程、没有租约、没有会话，把它标成 `canceled` 与把工单标成
--    `canceled` 是同一件事的两半，可以在一把锁里做完。
--
-- 3. **意图要留档，而且一个 run 只留一条。** 重复点取消不能写出第二条
--    意图：调用方重试、双击、两个标签页都会走到这里，而「取消了几次」不是
--    业务事实。唯一索引 `(run_id)` 把这条规则交给数据库，重复请求只把
--    `attempts` 加一。
--
-- 4. **没有 run 的取消也要留档。** 一张 `ready` 的工单被取消时根本没有 run，
--    但「谁在什么时候因为什么取消了它」仍然是审计需要的。`run_id` 为空、
--    工单 id 与理由必填，与运行型的取消共用同一张表。

CREATE TABLE run_stop_requests (
    id                 uuid        PRIMARY KEY,
    project_id         uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    -- 运行型取消指向具体 run；没有 run 的取消（ready/blocked/failed/review）
    -- 留空，靠下面的部分唯一索引各自去重。
    run_id             uuid,
    work_order_id      uuid        NOT NULL,

    -- canceled-unclaimed  排队未领取，run 与工单一起结束
    -- stop-requested      已领取，只写停止意图，槽位保留
    -- canceled-without-run 根本没有 run，工单直接取消
    disposition        text        NOT NULL,

    reason             text        NOT NULL,
    requested_by       text        NOT NULL,
    requested_at       timestamptz NOT NULL DEFAULT now(),

    -- 取消前后各自的状态，作为「这次请求当时看到了什么」的证据。
    run_state_before   text,
    run_state_after    text,
    order_state_before text        NOT NULL,
    order_state_after  text        NOT NULL,

    -- 这次取消是否释放了运行槽位。运行中的取消永远是 false：释放要等退出
    -- 证明，而那不归本表管。
    lease_released     boolean     NOT NULL DEFAULT false,

    -- 同一个意图被请求了几次。重复命令只加这个数，不写新行。
    attempts           integer     NOT NULL DEFAULT 1,

    CONSTRAINT run_stop_requests_run_fk
        FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id) ON DELETE CASCADE,
    CONSTRAINT run_stop_requests_order_fk
        FOREIGN KEY (project_id, work_order_id) REFERENCES work_orders (project_id, id) ON DELETE CASCADE,

    CONSTRAINT run_stop_requests_disposition_known
        CHECK (disposition IN ('canceled-unclaimed', 'stop-requested', 'canceled-without-run')),
    CONSTRAINT run_stop_requests_disposition_run
        CHECK (
            (disposition = 'canceled-without-run' AND run_id IS NULL)
            OR (disposition <> 'canceled-without-run' AND run_id IS NOT NULL)
        ),
    CONSTRAINT run_stop_requests_reason_not_blank CHECK (btrim(reason) <> ''),
    CONSTRAINT run_stop_requests_reason_length CHECK (char_length(reason) <= 500),
    CONSTRAINT run_stop_requests_by_not_blank CHECK (btrim(requested_by) <> ''),
    CONSTRAINT run_stop_requests_attempts_positive CHECK (attempts >= 1),
    CONSTRAINT run_stop_requests_order_state_known
        CHECK (order_state_before IN ('draft','ready','queued','running','waiting_input','canceling','review','blocked','failed','done','canceled')),
    CONSTRAINT run_stop_requests_order_state_after_known
        CHECK (order_state_after IN ('draft','ready','queued','running','waiting_input','canceling','review','blocked','failed','done','canceled')),
    CONSTRAINT run_stop_requests_run_state_before_known
        CHECK (run_state_before IS NULL OR run_state_before IN ('queued','claimed','running','stopping','finished','lost','canceled')),
    CONSTRAINT run_stop_requests_run_state_after_known
        CHECK (run_state_after IS NULL OR run_state_after IN ('queued','claimed','running','stopping','finished','lost','canceled')),
    -- 运行中的取消不许自称释放了槽位。这条约束把「取消即释放」这个念头
    -- 挡在写入之前，而不是靠代码里的注释。
    CONSTRAINT run_stop_requests_stopping_keeps_lease
        CHECK (NOT (disposition = 'stop-requested' AND lease_released))
);

-- 一个 run 只有一条停止意图。
CREATE UNIQUE INDEX run_stop_requests_by_run
    ON run_stop_requests (run_id)
    WHERE run_id IS NOT NULL;

-- 没有 run 的取消，一张工单只有一条：canceled 是终态，没有 run 的取消不会再发生
-- 第二次（要重新开工得先 resume 出 canceled，而 canceled 不接受任何事件）。
CREATE UNIQUE INDEX run_stop_requests_by_order
    ON run_stop_requests (work_order_id)
    WHERE run_id IS NULL;

CREATE INDEX run_stop_requests_open
    ON run_stop_requests (project_id, requested_at DESC)
    WHERE disposition = 'stop-requested';

CREATE INDEX run_stop_requests_by_project
    ON run_stop_requests (project_id, requested_at DESC);

COMMENT ON TABLE run_stop_requests IS
    '取消意图。已领取的运行只写意图、保留槽位；未领取的排队可以原子结束。';
COMMENT ON COLUMN run_stop_requests.lease_released IS
    '运行中的取消永远为 false：槽位释放要等 RP-Q12 的退出证明。';
COMMENT ON COLUMN run_stop_requests.attempts IS
    '同一意图被请求的次数。重复命令只加计数，不写新行。';

-- runs 上记下「什么时候被要求停」。意图表回答「为什么」，这两列回答
-- 「从什么时候开始算停止窗口」——租约续租（RP-Q03）与退出核实（RP-Q12）
-- 都要读它，不该为此去 join 意图表。
ALTER TABLE runs ADD COLUMN stop_requested_at timestamptz;
ALTER TABLE runs ADD COLUMN stop_requested_by text;
ALTER TABLE runs ADD COLUMN canceled_at timestamptz;

ALTER TABLE runs
    ADD CONSTRAINT runs_stopping_has_request
        CHECK (state <> 'stopping' OR stop_requested_at IS NOT NULL);

ALTER TABLE runs
    ADD CONSTRAINT runs_canceled_has_timestamp
        CHECK (state <> 'canceled' OR canceled_at IS NOT NULL);

COMMENT ON COLUMN runs.stop_requested_at IS
    '第一次被要求停止的时刻。重复取消不改它——停止窗口从第一次请求算起。';
COMMENT ON COLUMN runs.canceled_at IS
    'run 进入 canceled 的时刻（只有从未领取的空排队会走到这里）。';
