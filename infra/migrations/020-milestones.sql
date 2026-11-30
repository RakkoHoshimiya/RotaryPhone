-- depends-on: 010-projects, 011-command-receipts, 012-project-events
--
-- 020-milestones: dated waypoints the project's work is aimed at.
--
-- Two decisions are worth stating, because both are the kind that look cosmetic
-- until someone reads the data from another time zone.
--
-- 1. `target_date` is a calendar date, not an instant. A milestone is "the end of
--    March", not "2026-03-31T00:00:00Z". The moment a calendar date is stored as
--    an instant it acquires a zone, and every reader elsewhere starts disagreeing
--    about which day it falls on — the 31st in Shanghai is the 30th in Los
--    Angeles. The project's own `time_zone` is what gives the date its meaning,
--    and that is already on the project row. `created_at`/`updated_at` stay
--    `timestamptz` because they are moments, not days.
--
-- 2. The owner is a project member, enforced by a composite foreign key rather
--    than a check in the API. A milestone owned by a non-member is not a
--    validation nicety: it is a row naming someone who can never act on it, and
--    it can only be produced by a race between "edit milestone" and "remove
--    member". The composite key makes that state unrepresentable instead of
--    merely rejected on the happy path.

CREATE TABLE milestones (
    id          uuid        PRIMARY KEY,
    project_id  uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    -- Stable, URL-safe handle for the milestone inside its project. Titles get
    -- edited; links in a document must not break when they do.
    slug        text        NOT NULL,
    title       text        NOT NULL,
    -- Null means "planned, not yet dated". An undated milestone is a real
    -- planning state, not a missing field waiting to be filled in.
    target_date date,
    owner_id    text        NOT NULL,
    version     integer     NOT NULL DEFAULT 1,
    created_by  text        NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT milestones_project_slug_key UNIQUE (project_id, slug),
    CONSTRAINT milestones_title_not_blank CHECK (btrim(title) <> ''),
    CONSTRAINT milestones_title_length CHECK (char_length(title) <= 120),
    CONSTRAINT milestones_slug_format CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$'),
    CONSTRAINT milestones_version_positive CHECK (version >= 1),
    -- No ON DELETE action: a member who still owns milestones cannot be silently
    -- dropped, because that would either orphan the milestone or delete it along
    -- with the membership. Reassign first, then remove.
    CONSTRAINT milestones_owner_is_member
        FOREIGN KEY (project_id, owner_id) REFERENCES project_members (project_id, member_id)
);

-- The project page lists milestones by target date with undated ones last; the
-- index carries the same ordering so that read does not need a sort.
CREATE INDEX milestones_by_project_date
    ON milestones (project_id, target_date NULLS LAST, id);

-- "What is mine to deliver" is the second query every project page makes.
CREATE INDEX milestones_by_owner ON milestones (project_id, owner_id);
