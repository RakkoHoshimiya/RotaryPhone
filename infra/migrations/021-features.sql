-- depends-on: 011-command-receipts, 012-project-events, 020-milestones
--
-- 021-features: the product-facing unit of work, with a stable per-project key.
--
-- Three decisions carry the design.
--
-- 1. The human key (`FEAT-042`) is allocated inside the same transaction that
--    inserts the row, from `number`, under the project row lock. A sequence
--    object would hand out numbers before the transaction commits, so a second
--    writer could commit `FEAT-041` before the first committed `FEAT-042` —
--    and the ids in every document, commit message and bug report people wrote
--    in between would point at the wrong feature. Allocating after the lock
--    means the number order matches the commit order.
--
-- 2. `number` and `feature_key` are immutable. They are printed in documents,
--    quoted in tickets and referenced by acceptance criteria (`AC-042-01`); a
--    renumber would silently repoint all of them. The API never updates them and
--    nothing in this library does either.
--
-- 3. A feature belongs to exactly one milestone and at most one parent, and both
--    must be in the same project. That is enforced by composite foreign keys
--    rather than by the API, so a concurrent "move the milestone to another
--    project" (or a bug in a future endpoint) cannot produce a row that names a
--    milestone its project cannot see. The composite key needs a unique index on
--    the referenced side; `milestones` only has `(id)` and `(project_id, slug)`,
--    so this migration adds `(project_id, id)` to it. Adding an index is the only
--    change it makes to a table it does not own, and 021 depends on 020, so the
--    index is always present by the time anything can insert a feature.
--
-- The parent chain itself cannot be constrained by a foreign key: PostgreSQL
-- foreign keys reject dangling and self references, not cycles. Cycles are
-- prevented in `apps/api/src/features/mutations.ts`, which walks the chain under
-- the same project lock that allocates the number.

CREATE UNIQUE INDEX milestones_project_id_id_key ON milestones (project_id, id);

CREATE TABLE features (
    id           uuid        PRIMARY KEY,
    project_id   uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    -- Monotonic per project. Never reused, never renumbered.
    number       integer     NOT NULL,
    -- `FEAT-` plus the number, zero padded to three digits. Stored rather than
    -- computed so that the key people quote stays exactly what the database
    -- decided, even if the formatting rule ever changes.
    feature_key  text        NOT NULL,
    title        text        NOT NULL,
    -- A short abstract. The requirement itself lives in a document (RP-D03);
    -- this column exists so lists and pickers can be rendered without reading
    -- documents, not so someone can paste a specification into it.
    summary      text        NOT NULL DEFAULT '',
    milestone_id uuid,
    owner_id     text        NOT NULL,
    parent_id    uuid,
    version      integer     NOT NULL DEFAULT 1,
    created_by   text        NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT features_project_number_key UNIQUE (project_id, number),
    -- Target of the self-referential parent foreign key below.
    CONSTRAINT features_project_id_key UNIQUE (project_id, id),
    CONSTRAINT features_number_positive CHECK (number >= 1),
    CONSTRAINT features_feature_key_format CHECK (feature_key ~ '^FEAT-[0-9]{3,}$'),
    CONSTRAINT features_title_not_blank CHECK (btrim(title) <> ''),
    CONSTRAINT features_title_length CHECK (char_length(title) <= 200),
    CONSTRAINT features_summary_length CHECK (char_length(summary) <= 2000),
    CONSTRAINT features_version_positive CHECK (version >= 1),
    CONSTRAINT features_owner_is_member
        FOREIGN KEY (project_id, owner_id) REFERENCES project_members (project_id, member_id),
    CONSTRAINT features_no_self_parent CHECK (parent_id IS NULL OR parent_id <> id),
    CONSTRAINT features_parent_same_project
        FOREIGN KEY (project_id, parent_id) REFERENCES features (project_id, id),
    CONSTRAINT features_milestone_same_project
        FOREIGN KEY (project_id, milestone_id) REFERENCES milestones (project_id, id)
);

-- The unique key already serves "list a project's features in ascending key
-- order"; these cover the three filters and joins that do not.
CREATE INDEX features_by_owner ON features (project_id, owner_id);
CREATE INDEX features_by_milestone ON features (project_id, milestone_id);
CREATE INDEX features_by_parent ON features (project_id, parent_id);
