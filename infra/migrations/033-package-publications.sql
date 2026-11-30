-- 033-package-publications
--
-- Publication is where a task package stops being a selection and becomes a
-- record. Everything the package claims to have agreed to is frozen here:
-- which documents were approved, which work orders were in scope, what their
-- goals and allowed paths were, what evidence they must produce, and which
-- policy version was in force.
--
-- The rows are append-only. Publishing again does not edit the previous
-- revision, it writes the next one; the older row keeps its id and its hash so
-- a work order dispatched six months ago can still point at exactly the text it
-- was dispatched under.
--
-- depends-on: 011-command-receipts, 012-project-events, 023-document-review, 031-work-order-dependencies, 032-task-package-drafts

CREATE TABLE verification_profiles (
    project_id          uuid    PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
    profile_rev         integer NOT NULL,
    image_digest        text    NOT NULL,
    suite_ref           text    NOT NULL,
    suite_digest        char(64) NOT NULL,
    trusted_entry       text    NOT NULL,
    -- Criterion stable ids (AC-…) that the suite must actually assert. Listed
    -- by id rather than by count so "we run the tests" cannot be claimed by a
    -- suite that happens to be green about something else.
    required_assertions text[]  NOT NULL DEFAULT '{}',
    -- Candidate-repository self-tests. Stored so they can be shown, never run:
    -- the project owns its code, so it also owns what its own test script does.
    auxiliary_commands  text[]  NOT NULL DEFAULT '{}',
    updated_by          text    NOT NULL,
    updated_at          timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT verification_profiles_rev_positive CHECK (profile_rev >= 1),
    CONSTRAINT verification_profiles_image_digest_shape
      CHECK (image_digest ~ '^[a-z0-9][a-z0-9._/-]*@sha256:[0-9a-f]{64}$'),
    CONSTRAINT verification_profiles_suite_digest_shape CHECK (suite_digest ~ '^[0-9a-f]{64}$'),
    CONSTRAINT verification_profiles_suite_ref_not_blank CHECK (btrim(suite_ref) <> ''),
    CONSTRAINT verification_profiles_entry_not_blank CHECK (btrim(trusted_entry) <> ''),
    CONSTRAINT verification_profiles_updated_by_not_blank CHECK (btrim(updated_by) <> '')
);

CREATE TABLE package_publications (
    id             uuid   PRIMARY KEY,
    project_id     uuid   NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    package_id     uuid   NOT NULL,
    feature_id     uuid   NOT NULL,
    kind           text   NOT NULL,
    revision       integer NOT NULL,
    sha256         char(64) NOT NULL,
    snapshot       jsonb  NOT NULL,
    policy_version integer NOT NULL,
    -- Approved documents the package rests on: [{documentId,kind,revision,sha256}]
    documents      jsonb  NOT NULL DEFAULT '[]'::jsonb,
    -- Frozen verification profile and required assertions, for packages that
    -- contain test or acceptance work. NULL for planning packages.
    verification   jsonb,
    -- Independent case maintainer and rule-change approver, for pilot releases.
    pilot          jsonb,
    ready_ids      uuid[] NOT NULL DEFAULT '{}',
    published_by   text   NOT NULL,
    published_at   timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT package_publications_package
      FOREIGN KEY (project_id, package_id) REFERENCES task_packages (project_id, id) ON DELETE CASCADE,
    CONSTRAINT package_publications_identity UNIQUE (package_id, revision),
    CONSTRAINT package_publications_kind_known CHECK (kind IN ('planning', 'delivery', 'change')),
    CONSTRAINT package_publications_revision_positive CHECK (revision >= 1),
    CONSTRAINT package_publications_policy_positive CHECK (policy_version >= 1),
    CONSTRAINT package_publications_sha_shape CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT package_publications_snapshot_is_object CHECK (jsonb_typeof(snapshot) = 'object'),
    CONSTRAINT package_publications_documents_is_array CHECK (jsonb_typeof(documents) = 'array'),
    CONSTRAINT package_publications_published_by_not_blank CHECK (btrim(published_by) <> '')
);

CREATE INDEX package_publications_by_package
    ON package_publications (project_id, package_id, revision DESC);

CREATE INDEX package_publications_by_feature
    ON package_publications (project_id, feature_id, kind, revision DESC);

-- A published revision is evidence. Refusing the update at the storage layer
-- means no code path — not a fix-up script, not a console session — can quietly
-- change what a running work order was dispatched against.
CREATE FUNCTION package_publications_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'package publications are append-only: publication % cannot be updated', OLD.id
        USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER package_publications_no_update
    BEFORE UPDATE ON package_publications
    FOR EACH ROW EXECUTE FUNCTION package_publications_append_only();

-- The package row itself moves from draft to published, so it must stay
-- mutable; what it may not do is lose a revision it already handed out.
CREATE FUNCTION package_publications_revision_monotonic() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.revision < OLD.revision THEN
        RAISE EXCEPTION 'package revision cannot go backwards: % -> %', OLD.revision, NEW.revision
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER task_packages_revision_monotonic
    BEFORE UPDATE ON task_packages
    FOR EACH ROW EXECUTE FUNCTION package_publications_revision_monotonic();
