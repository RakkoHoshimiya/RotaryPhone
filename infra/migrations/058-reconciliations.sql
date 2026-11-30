-- depends-on: 012-project-events, 051-run-leases, 053-run-stop, 055-run-exits
--
-- 058-reconciliations: 租约到期不是「它死了」，而是「我不知道」。
--
-- 四条规则决定这张表的形状。
--
-- 1. **到期只撤销栅栏，不还座位。** 时钟走过 `lease_until` 只证明一件事：
--    原来那个 owner 不再有资格写。它不证明容器停了——容器可能还在跑、
--    还在改工作区、还在花钱。052 的容量核算按活动租约数，撤销后就没人占了；
--    所以「held」这个状态必须让这个座位继续被算进去，否则下一张工单会和
--    一只幽灵容器共用同一台机器。`runs.reconcile_state='held'` 就是这个钩子，
--    容量统计（claim）按它把「已撤销但未结账」的 run 一并计入。
--
-- 2. **对账的输入是 supervisor 的观察，不是 worker 的自述。** 崩溃的正是那个
--    worker，它最后一条消息恰恰是最不可信的。所以 `run_reconciliations`
--    只记 `supervisor-observed` / `native-oci-exit` 这类带来源的结论；
--    `runner-reported` 走 RP-Q12 的活体通道，不进这张表。
--
-- 3. **身份是 jobId + fence + worker，不是进程号。** 进程号在忙机器上几秒内
--    就会被复用。supervisor 报上来的证明必须同时对上：稳定的 jobId（由
--    run 与 attempt 决定）、被撤销的那张租约的 fence、以及它的 worker。
--    三者都对上，才说明「这份证明说的就是那条 run 的那次尝试」。
--
-- 4. **同一份决定只记一次。** 每次扫描都会重新看到同样的到期租约；每次
--    supervisor 都会重复报同一个结论。按 `(run_id, attempt, decision, reason)`
--    唯一，重放只加 `attempts` 计数，不写第二行、不二次释放、不二次推进工单。
--
-- 这张表是**账本**，不是状态机：run 与工单的状态分别落在 `runs` /
-- `work_orders` 上，这里记的是「谁在什么时候基于什么证据做了什么判断」。

