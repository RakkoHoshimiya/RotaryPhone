-- depends-on: 012-project-events, 013-repositories, 014-repository-baselines, 051-run-leases, 053-run-stop, 070-artifacts, 071-run-events
--
-- 073-closure-reports: 结单不是「执行者说完成了」，而是「一组可复核的事实同时成立」。
--
-- 四条规则决定这张表的形状。
--
-- 1. **一行一次尝试，且永不覆盖。** 主键身份是 (run_id, attempt)，不是 run_id。
--    同一条 run 重试三次就有三份报告；后到的不会改写先到的，`attempts` 那套
--    计数放在别的表，这里只追加。删除或覆盖会让「上一次它说了什么」消失，
--    而审核人复核的正是那个时刻的判断。
--
-- 2. **候选 SHA、bundle、报告三者互相钉住。** candidate_sha 与 bundle_artifact_id
--    之间存在唯一可核验的关系：bundle 里那个提交就是 candidate_sha。分开存是
--    为了能回答「这行报告当时引用的制品还在不在」，而不是让一行文本自己作证。
--    bundle_artifact_id / report_artifact_id 外键指向 artifacts，且写入时已核过
--    state='ready' 与 sha256——不可读的制品不许成为结单依据。
--
-- 3. **自报路径与实际路径分开存。** claimed_paths 是 Harness 自己写的
--    changedPathsClaim，observed_paths 是受信 Git 采集的，path_discrepancy 是两者
--    的差集（confirmed / claimedOnly / observedOnly）。合成一个数组就等于让自报
--    覆盖事实——这正是 RP-R08 反复强调的那条线。结单页读的是 observed_paths。
--
-- 4. **没有代码改动必须给理由，且由约束强制。** 设计单只产出文档制品是完全正常的
--    结单，但「没改代码」与「忘了写」在库里必须能分开。所以 base_sha = candidate_sha
--    时 no_code_reason 必须非空，反之必须为空——这一条不能交给应用层记得做。
--
-- state 三档：review 表示已进入审核队列；diagnostic 表示工单已不在可推进位置
-- （取消意图已提交），只留报告不推进；failed 表示执行者自报失败，同样只留报告。

