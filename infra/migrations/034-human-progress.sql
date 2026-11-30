-- depends-on: 011-command-receipts, 012-project-events, 033-package-publications
--
-- 034-human-progress: what a person says about manual work while it is running.
--
-- A manual work order has no runner, no native session and no transcript. The
-- only record of "where is this" is what the person typed, so that record needs
-- its own table rather than a field on the work order:
--
-- * **History, not state.** Each entry is a statement made at a time by a person.
--   Overwriting a single `progress` column would erase exactly what an auditor
--   reads a week later — who said what, and when it stopped being true.
-- * **Append-only.** Entries are never edited. A correction is a new entry; the
--   wrong one stays visible with its timestamp, which is what makes "we said we
--   were blocked on Tuesday" checkable.
-- * **`seq` is per work order**, dense, allocated under the order row lock. It
--   orders entries within one order without depending on clock skew between two
--   people on two machines.
--
-- `content_hash` is the digest of (summary, blockers, next step, author). It is
-- what lets the command refuse to write the same statement twice in a row: two
-- identical entries mean the second one added nothing, and history full of
-- "still working" duplicates makes the interesting entry harder to find.
--
-- This table is the manual counterpart of `run_progress_reports` (RP-R04), which
-- arrives later. They are deliberately not one table: a report from a run is
-- something a process said, this is something a person said, and merging them
-- would force every reader to branch on "which of these columns are NULL
-- because the source was different".

CREATE TABLE human_progress_entries (
    id              uuid        PRIMARY KEY,
    project_id      uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    work_order_id   uuid        NOT NULL,
    -- 1-based and dense within one work order.
    seq             integer     NOT NULL,
    summary         text        NOT NULL,
    -- Short blocker strings. Empty array means "nothing blocking right now",
    -- which is not the same as "the person did not say".
    blockers        jsonb       NOT NULL DEFAULT '[]'::jsonb,
    next_step       text,
    content_hash    char(64)    NOT NULL,
    recorded_by     text        NOT NULL,
    recorded_at     timestamptz NOT NULL DEFAULT now(),
    -- The work order version this entry produced, so a reader can relate the
    -- statement to the state it was made against.
    order_version   integer     NOT NULL,

    CONSTRAINT human_progress_order_fk
        FOREIGN KEY (project_id, work_order_id) REFERENCES work_orders (project_id, id) ON DELETE CASCADE,
    CONSTRAINT human_progress_seq_positive CHECK (seq >= 1),
    CONSTRAINT human_progress_summary_not_blank CHECK (btrim(summary) <> ''),
    CONSTRAINT human_progress_summary_length CHECK (char_length(summary) <= 4000),
    CONSTRAINT human_progress_blockers_is_array CHECK (jsonb_typeof(blockers) = 'array'),
    CONSTRAINT human_progress_next_step_length
        CHECK (next_step IS NULL OR char_length(next_step) <= 2000),
    CONSTRAINT human_progress_content_hash_shape CHECK (content_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT human_progress_recorded_by_not_blank CHECK (btrim(recorded_by) <> ''),
    CONSTRAINT human_progress_order_version_positive CHECK (order_version >= 1),
    CONSTRAINT human_progress_seq_unique UNIQUE (work_order_id, seq)
);

CREATE INDEX human_progress_by_order ON human_progress_entries (project_id, work_order_id, seq DESC);

-- An entry is a statement someone made. Editing it after the fact would let a
-- later reader see a claim its author never made.
CREATE FUNCTION human_progress_entries_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'human progress entries are append-only: entry % cannot be updated', OLD.id
        USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER human_progress_entries_no_update
    BEFORE UPDATE ON human_progress_entries
    FOR EACH ROW EXECUTE FUNCTION human_progress_entries_append_only();

COMMENT ON TABLE human_progress_entries IS
    'Append-only manual progress statements. seq is dense per work order, allocated under the order lock.';

COMMENT ON COLUMN human_progress_entries.blockers IS
    'Short blocker strings. Empty array is "nothing blocking", not "not stated".';

COMMENT ON COLUMN human_progress_entries.content_hash IS
    'Digest of (summary, blockers, next step, author); used to refuse a back-to-back duplicate.';
