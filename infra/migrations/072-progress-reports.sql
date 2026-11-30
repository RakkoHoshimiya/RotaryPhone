-- depends-on: 012-project-events, 013-repositories, 014-repository-baselines, 051-run-leases, 052-run-sessions, 071-run-events
--
-- 072-progress-reports: what a run said about its own progress, and where
-- "current progress" actually points.
--
-- Every five minutes a run writes one report (RP-R02 decides *when*). This file
-- decides what happens to those reports, and it is two tables rather than one
-- column for four reasons:
--
-- 1. **History is append-only; the pointer is mutable.** A report is a statement
--    made at a moment by a process. Overwriting it would erase exactly what a
--    reader comes back for an hour later. But "where is this work now" must be a
--    single cheap row per work order, or every dashboard becomes a correlated
--    subquery. So: `run_progress_reports` never changes, and
--    `work_order_progress_pointers` holds exactly one row per order.
--
-- 2. **A late report is legal, and it must not rewind the body.** Reports arrive
--    out of order for ordinary reasons — a retried slot, a runner that was
--    offline. Ordinal 3 landing after ordinal 4 goes into history and is read
--    back there; it does *not* become "current", because doing so would show a
--    reader an older state than the one they saw a minute ago. That single rule
--    is why the pointer carries an ordinal instead of a timestamp: `recorded_at`
--    says when we learned it, `ordinal` says where it belongs in the timeline,
--    and only the second one may move the pointer.
--
-- 3. **`(run_id, slot_key)` is the identity of a report, and
--    `(run_id, ordinal)` is its position.** The slot key comes from the runner's
--    clock (RP-R02) and is stable across retries, so a resend is the same
--    report. The ordinal is the position in that run's timeline; two different
--    reports cannot share one, because then "the report at position 4" would
--    have two answers.
--
-- 4. **A new run takes the pointer; an old run cannot take it back.** Work
--    orders are retried, and each attempt is a new run with its own timeline
--    starting at ordinal 1. So the pointer stores the `run_queue_seq` it belongs
--    to: a report from an older run is refused the pointer by arithmetic, not by
--    a heuristic about states. Without that column, "which run is current" would
--    have to be re-derived by every caller and would silently disagree.
--
-- What this file deliberately does not do:
--  * It does not decide the stage vocabulary. That is shared with RP-R01's
--    summariser, which owns the labels; the strings are constrained here so a
--    typo cannot land in the table.
--  * It does not store the transcript. Long-form activity is `run_events`
--    (071); a progress report is a bounded summary with citations into it.
--  * It does not move the work order. Progress is not a state transition; the
--    order is moved by its own commands (RP-W12/W13), and a report that says
--    "done" does not close anything.

CREATE TABLE run_progress_reports (
    id                  uuid        PRIMARY KEY,
    project_id          uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    run_id              uuid        NOT NULL,
    work_order_id       uuid        NOT NULL,
    -- The lease attempt this report was written under. A report from attempt 1
    -- stays attributed to attempt 1 even after the run is retried.
    attempt             integer     NOT NULL,
    -- From RP-R02's clock: `<runId>@p<n>` or `<runId>@m<n>`. Stable across
    -- retries, which is what makes a resend recognisable.
    slot_key            text        NOT NULL,
    -- Position in this run's timeline. Dense is not required; monotonic use is.
    ordinal             integer     NOT NULL,
    stage               text        NOT NULL,
    summary             text        NOT NULL,
    completed           jsonb       NOT NULL DEFAULT '[]'::jsonb,
    next_step           text,
    blockers            jsonb       NOT NULL DEFAULT '[]'::jsonb,
    citations           jsonb       NOT NULL DEFAULT '[]'::jsonb,
    -- False when nothing locatable supports the report. Kept as its own column
    -- because "we have no evidence" is an answer a reader must be able to filter
    -- on, not a blank field.
    evidence_available  boolean     NOT NULL DEFAULT false,
    evidence_note       text,
    -- True when the heartbeat moved but nothing substantive happened. This is
    -- the flag that separates "working" from "alive".
    idle                boolean     NOT NULL DEFAULT false,
    heartbeat           jsonb       NOT NULL DEFAULT '{}'::jsonb,
    rejected_claims     jsonb       NOT NULL DEFAULT '[]'::jsonb,
    -- How much the report can be trusted: verified / self-reported / inferred.
    source              text        NOT NULL,
    generated_at        timestamptz,
    -- Digest of the report body. Two rows with the same slot key and the same
    -- digest are the same report; the same key with a different digest is a
    -- conflict, never a silent overwrite.
    content_hash        char(64)    NOT NULL,
    received_by         text        NOT NULL,
    recorded_at         timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT run_progress_reports_run_fk
        FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id) ON DELETE CASCADE,
    CONSTRAINT run_progress_reports_order_fk
        FOREIGN KEY (project_id, work_order_id) REFERENCES work_orders (project_id, id) ON DELETE CASCADE,
    CONSTRAINT run_progress_reports_attempt_positive CHECK (attempt >= 1),
    CONSTRAINT run_progress_reports_ordinal_positive CHECK (ordinal >= 1),
    CONSTRAINT run_progress_reports_slot_key_shape
        CHECK (slot_key ~ '^[A-Za-z0-9][A-Za-z0-9._@:-]{0,199}$'),
    CONSTRAINT run_progress_reports_stage_known
        CHECK (stage IN ('planning', 'editing', 'testing', 'reviewing', 'blocked', 'done', 'unknown')),
    CONSTRAINT run_progress_reports_source_known
        CHECK (source IN ('verified', 'self-reported', 'inferred')),
    CONSTRAINT run_progress_reports_summary_not_blank CHECK (btrim(summary) <> ''),
    CONSTRAINT run_progress_reports_summary_length CHECK (char_length(summary) <= 600),
    CONSTRAINT run_progress_reports_next_step_length
        CHECK (next_step IS NULL OR char_length(next_step) <= 200),
    CONSTRAINT run_progress_reports_evidence_note_length
        CHECK (evidence_note IS NULL OR char_length(evidence_note) <= 500),
    CONSTRAINT run_progress_reports_completed_is_array CHECK (jsonb_typeof(completed) = 'array'),
    CONSTRAINT run_progress_reports_blockers_is_array CHECK (jsonb_typeof(blockers) = 'array'),
    CONSTRAINT run_progress_reports_citations_is_array CHECK (jsonb_typeof(citations) = 'array'),
    CONSTRAINT run_progress_reports_rejected_is_array CHECK (jsonb_typeof(rejected_claims) = 'array'),
    CONSTRAINT run_progress_reports_heartbeat_is_object CHECK (jsonb_typeof(heartbeat) = 'object'),
    CONSTRAINT run_progress_reports_content_hash_shape CHECK (content_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT run_progress_reports_received_by_not_blank CHECK (btrim(received_by) <> ''),
    -- One report per slot, and one report per position.
    CONSTRAINT run_progress_reports_slot_unique UNIQUE (run_id, slot_key),
    CONSTRAINT run_progress_reports_ordinal_unique UNIQUE (run_id, ordinal)
);