CREATE TABLE run_reconciliations (
    id                  uuid        PRIMARY KEY,
    project_id          uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    run_id              uuid        NOT NULL,
    work_order_id       uuid        NOT NULL,

    -- 哪一次尝试。一条 run 的每次领取都有自己的租约与 jobId。
    attempt             integer     NOT NULL,
    fence               bigint,
    worker_id           text,

    -- held      到期或状态未知，栅栏已撤销，座位仍占着
    -- released  退出已确证，run 转 lost，座位归还
    decision            text        NOT NULL,

    -- lease-expired    扫描发现租约过期（held）
    -- state-unknown    supervisor 看不见容器（held）
    -- not-yet-exited   supervisor 说还在跑（held）
    -- exit-confirmed   supervisor 给出退出码（released）
    reason              text        NOT NULL,

    previous_run_state  text        NOT NULL,
    next_run_state      text        NOT NULL,
    previous_order_state text       NOT NULL,
    next_order_state    text        NOT NULL,

    -- 这次决定是否真的把座位还了回去。重放恒为 false。
    lease_released      boolean     NOT NULL DEFAULT false,

    -- 证据：来自 run_exit_proofs 的那一条，以及它的指纹。
    proof_id            uuid,
    proof_key           char(64),
    job_id              text,
    container_id        text,

    observed_at         timestamptz NOT NULL,
    recorded_by         text        NOT NULL,
    -- 同一个决定被重复上报的次数。重放只加计数。
    attempts            integer     NOT NULL DEFAULT 1,
    recorded_at         timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT run_reconciliations_run_fk
        FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id) ON DELETE CASCADE,
    CONSTRAINT run_reconciliations_order_fk
        FOREIGN KEY (project_id, work_order_id) REFERENCES work_orders (project_id, id) ON DELETE CASCADE,

    CONSTRAINT run_reconciliations_attempt_positive CHECK (attempt >= 1),
    CONSTRAINT run_reconciliations_fence_positive CHECK (fence IS NULL OR fence >= 1),
    CONSTRAINT run_reconciliations_worker_not_blank
        CHECK (worker_id IS NULL OR btrim(worker_id) <> ''),
    CONSTRAINT run_reconciliations_decision_known
        CHECK (decision IN ('held', 'released')),
    CONSTRAINT run_reconciliations_reason_known
        CHECK (reason IN ('lease-expired', 'state-unknown', 'not-yet-exited', 'exit-confirmed')),
    CONSTRAINT run_reconciliations_reason_matches_decision
        CHECK (
            (decision = 'released' AND reason = 'exit-confirmed')
            OR (decision = 'held' AND reason IN ('lease-expired', 'state-unknown', 'not-yet-exited'))
        ),
    CONSTRAINT run_reconciliations_run_state_known
        CHECK (previous_run_state IN ('queued','claimed','running','stopping','finished','lost','canceled')),
    CONSTRAINT run_reconciliations_run_state_after_known
        CHECK (next_run_state IN ('queued','claimed','running','stopping','finished','lost','canceled')),
    CONSTRAINT run_reconciliations_order_state_known
        CHECK (previous_order_state IN ('draft','ready','queued','running','waiting_input','canceling','review','blocked','failed','done','canceled')),
    CONSTRAINT run_reconciliations_order_state_after_known
        CHECK (next_order_state IN ('draft','ready','queued','running','waiting_input','canceling','review','blocked','failed','done','canceled')),
    -- 只有 released 能还座位；只有 released 能推进 run 到 lost。
    CONSTRAINT run_reconciliations_release_consistency
        CHECK (NOT (lease_released AND decision <> 'released')),
    CONSTRAINT run_reconciliations_lost_consistency
        CHECK (NOT (next_run_state = 'lost' AND decision <> 'released')),
    CONSTRAINT run_reconciliations_proof_shape
        CHECK (proof_key IS NULL OR proof_key ~ '^[0-9a-f]{64}$'),
    CONSTRAINT run_reconciliations_recorded_by_not_blank
        CHECK (btrim(recorded_by) <> ''),
    CONSTRAINT run_reconciliations_attempts_positive CHECK (attempts >= 1)
);

-- 同一份决定只记一次。重放加计数，不写第二行。
CREATE UNIQUE INDEX run_reconciliations_identity
    ON run_reconciliations (run_id, attempt, decision, reason);

CREATE INDEX run_reconciliations_by_run
    ON run_reconciliations (project_id, run_id, recorded_at DESC);

-- 「现在有哪些座位被 held 占着」——运营最常问的一个问题。
CREATE INDEX run_reconciliations_held
    ON run_reconciliations (project_id, observed_at DESC)
    WHERE decision = 'held';

COMMENT ON TABLE run_reconciliations IS
    '对账账本。held 的座位仍被计入容量；只有 released 才把座位还回去。';
COMMENT ON COLUMN run_reconciliations.lease_released IS
    '这次决定是否真的把座位还了回去。重放恒为 false，不会二次释放。';
COMMENT ON COLUMN run_reconciliations.proof_key IS
    '证据指纹。不含 observedAt——重传时观察时刻本来就会往后挪，算进去会把每次重传都判成矛盾证据。';
COMMENT ON COLUMN run_reconciliations.attempts IS
    '同一个决定被重复上报的次数。重放只加计数。';

-- 对账状态落在 run 上：它是别的模块（容量统计、派工、看板）要读的一个词，
-- 不该让它们去 join 账本再自己推。
ALTER TABLE runs ADD COLUMN reconcile_state text;
ALTER TABLE runs ADD COLUMN reconciled_at timestamptz;

ALTER TABLE runs
    ADD CONSTRAINT runs_reconcile_state_known
    CHECK (reconcile_state IS NULL OR reconcile_state IN ('held', 'lost'));

ALTER TABLE runs
    ADD CONSTRAINT runs_reconciled_has_timestamp
    CHECK ((reconcile_state IS NULL) = (reconciled_at IS NULL));

COMMENT ON COLUMN runs.reconcile_state IS
    'held 表示租约已撤销但退出未证实，座位仍占着；lost 表示退出已证实、座位已归还。NULL 表示从未对账。';
COMMENT ON COLUMN runs.reconciled_at IS
    '最近一次对账决定的时刻。与 reconcile_state 同时为空或同时有值。';
