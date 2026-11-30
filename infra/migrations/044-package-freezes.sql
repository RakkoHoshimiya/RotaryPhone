-- 044-package-freezes
--
-- Freezing a published revision: "stop handing this text out to new runs, but do
-- not touch the runs that already have it".
--
-- Publication (033) is append-only already, so nothing about the frozen text
-- changes here. What freeze adds is a *second* fact about the same revision: as
-- of this moment, no further dispatch may start against it. Keeping that in a
-- separate table rather than in a column on task_packages or
-- package_publications matters for three reasons:
--
--  1. package_publications is append-only by trigger. Adding "frozen" there
--     would mean either editing a frozen row (impossible) or writing a new
--     revision (wrong — freezing is not publishing, the text is unchanged).
--
--  2. Freezing is per *revision*, not per package. A package can publish
--     revision 2 and later have revision 1 frozen because a defect was found in
--     the old call sites. A column on the package could not express that.
--
--  3. The freeze has to record the hash it saw. If the publication row were ever
--     altered out of band, the freeze would silently start authorising a
--     different text. Storing sha256 here makes "the thing I froze" checkable
--     against "the thing that is stored" on every read.
--
-- A row here never stops a run. It only makes new dispatch and new claim refuse
-- the revision (RP-Q01, RP-Q02). Existing runs are left exactly as they are and
-- get handled by their own commands (cancel, review, rework) — the states column
-- records what was running when the freeze landed, so "we knew about them" is
-- evidence rather than a claim.
--
-- depends-on: 011-command-receipts, 012-project-events, 032-task-package-drafts, 033-package-publications

CREATE TABLE package_freezes (
    id             uuid    PRIMARY KEY,
    project_id     uuid    NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    -- FK by (project_id, package_id) so a freeze cannot be attached to a package
    -- that belongs to another project.
    package_id     uuid    NOT NULL,
    revision       integer NOT NULL,
    -- The publication hash observed at freeze time. Re-checked on every read.
    sha256         char(64) NOT NULL,
    reason         text    NOT NULL,
    frozen_by      text    NOT NULL,
    frozen_at      timestamptz NOT NULL DEFAULT now(),
    -- Work order states at the moment of the freeze, as {workOrderId: state}.
    -- Recorded so the "existing runs were not stopped" claim is auditable: a
    -- running order listed here was running before the freeze and still is.
    states         jsonb   NOT NULL DEFAULT '{}'::jsonb,
    CONSTRAINT package_freezes_package
      FOREIGN KEY (project_id, package_id) REFERENCES task_packages (project_id, id) ON DELETE CASCADE,
    CONSTRAINT package_freezes_revision_positive CHECK (revision >= 1),
    CONSTRAINT package_freezes_sha_shape CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT package_freezes_reason_not_blank CHECK (btrim(reason) <> ''),
    CONSTRAINT package_freezes_reason_length CHECK (char_length(reason) <= 500),
    CONSTRAINT package_freezes_frozen_by_not_blank CHECK (btrim(frozen_by) <> ''),
    CONSTRAINT package_freezes_states_is_object CHECK (jsonb_typeof(states) = 'object')
);

-- One freeze per revision, ever. Freezing twice would either be a no-op (and
-- then it should replay) or a second, different decision about the same text —
-- and two reasons for one revision is exactly the ambiguity this avoids.
CREATE UNIQUE INDEX package_freezes_identity ON package_freezes (package_id, revision);

CREATE INDEX package_freezes_by_project ON package_freezes (project_id, frozen_at DESC);

CREATE FUNCTION package_freezes_append_only() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'package freezes are append-only: freeze % cannot be updated', OLD.id
        USING ERRCODE = '42501';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER package_freezes_no_update
    BEFORE UPDATE ON package_freezes
    FOR EACH ROW EXECUTE FUNCTION package_freezes_append_only();

CREATE FUNCTION package_freezes_delete_forbidden() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'package freezes are append-only: freeze % cannot be deleted', OLD.id
        USING ERRCODE = '42501';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER package_freezes_no_delete
    BEFORE DELETE ON package_freezes
    FOR EACH ROW EXECUTE FUNCTION package_freezes_delete_forbidden();

COMMENT ON TABLE package_freezes IS
    'Published package revisions refused for new dispatch and new claim. Append-only; a freeze never stops an existing run.';
COMMENT ON COLUMN package_freezes.sha256 IS
    'Publication hash seen at freeze time; re-verified on read so a freeze cannot start authorising a different text.';
COMMENT ON COLUMN package_freezes.states IS
    'Work order states at freeze time, {workOrderId: state}. Evidence that existing runs were left running.';