CREATE TABLE closure_reports (
    id                    uuid        PRIMARY KEY,
    project_id            uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,

    run_id                uuid        NOT NULL,
    work_order_id         uuid        NOT NULL,
    attempt               integer     NOT NULL,

    -- 谁在什么 fence 上提交。fence 一并存下，是因为「晚到的候选」与
    -- 「当前这次尝试」必须能区分，否则取消后重跑的新尝试会被旧报告覆盖。
    fence                 text        NOT NULL,
    worker_id             text        NOT NULL,

    -- 执行者自报的结论。completed 才可能推进到 review；
    -- failed / blocked 保留报告但不推工单。
    outcome               text        NOT NULL,

    summary               text        NOT NULL,
    -- 「没有代码改动」的理由。base_sha = candidate_sha 时必填。
    no_code_reason        text,

    base_sha              char(40),
    candidate_sha         char(40),

    bundle_artifact_id    uuid        REFERENCES artifacts (id) ON DELETE RESTRICT,
    report_artifact_id    uuid        REFERENCES artifacts (id) ON DELETE RESTRICT,

    -- 证据清单：[{artifactId, kind, sha256, byteSize}]，写入前已逐个核过 ready 与哈希。
    evidence              jsonb       NOT NULL DEFAULT '[]'::jsonb,
    -- 验证事实：{commands:[{command,exitCode}], outcome, source}
    verification          jsonb       NOT NULL DEFAULT '{}'::jsonb,
    -- RP-R08 的实现说明，原样保存，不做加工。
    implementation_summary jsonb,

    claimed_paths         jsonb       NOT NULL DEFAULT '[]'::jsonb,
    observed_paths        jsonb       NOT NULL DEFAULT '[]'::jsonb,
    path_discrepancy      jsonb       NOT NULL DEFAULT '{}'::jsonb,
    open_issues           jsonb       NOT NULL DEFAULT '[]'::jsonb,

    -- 待补项。缺 result.json 字段时留在这里，审核人看得见。
    missing               jsonb       NOT NULL DEFAULT '[]'::jsonb,

    state                 text        NOT NULL,

    -- 结单依据的那份退出证明。可空，但一旦给了就必须与 run_exit_proofs 对上。
    exit_proof_id         uuid,
    exit_code             integer,
    exit_source           text,

    order_state_before    text        NOT NULL,
    order_state_after     text        NOT NULL,

    -- 内容指纹：不含 recorded_at，重传同一份报告要回放而不是写第二行。
    content_hash          char(64)    NOT NULL,

    recorded_by           text        NOT NULL,
    recorded_at           timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT closure_reports_run_fk
        FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id) ON DELETE CASCADE,
    CONSTRAINT closure_reports_order_fk
        FOREIGN KEY (project_id, work_order_id) REFERENCES work_orders (project_id, id) ON DELETE CASCADE,

    CONSTRAINT closure_reports_attempt_positive CHECK (attempt >= 1),
    CONSTRAINT closure_reports_fence_shape CHECK (fence ~ '^[0-9]{1,32}$'),
    CONSTRAINT closure_reports_worker_not_blank CHECK (btrim(worker_id) <> ''),

    CONSTRAINT closure_reports_outcome_known
        CHECK (outcome IN ('completed', 'failed', 'blocked')),
    CONSTRAINT closure_reports_state_known
        CHECK (state IN ('review', 'diagnostic', 'failed')),

    CONSTRAINT closure_reports_summary_not_blank CHECK (btrim(summary) <> ''),
    CONSTRAINT closure_reports_summary_length CHECK (char_length(summary) <= 4000),
    CONSTRAINT closure_reports_no_code_reason_length
        CHECK (no_code_reason IS NULL OR char_length(no_code_reason) <= 1000),

    CONSTRAINT closure_reports_base_sha_shape
        CHECK (base_sha IS NULL OR base_sha ~ '^[0-9a-f]{40}$'),
    CONSTRAINT closure_reports_candidate_sha_shape
        CHECK (candidate_sha IS NULL OR candidate_sha ~ '^[0-9a-f]{40}$'),

    -- 规则 4：没有代码改动必须给理由，有改动就不该给。
    CONSTRAINT closure_reports_no_code_reason_required
        CHECK ((base_sha IS NULL OR candidate_sha IS NULL OR base_sha <> candidate_sha)
               OR (no_code_reason IS NOT NULL AND btrim(no_code_reason) <> '')),
    CONSTRAINT closure_reports_no_code_reason_redundant
        CHECK ((base_sha IS NULL OR candidate_sha IS NULL OR base_sha = candidate_sha)
               OR no_code_reason IS NULL),

    CONSTRAINT closure_reports_evidence_is_array
        CHECK (jsonb_typeof(evidence) = 'array'),
    CONSTRAINT closure_reports_claimed_paths_is_array
        CHECK (jsonb_typeof(claimed_paths) = 'array'),
    CONSTRAINT closure_reports_observed_paths_is_array
        CHECK (jsonb_typeof(observed_paths) = 'array'),
    CONSTRAINT closure_reports_open_issues_is_array
        CHECK (jsonb_typeof(open_issues) = 'array'),
    CONSTRAINT closure_reports_missing_is_array
        CHECK (jsonb_typeof(missing) = 'array'),
    CONSTRAINT closure_reports_discrepancy_is_object
        CHECK (jsonb_typeof(path_discrepancy) = 'object'),
    CONSTRAINT closure_reports_verification_is_object
        CHECK (jsonb_typeof(verification) = 'object'),
    CONSTRAINT closure_reports_implementation_is_object
        CHECK (implementation_summary IS NULL
               OR jsonb_typeof(implementation_summary) = 'object'),

    CONSTRAINT closure_reports_content_hash_shape CHECK (content_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT closure_reports_recorded_by_not_blank CHECK (btrim(recorded_by) <> ''),

    -- 一份报告只对应一次尝试。
    CONSTRAINT closure_reports_identity UNIQUE (run_id, attempt)
);

-- 工单页要「最近一次结单说了什么」，按项目+工单倒序取第一条。
CREATE INDEX closure_reports_by_order
    ON closure_reports (project_id, work_order_id, recorded_at DESC);

-- 审核队列按待审列表翻页。
CREATE INDEX closure_reports_in_review
    ON closure_reports (project_id, recorded_at DESC)
    WHERE state = 'review';

COMMENT ON TABLE closure_reports IS
    '单次运行的结单候选。一次尝试一行，只追加。';
COMMENT ON COLUMN closure_reports.outcome IS
    '执行者自报的结论：completed / failed / blocked。只有 completed 可能推进到 review。';
COMMENT ON COLUMN closure_reports.state IS
    'review 进入审核队列 / diagnostic 只留证据 / failed 自报失败。';
COMMENT ON COLUMN closure_reports.no_code_reason IS
    '没有代码改动时的理由，例如「本单只产出设计文档」。base=candidate 时强制非空。';
COMMENT ON COLUMN closure_reports.candidate_sha IS
    '受信 Git 上实际存在的候选提交。null 表示这次尝试没有产生提交。';
COMMENT ON COLUMN closure_reports.evidence IS
    '结单引用的制品清单，写入前已核过 ready 与 sha256。';
COMMENT ON COLUMN closure_reports.claimed_paths IS
    'Harness 自报的修改路径（RP-R08 的 changedPathsClaim）。';
COMMENT ON COLUMN closure_reports.observed_paths IS
    '受信 Git 采集到的实际修改路径。结单页以此为准。';
COMMENT ON COLUMN closure_reports.path_discrepancy IS
    '自报与实际的差集：confirmed / claimedOnly / observedOnly。';
COMMENT ON COLUMN closure_reports.missing IS
    '待补项。缺 result.json 字段时留在这里，不阻断结单但审核人可见。';
COMMENT ON COLUMN closure_reports.content_hash IS
    '内容指纹，不含 recorded_at——重传同一份报告要回放，不是写第二行。';
