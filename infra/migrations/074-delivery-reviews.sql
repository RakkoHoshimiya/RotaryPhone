-- depends-on: 010-projects, 011-command-receipts, 012-project-events, 013-repositories, 014-repository-baselines, 030-work-orders, 051-run-leases, 053-run-stop, 070-artifacts, 073-closure-reports, 075-validation-results
--
-- 交付审核：人看过证据之后做的那一次判断。
--
-- 三件事决定这张表的形状。
--
--  1. 一次审核是一个新行，不是对已有行的修改。`closure_reports` 是只追加的，
--     `work_orders.state` 只记录「现在在哪」，两者都不能回答「谁在什么时候、
--     看着哪一份证据、做出了什么判断」。所以判断本身要单独存。行的存在就是
--     证据：能改写的行证明不了任何人看过什么。
--
--  2. 行里钉死它看到的东西。`closure_id` 与 `evidence_hash` 是审核人打开时的那
--     一份字节；`order_version` 是他看到的工单版本。事后结单被追加、工单被改，
--     这些列不会跟着变——于是「我审核的是 v3 那份」永远可核对，而不会随着当前
--     状态一起漂移成「我审核的是最新那份」。
--
--  3. 判定与状态转移分列记录。`decision` 说人是同意、退回还是挂起；`to_state`
--     说这带来了什么。两者本该一致，所以库里也有约束钉住（见
--     delivery_reviews_decision_target）；写成两列是因为读的时候需要两个问题
--     的答案：这张单被怎么判的（`decision`），它现在在哪（`to_state` 与工单行）。
--
-- 不做的事：这里不存「证据内容」。证据在 `closure_reports`、`artifacts`、
-- `run_validation_runs` 里，各有各的只追加机制。复制一份进来就会有两份会分叉的
-- 真相，而分叉之后没人说得清哪份是被审的那份。

