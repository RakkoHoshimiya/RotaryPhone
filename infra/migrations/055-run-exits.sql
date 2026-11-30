-- depends-on: 012-project-events, 051-run-leases, 053-run-stop
--
-- 055-run-exits: 退出证明是释放槽位的唯一凭据。
--
-- 四条规则决定这张表的形状。
--
-- 1. **「停下来了」需要证据，不是声明。** 取消（RP-Q05）只写下意图，容器
--    还在跑；槽位之所以还被占着，正是因为「没人知道它停没停」。这张表收的
--    就是那个答案：原生 OCI 给出的退出状态与退出码。没有退出码的证明不算
--    证明——`exitCode` 为空时状态一律 `held`，容量不还。
--
-- 2. **一个 attempt 只结一次账。** runner 会重传（网络抖动、watchdog 与
--    工作进程各报一次）。按 `(run_id, attempt)` 唯一：第二次上报返回第一条
--    记录，不释放第二次槽位。释放动作本身也带条件（`WHERE state='active'`），
--    所以就算代码写错，数据库也不会把同一个座位卖两次。
--
-- 3. **held 也要落库。** 「退出未知」不是无事发生：它是「这台机器现在到底
--    在跑什么」的答案，也是 RP-Q06 对账要读的输入。只把 definitive 的写下来，
--    等于把最需要解释的情况丢掉。
--
-- 4. **旧运行不能覆盖当前工单。** 证明通过 `run_id` 定位，状态推进却要落在
--    工单上。一条早已被替代的 run 迟到的退出证明，只能结束它自己，不能把
--    现在这张单从 canceling 推到 canceled——那张单可能已经有新的一条 run 了。

CREATE TABLE run_exit_proofs (
    id                uuid        PRIMARY KEY,
    project_id        uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    run_id            uuid        NOT NULL,
    work_order_id     uuid        NOT NULL,

    -- 第几次尝试。同一条 run 可能被领取多次，每次都有自己的容器与退出码。
    attempt           integer     NOT NULL,

    worker_id         text        NOT NULL,
    fence             bigint      NOT NULL,
    job_id            text        NOT NULL,
    container_id      text,

    -- exited / running / created / unknown：直接照抄原生 inspect 的结论，
    -- 不做「看起来像结束了」的推断。
    status            text        NOT NULL,
    exit_code         integer,

    -- native-oci-exit      控制面/宿主从 OCI 直接读到的退出
    -- supervisor-observed  受信 supervisor 观察到的退出
    -- runner-reported      Runner 自述（不进 definitive 判定，但留档）
    source            text        NOT NULL,

    observed_at       timestamptz NOT NULL,

    -- held   退出未知或有疑点，状态不动、槽位不还
    -- released 退出确证，槽位已释放、run 与工单已结束
    disposition       text        NOT NULL,
    reason            text,

    run_state_before  text        NOT NULL,
    run_state_after   text        NOT NULL,
    order_state_before text       NOT NULL,
    order_state_after  text       NOT NULL,

    -- 这次证明是否真的关掉了活动租约。重复证明恒为 false。
    lease_released    boolean     NOT NULL DEFAULT false,

    -- 同一份证明被重传的次数。重传只加计数，不写新行，也不二次释放。
    attempts          integer     NOT NULL DEFAULT 1,

    proof_key         char(64)    NOT NULL,
    recorded_by       text        NOT NULL,
    recorded_at       timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT run_exit_proofs_run_fk
        FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id) ON DELETE CASCADE,
    CONSTRAINT run_exit_proofs_order_fk
        FOREIGN KEY (project_id, work_order_id) REFERENCES work_orders (project_id, id) ON DELETE CASCADE,

    CONSTRAINT run_exit_proofs_attempt_positive CHECK (attempt >= 1),
    CONSTRAINT run_exit_proofs_fence_positive CHECK (fence > 0),
    CONSTRAINT run_exit_proofs_worker_not_blank CHECK (btrim(worker_id) <> ''),
    CONSTRAINT run_exit_proofs_job_not_blank CHECK (btrim(job_id) <> ''),
    CONSTRAINT run_exit_proofs_job_length CHECK (char_length(job_id) <= 64),
    CONSTRAINT run_exit_proofs_status_known
        CHECK (status IN ('exited', 'running', 'created', 'unknown')),
    CONSTRAINT run_exit_proofs_source_known
        CHECK (source IN ('native-oci-exit', 'supervisor-observed', 'runner-reported')),
    CONSTRAINT run_exit_proofs_disposition_known
        CHECK (disposition IN ('released', 'held')),
    CONSTRAINT run_exit_proofs_reason_length CHECK (reason IS NULL OR char_length(reason) <= 500),
    CONSTRAINT run_exit_proofs_run_state_known
        CHECK (run_state_before IN ('queued','claimed','running','stopping','finished','lost','canceled')),
    CONSTRAINT run_exit_proofs_run_state_after_known
        CHECK (run_state_after IN ('queued','claimed','running','stopping','finished','lost','canceled')),
    CONSTRAINT run_exit_proofs_order_state_known
        CHECK (order_state_before IN ('draft','ready','queued','running','waiting_input','canceling','review','blocked','failed','done','canceled')),
    CONSTRAINT run_exit_proofs_order_state_after_known
        CHECK (order_state_after IN ('draft','ready','queued','running','waiting_input','canceling','review','blocked','failed','done','canceled')),
    -- 释放必须先有退出码。这条约束把「status=exited 但 exitCode 缺失」这种
    -- 半截证明挡在写入之前，而不是指望调用方自觉。
    CONSTRAINT run_exit_proofs_release_needs_exit_code
        CHECK (NOT (disposition = 'released' AND exit_code IS NULL)),
    CONSTRAINT run_exit_proofs_attempts_positive CHECK (attempts >= 1),
    CONSTRAINT run_exit_proofs_proof_key_shape CHECK (proof_key ~ '^[0-9a-f]{64}$'),
    CONSTRAINT run_exit_proofs_recorded_by_not_blank CHECK (btrim(recorded_by) <> '')
);

