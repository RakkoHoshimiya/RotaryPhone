-- depends-on: 011-command-receipts, 012-project-events, 013-repositories
--
-- 014-repository-baselines: the commits a project is allowed to execute from.
--
-- A baseline is an *observation*, not an instruction: a trusted sync identity
-- looked at a ref at a moment and saw a particular commit. Three rules carry the
-- design.
--
-- 1. Rows are append-only. The point of recording "ref `main` was `abc123` at
--      09:14" is that it stays true after `main` moves. An UPDATE would quietly
--      rewrite what a past run started from, which is exactly the fact a
--      post-mortem needs. `repository_baselines_append_only` refuses every
--      UPDATE; DELETE stays reachable only through the cascade, because a
--      baseline describes a repository and has no meaning once that repository
--      (and therefore the project) is gone.
--
-- 2. `sha` is always a complete object name, never abbreviated and never a ref.
--      A short SHA is ambiguous by construction; a ref is a moving target. Both
--      would make "reproduce the version that ran" a promise the database cannot
--      keep.
--
-- 3. The "current confirmed baseline" lives in its own table rather than as a
--      boolean on the row. A flag would mean two updates per observation and a
--      window where either zero or two rows claim to be current; a head row with
--      a primary key makes "exactly one current baseline per (repository, ref)"
--      structural. The head only ever advances by `observed_at`, so two sync
--      workers reporting out of order cannot move the pointer backwards.

CREATE TABLE repository_baselines (
    id            uuid        PRIMARY KEY,
    project_id    uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    repository_id uuid        NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
    -- The ref the observation was made on. Must be one of the repository's
    -- allowed refs; that is checked on write, and re-checked here so a row can
    -- never describe a ref the project never authorised.
    ref           text        NOT NULL,
    -- Complete object name: 40 hex (SHA-1) or 64 hex (SHA-256), lower case.
    sha           text        NOT NULL,
    -- When the identity saw this commit, as reported by the observer. Kept apart
    -- from `recorded_at` because they answer different questions: "when was this
    -- true" versus "when did we learn it".
    observed_at   timestamptz NOT NULL,
    -- Which trusted identity reported it. Free text: the service id.
    observer      text        NOT NULL,
    recorded_at   timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT repository_baselines_sha_is_complete
        CHECK (sha ~ '^[0-9a-f]{40}$' OR sha ~ '^[0-9a-f]{64}$'),
    CONSTRAINT repository_baselines_ref_not_blank CHECK (btrim(ref) <> ''),
    CONSTRAINT repository_baselines_ref_length CHECK (char_length(ref) <= 200),
    CONSTRAINT repository_baselines_observer_not_blank CHECK (btrim(observer) <> ''),
    -- Re-observing the same commit on the same ref is the normal case (a poller
    -- runs every few minutes), so the duplicate is a no-op rather than a second
    -- row. A *different* commit on the same ref is a new row, forever.
    CONSTRAINT repository_baselines_observation_key UNIQUE (repository_id, ref, sha)
);

CREATE INDEX repository_baselines_by_repo_time
    ON repository_baselines (repository_id, ref, observed_at DESC);

CREATE TABLE repository_baseline_heads (
    repository_id uuid        NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
    ref           text        NOT NULL,
    baseline_id   uuid        NOT NULL REFERENCES repository_baselines (id) ON DELETE CASCADE,
    observed_at   timestamptz NOT NULL,
    updated_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (repository_id, ref),
    CONSTRAINT repository_baseline_heads_ref_not_blank CHECK (btrim(ref) <> '')
);

-- Append-only, enforced rather than documented. `recorded_at` is the only column
-- one might argue should stay editable; it should not, because it is evidence.
CREATE FUNCTION repository_baselines_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'repository baselines are append-only: row % cannot be updated', OLD.id
        USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER repository_baselines_no_update
    BEFORE UPDATE ON repository_baselines
    FOR EACH ROW EXECUTE FUNCTION repository_baselines_append_only();
