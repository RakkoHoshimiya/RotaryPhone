-- depends-on: 010-projects, 011-command-receipts, 012-project-events, 013-repositories, 014-repository-baselines, 051-run-leases, 053-run-stop, 070-artifacts, 073-closure-reports
--
-- 075-validation-results: 一份测试记录回答的是「这个固定的候选，按当时那套规则，
-- 逐条标准各自过了没有」。
--
-- 四条规则决定这张表的形状。
--
-- 1. **一行一次测试跑，永不覆盖。** 身份是 (run_id, test_run_id)，不是 run_id。
--    同一个候选跑两次就是两条记录：第二次绿了不代表第一次红过这件事没发生。
--    审核人复核的往往是「上一次为什么红」，覆盖掉就永远查不到。
--
-- 2. **逐条标准单独成行，不塞进一个数组。** 替代工单（RP-W13）要引用「哪几条
--    标准没通过」来界定返工范围；塞进 jsonb 数组的话，每次引用都要把整行读出来
--    再解析，而且没法用约束保证「同一个 id 不会出现两次」。拆表之后这两件事
--    都变成数据库的事。
--
-- 3. **通过与否是算出来的，不是信出来的。** 表里存 status，同时也存 exit_code、
--    timed_out、uncovered 和三条计数；库层用约束把「status='passed' 却还存在
--    failed 断言 / 还有 uncovered / 退出码非零」这几种自相矛盾的行挡在写入前。
--    只有 `judgeVerification`（RP-V02，纯函数）能决定 status，这条约束是它的影子。
--
-- 4. **失败记录同样是资产。** 状态没有「只存通过」这一说，红的那条也照写：
--    它是替代工单的依据，也是「这个候选被拒过几次」的唯一证据。所以没有任何
--    「只保留最新一次」的清理逻辑，也不允许 UPDATE。
--
-- 本表不做的事：
--  - 不判定候选能不能集成。那是 RP-V05 的事，本表只提供「通过/未通过」这一句。
--  - 不存日志正文。日志是制品（070），这里只存 artifact_id 与摘要。