-- 一个 attempt 只结一次账。
CREATE UNIQUE INDEX run_exit_proofs_identity
    ON run_exit_proofs (run_id, attempt);

CREATE INDEX run_exit_proofs_by_run
    ON run_exit_proofs (project_id, run_id, attempt DESC);

CREATE INDEX run_exit_proofs_held
    ON run_exit_proofs (project_id, observed_at DESC)
    WHERE disposition = 'held';

COMMENT ON TABLE run_exit_proofs IS
    '退出证明。definitive 的证明释放槽位；未知的证明只落库，状态与容量都不动。';
COMMENT ON COLUMN run_exit_proofs.exit_code IS
    '原生退出码。为空时 disposition 只能是 held——没有退出码就不算证明。';
COMMENT ON COLUMN run_exit_proofs.lease_released IS
    '这次证明是否关掉了活动租约。重复证明恒为 false，不会二次释放。';
COMMENT ON COLUMN run_exit_proofs.attempts IS
    '同一份证明被重传的次数。重传只加计数。';

-- runs 上记下「什么时候被证实的停止」。意图表（053）回答「谁要求停、何时要求」，
-- 这两列回答「何时真的停了」——对账与容量报表都要读它，不该去 join 证明表。
ALTER TABLE runs ADD COLUMN stopped_at timestamptz;
ALTER TABLE runs ADD COLUMN exit_observed_at timestamptz;

COMMENT ON COLUMN runs.stopped_at IS
    '收到 definitive 退出证明的时刻。只有 canceled 的 run 才会有值。';
COMMENT ON COLUMN runs.exit_observed_at IS
    '宿主观察到的退出时刻（不是收到证明的时刻）。';