CREATE TABLE delivery_reviews (
    id                   uuid        PRIMARY KEY,
    project_id           uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    -- 复合外键：审核不可能挂到别的项目的工单上。
    work_order_id        uuid        NOT NULL,
    -- 审核时工单的类型。决定走哪一道门（design / development / test /
    -- acceptance），也决定「通过」意味着什么。存快照而不是每次 JOIN 回
    -- work_orders：类型是审核时的输入，工单后来的改动不该改写历史判断。
    work_order_type      text        NOT NULL,

    -- 三种判断，对应状态机里的三条出边：
    --   pass   -> approve -> done
    --   return -> rework  -> ready
    --   block  -> reject  -> blocked
    decision             text        NOT NULL,
    from_state           text        NOT NULL DEFAULT 'review',
    to_state             text        NOT NULL,

    -- 审核人打开的那一版工单。之后工单再变，这一列仍是当时的事实。
    order_version        integer     NOT NULL,
    resulting_version    integer     NOT NULL,

    -- 被审的那份结单，以及它当时的内容摘要。两者一起回答「哪一份证据」。
    closure_id           uuid        NOT NULL,
    closure_attempt      integer     NOT NULL,
    evidence_hash        char(64)    NOT NULL,
    -- 候选与基线从结单里抄一份：审核结论要能在不 JOIN 的情况下被引用，
    -- 且 V07 签署的正是这个 SHA。允许为空——设计单本来就不产生候选提交。
    candidate_sha        char(40),
    base_sha             char(40),

    -- 验收「通过」必须有同一候选的签署。这里只钉签署行，不复制签署内容：
    -- RP-V07 才是签署的归属地。没有外键是因为 074 先于签署表存在，
    -- 由应用层在两个写路径上互相校验（见 review-order.ts 的签名端口）。
    signature_id         uuid,

    -- 门给出的阻塞项与观察项。blockers 非空时 decision 不能是 pass（库里钉住）。
    -- findings 不是问题：改了哪些没声明的文件、有哪些未解决的遗留项，都属
    -- 于「审核人该看见但不该由机器否决」的东西。
    blockers             jsonb       NOT NULL DEFAULT '[]',
    findings             jsonb       NOT NULL DEFAULT '[]',

    -- 退回与挂起必须说明理由：一个没有理由的「不行」只是把往返成本转嫁给
    -- 作者，什么信息都没传达。通过则可以不带。
    reason               text,

    reviewer             text        NOT NULL,
    decided_at           timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT delivery_reviews_order_fk
        FOREIGN KEY (project_id, work_order_id)
        REFERENCES work_orders (project_id, id) ON DELETE CASCADE,
    CONSTRAINT delivery_reviews_closure_fk
        FOREIGN KEY (closure_id) REFERENCES closure_reports (id) ON DELETE RESTRICT,
    CONSTRAINT delivery_reviews_decision_known
        CHECK (decision IN ('pass', 'return', 'block')),
    CONSTRAINT delivery_reviews_type_known
        CHECK (work_order_type IN ('design', 'development', 'test', 'acceptance')),
    CONSTRAINT delivery_reviews_from_state_review
        CHECK (from_state = 'review'),
    -- 判定到落点的映射是固定的：通过就是 done，退回就是 ready，挂起就是
    -- blocked。允许别的组合等于允许「通过了但没完成」这种说不清楚的结论。
    CONSTRAINT delivery_reviews_decision_target CHECK (
        (decision = 'pass' AND to_state = 'done')
        OR (decision = 'return' AND to_state = 'ready')
        OR (decision = 'block' AND to_state = 'blocked')
    ),
    -- 机器只在没有阻塞项时说通过。人可以把通过驳回去（改判退回），但不能把
    -- 有阻塞项的东西判成通过——否则 blockers 就成了一张装饰用的清单。
    CONSTRAINT delivery_reviews_pass_has_no_blockers
        CHECK (decision <> 'pass' OR jsonb_array_length(blockers) = 0),
    -- 验收单的通过必须有签署行。没有签署的验收「通过」是自证。
    CONSTRAINT delivery_reviews_acceptance_pass_signed CHECK (
        NOT (work_order_type = 'acceptance' AND decision = 'pass')
        OR signature_id IS NOT NULL
    ),
    CONSTRAINT delivery_reviews_reason_required CHECK (
        decision = 'pass'
        OR (reason IS NOT NULL AND btrim(reason) <> '')
    ),
    CONSTRAINT delivery_reviews_reason_length
        CHECK (reason IS NULL OR char_length(reason) <= 2000),
    CONSTRAINT delivery_reviews_reviewer_not_blank CHECK (btrim(reviewer) <> ''),
    CONSTRAINT delivery_reviews_evidence_hash_shape
        CHECK (evidence_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT delivery_reviews_candidate_shape
        CHECK (candidate_sha IS NULL OR candidate_sha ~ '^[0-9a-f]{40}$'),
    CONSTRAINT delivery_reviews_base_shape
        CHECK (base_sha IS NULL OR base_sha ~ '^[0-9a-f]{40}$'),
    CONSTRAINT delivery_reviews_order_version_positive CHECK (order_version >= 1),
    CONSTRAINT delivery_reviews_resulting_version_positive CHECK (resulting_version >= 1),
    CONSTRAINT delivery_reviews_resulting_version_ahead
        CHECK (resulting_version = order_version + 1),
    CONSTRAINT delivery_reviews_attempt_positive CHECK (closure_attempt >= 1),
    CONSTRAINT delivery_reviews_blockers_is_array
        CHECK (jsonb_typeof(blockers) = 'array'),
    CONSTRAINT delivery_reviews_findings_is_array
        CHECK (jsonb_typeof(findings) = 'array')
);

-- 一个版本只审一次。
--
-- 这不是为了省行：两次审核同一个 order_version 意味着有两条互不相让的结论
-- 同时声称自己是对 v3 的判定，而工单只有一个州。真发生了，正确的结果是并发
-- 冲突，不是后写覆盖。
CREATE UNIQUE INDEX delivery_reviews_one_per_version
    ON delivery_reviews (work_order_id, order_version);

CREATE INDEX delivery_reviews_by_order
    ON delivery_reviews (project_id, work_order_id, decided_at DESC);
CREATE INDEX delivery_reviews_by_reviewer
    ON delivery_reviews (project_id, reviewer, decided_at DESC);
-- 按候选查审核结论：V05/V07 要回答「这个 SHA 被谁审过、结论是什么」。
CREATE INDEX delivery_reviews_by_candidate
    ON delivery_reviews (project_id, candidate_sha, decided_at DESC)
    WHERE candidate_sha IS NOT NULL;
-- 被挂起的分单是运营要看的那一小组，不该扫全表。
CREATE INDEX delivery_reviews_blocked
    ON delivery_reviews (project_id, decided_at DESC)
    WHERE decision = 'block';

-- 判定是证据。能改写的判定证明不了任何人看过什么，所以这里在存储层就锁住，
-- 不只靠应用层自觉。
CREATE FUNCTION delivery_reviews_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'delivery reviews are append-only: row % cannot be updated', OLD.id
        USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER delivery_reviews_no_update
    BEFORE UPDATE ON delivery_reviews
    FOR EACH ROW
    EXECUTE FUNCTION delivery_reviews_append_only();

COMMENT ON TABLE delivery_reviews IS
    '人工审核判定：谁在看哪一份结单、按哪道门、判成什么';
COMMENT ON COLUMN delivery_reviews.work_order_type IS
    '审核时的工单类型快照，决定走哪道门（design/development/test/acceptance）';
COMMENT ON COLUMN delivery_reviews.decision IS
    'pass/return/block，对应状态机的 approve/rework/reject';
COMMENT ON COLUMN delivery_reviews.order_version IS
    '审核人看到的那一版工单；不是当前版本';
COMMENT ON COLUMN delivery_reviews.evidence_hash IS
    '被审结单的 content_hash；与库里的值不符即拒收，保证审的是同一份证据';
COMMENT ON COLUMN delivery_reviews.candidate_sha IS
    '被审候选提交；设计单为空。V07 的签署与它比对';
COMMENT ON COLUMN delivery_reviews.signature_id IS
    '验收通过时使用的签署行（RP-V07）；非验收或非通过为空';
COMMENT ON COLUMN delivery_reviews.blockers IS
    '门判定出的阻塞项 [{code, detail}]；非空则 decision 不能是 pass';
COMMENT ON COLUMN delivery_reviews.findings IS
    '应该给人看但不否决的观察项 [{code, detail}]';
COMMENT ON COLUMN delivery_reviews.reason IS
    '退回与挂起必须给出；通过可为空';