CREATE TABLE run_validation_runs (
    id                    uuid        PRIMARY KEY,
    project_id            uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,

    run_id                uuid        NOT NULL,
    work_order_id         uuid        NOT NULL,
    attempt               integer     NOT NULL,

    -- 受信验证器给出的测试跑标识；同一条 run 上唯一。
    test_run_id           text        NOT NULL,

    -- 谁跑的这一趟。worker_id 是验证进程自己的标识。
    --
    -- fence 可空，这一点与别的 run 表不同：验证发生在实现 run **退出之后**
    -- （没退出就没有候选可验），那时实现 run 的租约已经释放，验证进程手上
    -- 根本没有它的 fence。硬要一个 fence 就只能靠猜。所以这里只在「验证进程
    -- 自己也持有租约」时记录，其余为 null——宁可空着，也不写一个假的。
    worker_id             text        NOT NULL,
    fence                 text,

    -- 被钉住的候选。candidate_sha 必须与结单候选（073）一致——换一个提交
    -- 就是另一次验证，不能借用这一行的身份。
    candidate_sha         char(40)    NOT NULL,
    base_sha              char(40),

    -- 当时那套规则。profile_rev 与 profile_digest 一起存：前者回答「第几版」，
    -- 后者回答「内容有没有被改过」。只存版本号的话，运维改完不升版就没人发现。
    profile_rev           integer     NOT NULL,
    profile_digest        char(64)    NOT NULL,
    image_digest          text        NOT NULL,
    suite_digest          char(64)    NOT NULL,
    trusted_entry         text        NOT NULL,

    -- 实际执行的 argv。审核人要能照着复现，所以它必须落库而不是只写「跑了测试」。
    argv                  jsonb       NOT NULL DEFAULT '[]'::jsonb,

    status                text        NOT NULL,
    exit_code             integer,
    timed_out             boolean     NOT NULL DEFAULT false,

    begun_at              timestamptz NOT NULL,
    ended_at              timestamptz NOT NULL,
    duration_ms           integer     NOT NULL,

    -- 三条计数与 uncovered 是 status 的旁证：读的人不必再去数断言表。
    assertion_total       integer     NOT NULL DEFAULT 0,
    assertion_passed      integer     NOT NULL DEFAULT 0,
    assertion_failed      integer     NOT NULL DEFAULT 0,
    assertion_missing     integer     NOT NULL DEFAULT 0,
    uncovered             jsonb       NOT NULL DEFAULT '[]'::jsonb,

    -- 日志与证据。都是「引用」，不是内容本身。
    log_artifact_id       uuid        REFERENCES artifacts (id) ON DELETE RESTRICT,
    log_sha256            char(64),
    log_bytes             bigint,
    evidence              jsonb       NOT NULL DEFAULT '[]'::jsonb,

    refusal               text,
    refusal_detail        text,
    note                  text,

    -- 内容指纹：不含 recorded_at，重传同一份记录要回放而不是写第二行。
    content_hash          char(64)    NOT NULL,

    recorded_by           text        NOT NULL,
    recorded_at           timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT run_validation_runs_run_fk
        FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id) ON DELETE CASCADE,
    CONSTRAINT run_validation_runs_order_fk
        FOREIGN KEY (project_id, work_order_id) REFERENCES work_orders (project_id, id) ON DELETE CASCADE,

    CONSTRAINT run_validation_runs_attempt_positive CHECK (attempt >= 1),
    CONSTRAINT run_validation_runs_test_run_not_blank CHECK (btrim(test_run_id) <> ''),
    CONSTRAINT run_validation_runs_test_run_length CHECK (char_length(test_run_id) <= 200),
    CONSTRAINT run_validation_runs_worker_not_blank CHECK (btrim(worker_id) <> ''),
    CONSTRAINT run_validation_runs_fence_shape
        CHECK (fence IS NULL OR fence ~ '^[0-9]{1,32}$'),

    CONSTRAINT run_validation_runs_candidate_sha_shape
        CHECK (candidate_sha ~ '^[0-9a-f]{40}$'),
    CONSTRAINT run_validation_runs_base_sha_shape
        CHECK (base_sha IS NULL OR base_sha ~ '^[0-9a-f]{40}$'),

    CONSTRAINT run_validation_runs_profile_rev_positive CHECK (profile_rev >= 1),
    CONSTRAINT run_validation_runs_profile_digest_shape
        CHECK (profile_digest ~ '^[0-9a-f]{64}$'),
    CONSTRAINT run_validation_runs_suite_digest_shape
        CHECK (suite_digest ~ '^[0-9a-f]{64}$'),
    CONSTRAINT run_validation_runs_image_digest_not_blank CHECK (btrim(image_digest) <> ''),
    CONSTRAINT run_validation_runs_entry_not_blank CHECK (btrim(trusted_entry) <> ''),

    CONSTRAINT run_validation_runs_status_known
        CHECK (status IN ('passed', 'failed', 'errored', 'timed-out', 'uncovered', 'refused')),

    CONSTRAINT run_validation_runs_argv_is_array CHECK (jsonb_typeof(argv) = 'array'),
    CONSTRAINT run_validation_runs_uncovered_is_array CHECK (jsonb_typeof(uncovered) = 'array'),
    CONSTRAINT run_validation_runs_evidence_is_array CHECK (jsonb_typeof(evidence) = 'array'),

    CONSTRAINT run_validation_runs_window_ordered CHECK (ended_at >= begun_at),
    CONSTRAINT run_validation_runs_duration_non_negative CHECK (duration_ms >= 0),
    CONSTRAINT run_validation_runs_duration_bounded CHECK (duration_ms <= 86400000),

    CONSTRAINT run_validation_runs_counts_non_negative
        CHECK (assertion_total >= 0 AND assertion_passed >= 0
               AND assertion_failed >= 0 AND assertion_missing >= 0),
    -- 三条计数不能超过总数，否则「50 条里 51 条通过」这种行会进库。
    CONSTRAINT run_validation_runs_counts_within_total
        CHECK (assertion_passed + assertion_failed + assertion_missing <= assertion_total),

    -- 规则 3：通过必须真的通过。
    CONSTRAINT run_validation_runs_passed_exits_zero
        CHECK (status <> 'passed' OR (exit_code = 0 AND timed_out = false)),
    CONSTRAINT run_validation_runs_passed_has_no_missing
        CHECK (status <> 'passed' OR (assertion_missing = 0 AND assertion_failed = 0)),
    CONSTRAINT run_validation_runs_passed_covers_required
        CHECK (status <> 'passed' OR jsonb_array_length(uncovered) = 0),
    -- timed-out 与自己的标志位必须一致；反过来，非超时的记录不能挂着 timed_out。
    CONSTRAINT run_validation_runs_timed_out_consistent
        CHECK ((status = 'timed-out') = (timed_out = true)),
    -- refused 必须有原因码，其余一律没有。
    CONSTRAINT run_validation_runs_refusal_required
        CHECK ((status = 'refused') = (refusal IS NOT NULL)),

    CONSTRAINT run_validation_runs_log_shape
        CHECK (log_sha256 IS NULL OR log_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT run_validation_runs_log_bytes_non_negative
        CHECK (log_bytes IS NULL OR log_bytes >= 0),
    -- 摘要与长度要么都给，要么都不给：只有一半的日志引用无法复核。
    CONSTRAINT run_validation_runs_log_paired
        CHECK ((log_sha256 IS NULL) = (log_bytes IS NULL)),

    CONSTRAINT run_validation_runs_content_hash_shape CHECK (content_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT run_validation_runs_recorded_by_not_blank CHECK (btrim(recorded_by) <> ''),

    -- 身份：同一条 run 上，一次测试跑只有一行。
    CONSTRAINT run_validation_runs_identity UNIQUE (run_id, test_run_id)
);

CREATE TABLE run_validation_assertions (
    id             uuid    PRIMARY KEY,
    project_id     uuid    NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    validation_id  uuid    NOT NULL REFERENCES run_validation_runs (id) ON DELETE CASCADE,

    -- 归一后的标准 id（大写、去空白、连字符分隔）。归一在应用层做，库层只认形状。
    assertion_id   text    NOT NULL,
    outcome        text    NOT NULL,
    detail         text,

    -- 批准清单里的顺序。未通过的标准按这个顺序展示，比按字母序更有用。
    position       integer NOT NULL,

    CONSTRAINT run_validation_assertions_assertion_not_blank
        CHECK (btrim(assertion_id) <> ''),
    CONSTRAINT run_validation_assertions_assertion_length
        CHECK (char_length(assertion_id) <= 200),
    CONSTRAINT run_validation_assertions_outcome_known
        CHECK (outcome IN ('passed', 'failed', 'missing')),
    CONSTRAINT run_validation_assertions_detail_length
        CHECK (detail IS NULL OR char_length(detail) <= 500),
    CONSTRAINT run_validation_assertions_position_non_negative CHECK (position >= 0),
    -- 同一个标准在一次测试跑里只能有一个结论。
    CONSTRAINT run_validation_assertions_identity UNIQUE (validation_id, assertion_id)
);

-- 按工单读历史：新的在前。
CREATE INDEX run_validation_runs_by_order
    ON run_validation_runs (project_id, work_order_id, recorded_at DESC);

-- 按 run 读：同一条 run 可能被验证多次。
CREATE INDEX run_validation_runs_by_run
    ON run_validation_runs (project_id, run_id, recorded_at DESC);

-- 「这个候选最近一次验证结论」是审核页每次刷新都要问的。
CREATE INDEX run_validation_runs_by_candidate
    ON run_validation_runs (project_id, candidate_sha, recorded_at DESC);

-- 替代工单找「哪些标准红过」。
CREATE INDEX run_validation_assertions_failed
    ON run_validation_assertions (validation_id, position)
    WHERE outcome <> 'passed';

COMMENT ON TABLE run_validation_runs IS
    '单次受信测试跑的记录。按 (run_id, test_run_id) 唯一，只追加，不覆盖。';
COMMENT ON TABLE run_validation_assertions IS
    '逐条标准的结论。拆表是为了让「哪几条没通过」能被单独查询与约束。';

COMMENT ON COLUMN run_validation_runs.candidate_sha IS
    '被钉住的候选提交。必须与结单候选（closure_reports.candidate_sha）一致。';
COMMENT ON COLUMN run_validation_runs.profile_rev IS
    '当时那套验证规则的版本号；与 profile_digest 一起回答「规则有没有被改过」。';
COMMENT ON COLUMN run_validation_runs.profile_digest IS
    '规则内容的指印。只存版本号的话，改完不升版就没人发现。';
COMMENT ON COLUMN run_validation_runs.status IS
    'passed / failed / errored / timed-out / uncovered / refused。由 RP-V02 的纯函数判定，本表只登记。';
COMMENT ON COLUMN run_validation_runs.uncovered IS
    '必选断言里去向为 missing 的标识，按批准顺序排列。status=passed 时必为空。';
COMMENT ON COLUMN run_validation_runs.assertion_total IS
    '断言条数。三条计数之和不能超过它——「50 条里 51 条通过」这种行不许进库。';
COMMENT ON COLUMN run_validation_runs.evidence IS
    '验证引用的制品清单 [{artifactId,kind,sha256,byteSize}]，写入前已核过 ready 与归属。';
COMMENT ON COLUMN run_validation_runs.refusal IS
    '拒绝原因码，仅 status=refused 时非空。';
COMMENT ON COLUMN run_validation_runs.content_hash IS
    '内容指纹，不含 recorded_at——重传同一份记录要回放，不是写第二行。';
COMMENT ON COLUMN run_validation_runs.log_artifact_id IS
    '日志制品的引用。日志正文在存储里，这里只留指针与摘要。';
