-- depends-on:
--
-- 010-projects: the root of the project aggregate.
--
-- Every other table hangs off `projects` through a composite foreign key, so the
-- project row must exist before anything else can. This file therefore declares
-- an empty dependency list — it is a migration root.
--
-- Slugs are the only user-visible identifier in URLs; the uuid stays internal.
-- Both are kept: the uuid is what foreign keys reference, the slug is what a
-- person types.

CREATE TABLE projects (
    id          uuid        PRIMARY KEY,
    slug        text        NOT NULL,
    name        text        NOT NULL,
    time_zone   text        NOT NULL,
    -- Bumped on every mutation so a stale editor cannot overwrite a newer edit.
    version     integer     NOT NULL DEFAULT 1,
    created_by  text        NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT projects_slug_key UNIQUE (slug),
    -- Lowercase, 2..63 chars, alphanumeric with single interior hyphens. Enforced
    -- in the database as well as the API: a second writer must not be able to
    -- smuggle in a slug the routes would have rejected.
    CONSTRAINT projects_slug_format CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$'),
    CONSTRAINT projects_slug_no_double_hyphen CHECK (slug !~ '--'),
    CONSTRAINT projects_name_not_blank CHECK (btrim(name) <> ''),
    CONSTRAINT projects_version_positive CHECK (version >= 1)
);

-- Members are principals (kind + id), but the kind is fixed to human here: a
-- service is never a project member, it acts on behalf of one. Storing only the
-- subject id keeps the column usable as an identity reference without coupling
-- this table to whichever identity provider issued it.
CREATE TABLE project_members (
    project_id  uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    member_id   text        NOT NULL,
    role        text        NOT NULL,
    granted_by  text        NOT NULL,
    granted_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, member_id),
    CONSTRAINT project_members_role_known CHECK (role IN ('owner', 'admin', 'author', 'viewer')),
    CONSTRAINT project_members_id_not_blank CHECK (btrim(member_id) <> '')
);

-- Exactly one owner per project. Transferring ownership is a deliberate
-- operation (demote then promote, in one transaction), not an accident that a
-- racing request can produce.
CREATE UNIQUE INDEX project_members_single_owner
    ON project_members (project_id)
    WHERE role = 'owner';

-- Listing "my projects" is the first query every page makes.
CREATE INDEX project_members_by_member ON project_members (member_id);
