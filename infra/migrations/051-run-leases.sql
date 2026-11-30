-- depends-on: 012-project-events, 050-run-queue, 060-harness-instances
--
-- 051-run-leases: 「这台机器现在有权跑这一条 run」的租约。
--
-- 四张表（加一张容量单例），每一张都对应一种具体的失败方式。
--
-- 1. **并发不是「查一下够不够」，而是「占一个不可复用的名额」。**
--    runner_capacity 是宿主级总闸（默认 2）。领取事务第一件事就是把它锁住
--    再数活动租约——这是唯一能让「容量满不越额」在并发下成立的做法。
--    先查后插在两个 runner 同时到达时必然超额。
--
-- 2. **同一 run 只能有一张活动租约，靠部分唯一索引。**
--    和 050 的活动 run 唯一索引是同一个道理：两个 worker 同时挑中同一条
--    queued run，第二个 INSERT 会撞索引而不是悄悄拿到第二条任务。
--
-- 3. **fence 是随机数，租约是短期的。** fence 由控制面生成，写进租约行，
--    同时出现在给 runner 的领取结果与后续每次心跳里。runner 侧工作目录、
--    容器标签都用它做栅栏：旧 owner 拿着已经过期的小租约再来敲门，
--    对不上当前 fence，就被挡住。
--
-- 4. **owner 是只发一次的短期凭据，库里只存哈希。** 库被读走不等于
--    里面的 token 还能用；owner 明文只在领取响应里出现一次。
--
-- 5. **领取失败要留痕。** 队列里躺着的 run 如果因为「包冻结」「实例停用」
--    「上游撤权」一直发不出去，负责人需要看到原因，而不是看到一个永远不动的
--    队列。run_claim_rejections 按 (run_id, code) 聚合成一条带计数的记录，
--    领取成功时清掉。
--
-- 注意租约过期**不会**自动释放名额：容器可能还在跑，时钟不能替我们判断
-- 「它真的死了」。转 lost 是 RP-Q06 的职责，释放名额跟着那一步走。

-- 宿主级总并发。单行表：这张表存在就是它的全部意义。
CREATE TABLE runner_capacity (
    id          boolean     PRIMARY KEY DEFAULT true,
    max_runs    integer     NOT NULL DEFAULT 2,
    updated_by  text        NOT NULL DEFAULT 'migration',
    updated_at  timestamptz NOT NULL DEFAULT now(),
    -- 单行表的经典写法：主键只能是 true，第二条 INSERT 直接被拒。
    CONSTRAINT runner_capacity_singleton CHECK (id),
    CONSTRAINT runner_capacity_positive CHECK (max_runs >= 1),
    CONSTRAINT runner_capacity_sane CHECK (max_runs <= 1024)
);

INSERT INTO runner_capacity (id, max_runs, updated_by)
VALUES (true, 2, 'migration')
ON CONFLICT (id) DO NOTHING;

CREATE TABLE run_leases (
    id              uuid        PRIMARY KEY,
    project_id      uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    run_id          uuid        NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
    instance_id     uuid        NOT NULL REFERENCES harness_instances (id) ON DELETE RESTRICT,

    -- 同一条 run 的第几次尝试。第一次领取是 1；租约过期转 lost 后重新派工
    -- 会得到新的 run，但同一条 run 内部因续租失败重领也按尝试号递增。
    attempt         integer     NOT NULL,

    -- 谁领的（审计）与凭什么证明自己是这个 owner（验证）。
    worker_id       text        NOT NULL,
    owner_hash      char(64)    NOT NULL,

    -- 栅栏。随机 48 位，落在 JS 安全整数内，同时又是 bigint 列。
    fence           bigint      NOT NULL,

    -- active    仍持有；released  主动交回；revoked  被控制面收回；
    -- expired   到期后由 RP-Q06 判定为 lost
    state           text        NOT NULL DEFAULT 'active',

    issued_at       timestamptz NOT NULL DEFAULT now(),
    lease_until     timestamptz NOT NULL,
    closed_at       timestamptz,

    CONSTRAINT run_leases_run_fk
        FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id) ON DELETE CASCADE,
    CONSTRAINT run_leases_state_known
        CHECK (state IN ('active', 'released', 'revoked', 'expired')),
    CONSTRAINT run_leases_attempt_positive CHECK (attempt >= 1),
    CONSTRAINT run_leases_fence_positive CHECK (fence >= 1),
    CONSTRAINT run_leases_owner_hash_shape CHECK (owner_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT run_leases_worker_not_blank CHECK (btrim(worker_id) <> ''),
    CONSTRAINT run_leases_window
        CHECK (lease_until > issued_at),
    -- 关闭过的租约必须带关闭时刻，未关闭的一律为 null：否则「这条租约还活着吗」
    -- 会有两种互不一致的答案。
    CONSTRAINT run_leases_closed_consistency
        CHECK ((state = 'active') = (closed_at IS NULL)),
    CONSTRAINT run_leases_attempt_unique UNIQUE (run_id, attempt),
    CONSTRAINT run_leases_fence_unique UNIQUE (run_id, fence)
);

-- 一条 run 只能有一张活动租约。这是「竞争领取只给一个 owner」的硬保证。
CREATE UNIQUE INDEX run_leases_one_active
    ON run_leases (run_id)
    WHERE state = 'active';

-- 容量核算：按实例数活动租约。领取事务每次都走这条。
CREATE INDEX run_leases_active_by_instance
    ON run_leases (instance_id, issued_at)
    WHERE state = 'active';

-- 按 worker 排查「这台机器手上有什么」。
CREATE INDEX run_leases_by_worker
    ON run_leases (worker_id, issued_at DESC);

-- 领取失败的原因。不是历史，是队列的当前状态：领取成功即删。
CREATE TABLE run_claim_rejections (
    run_id         uuid        NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
    project_id     uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    code           text        NOT NULL,
    detail         text,
    attempts       integer     NOT NULL DEFAULT 1,
    first_seen_at  timestamptz NOT NULL DEFAULT now(),
    last_seen_at   timestamptz NOT NULL DEFAULT now(),

    PRIMARY KEY (run_id, code),
    CONSTRAINT run_claim_rejections_attempts_positive CHECK (attempts >= 1),
    CONSTRAINT run_claim_rejections_detail_length CHECK (detail IS NULL OR char_length(detail) <= 500)
);

CREATE INDEX run_claim_rejections_by_project
    ON run_claim_rejections (project_id, code, last_seen_at DESC);

COMMENT ON TABLE runner_capacity IS '宿主级并发总闸。领取事务先锁这一行再数活动租约。';
COMMENT ON TABLE run_leases IS '「这台机器现在有权跑这条 run」的短期租约。过期不自动放名额，转 lost 是 RP-Q06 的事。';
COMMENT ON COLUMN run_leases.owner_hash IS 'owner 短期凭据的 sha256。明文只在领取响应里出现一次。';
COMMENT ON COLUMN run_leases.fence IS '控制面随机生成的栅栏值。旧 owner 带过期 fence 一律被挡。';
COMMENT ON TABLE run_claim_rejections IS '候选 run 领不出去的原因（按 run+原因聚合计数）。领取成功即清除。';