CREATE INDEX run_progress_reports_by_run
    ON run_progress_reports (project_id, run_id, ordinal DESC);

CREATE INDEX run_progress_reports_by_order
    ON run_progress_reports (project_id, work_order_id, recorded_at DESC);

-- A stored report is a thing a process said. Editing it afterwards would let a
-- later reader read a claim its author never made, and would make "this run said
-- it was blocked at 14:20" impossible to check.
CREATE FUNCTION run_progress_reports_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'run progress reports are append-only: report % cannot be updated', OLD.id
        USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER run_progress_reports_no_update
    BEFORE UPDATE ON run_progress_reports
    FOR EACH ROW EXECUTE FUNCTION run_progress_reports_append_only();

-- Where "current progress" points, one row per work order.
--
-- `run_queue_seq` is the reason this table needs a column that is not just a
-- foreign key. A retried work order gets a new run whose ordinals start again at
-- 1, so comparing ordinals across runs is meaningless. Comparing the queue
-- position of the two runs is not: it is monotonic per install and already
-- unique. A report from an older run loses by arithmetic and never has to be
-- special-cased.
CREATE TABLE work_order_progress_pointers (
    project_id      uuid        NOT NULL,
    work_order_id   uuid        NOT NULL,
    run_id          uuid        NOT NULL,
    report_id       uuid        NOT NULL REFERENCES run_progress_reports (id) ON DELETE CASCADE,
    ordinal         integer     NOT NULL,
    stage           text        NOT NULL,
    summary         text        NOT NULL,
    run_queue_seq   bigint      NOT NULL,
    updated_at      timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT work_order_progress_pointers_pkey PRIMARY KEY (project_id, work_order_id),
    CONSTRAINT work_order_progress_pointers_order_fk
        FOREIGN KEY (project_id, work_order_id) REFERENCES work_orders (project_id, id) ON DELETE CASCADE,
    CONSTRAINT work_order_progress_pointers_run_fk
        FOREIGN KEY (project_id, run_id) REFERENCES runs (project_id, id) ON DELETE CASCADE,
    CONSTRAINT work_order_progress_pointers_ordinal_positive CHECK (ordinal >= 1),
    CONSTRAINT work_order_progress_pointers_seq_positive CHECK (run_queue_seq >= 1),
    CONSTRAINT work_order_progress_pointers_stage_known
        CHECK (stage IN ('planning', 'editing', 'testing', 'reviewing', 'blocked', 'done', 'unknown'))
);

COMMENT ON TABLE run_progress_reports IS
    'Append-only periodic progress reports from a run. One row per (run, slot_key) and per (run, ordinal).';
COMMENT ON COLUMN run_progress_reports.slot_key IS
    'Stable report key from the runner clock (RP-R02). Identifies a report across retries.';
COMMENT ON COLUMN run_progress_reports.ordinal IS
    'Position in this run''s timeline. A late report keeps its position and does not move the pointer.';
COMMENT ON COLUMN run_progress_reports.content_hash IS
    'Digest of the report body; same slot + same digest is a replay, same slot + different digest is a conflict.';
COMMENT ON COLUMN run_progress_reports.evidence_available IS
    'False means nothing locatable supports the report; the reader must be able to filter on this.';
COMMENT ON COLUMN run_progress_reports.idle IS
    'True when the heartbeat moved but nothing substantive happened. Separates "working" from "alive".';
COMMENT ON TABLE work_order_progress_pointers IS
    'Single "current progress" pointer per work order. Advanced by ordinal within a run, by queue position across runs.';
COMMENT ON COLUMN work_order_progress_pointers.run_queue_seq IS
    'Queue position of the run this pointer belongs to; makes "an older run cannot take it back" arithmetic instead of a heuristic.';
