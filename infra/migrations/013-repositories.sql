-- Repository registry: which Git sources a project may execute against.
--
-- Registration is a policy decision, not a transfer: this table records an
-- approved source and the refs that may be resolved, and nothing here clones or
-- fetches. RP-G01 reads a row and does the fetching in the runner, so a
-- registered-but-compromised source never gets the API's credentials.
--
-- `credential_ref` is a *reference* — the name of an entry in the runner's
-- credential store — never a secret. Storing material here would put a
-- long-lived credential in a table that many people can read.

-- depends-on: 010-projects, 011-command-receipts, 012-project-events

CREATE TABLE repositories (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  name text NOT NULL,
  source_ref text NOT NULL,
  allowed_refs text[] NOT NULL DEFAULT '{}',
  credential_ref text,
  version integer NOT NULL DEFAULT 1,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT repositories_name_format
    CHECK (name ~ '^[a-z0-9][a-z0-9._-]{0,62}$'),
  CONSTRAINT repositories_version_positive CHECK (version >= 1),

  -- A source ref must look like a URL with an approved scheme *and* must not
  -- carry a password or a query string. `https://user:pw@host/repo` and
  -- `https://host/repo?token=x` are the two ways a "reference" turns into a
  -- secret, so the CHECK rejects the shapes rather than trusting the API. A bare
  -- user name (`ssh://git@host/repo`) is the canonical SSH spelling and is not a
  -- secret, so it stays allowed.
  CONSTRAINT repositories_source_ref_shape
    CHECK (source_ref ~ '^(https|ssh|git)://[^?#]+$' AND source_ref !~ '//[^/]*:[^/]*@'),

  -- A ref that can be expressed as a shell-dangerous string or as a range is
  -- not a ref this registry will store. Globs, `..`, `~`, `^`, `:` and leading
  -- dashes are all rejected here as well as in the API, because a row inserted
  -- by hand must obey the same policy as one inserted by a request.
  --
  -- CHECK cannot loop over an array, so the elements are joined and matched
  -- once: an empty entry, a leading dash, a `..`/`~`/`^`/`:`/`*`/space anywhere,
  -- or a `\` all fail.
  CONSTRAINT repositories_allowed_refs_shape
    CHECK (
      array_position(allowed_refs, '') IS NULL
      AND array_to_string(allowed_refs, ',') !~ '[\s~^:*?\[\]\\]'
      AND array_to_string(allowed_refs, ',') !~ '(^|,)(-|\.\.)'
      AND array_to_string(allowed_refs, ',') !~ '\.\.'
    ),

  CONSTRAINT repositories_credential_ref_shape
    CHECK (credential_ref IS NULL OR credential_ref ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),

  -- Names are unique per project, not globally: two projects may each have a
  -- repository called "app", and the name is only ever resolved inside a project.
  CONSTRAINT repositories_project_name_key UNIQUE (project_id, name),

  -- One source may be registered under several names (a fork and a mirror, say),
  -- but the same source twice in one project is always a mistake.
  CONSTRAINT repositories_project_source_key UNIQUE (project_id, source_ref)
);

-- The read path is always "the repositories of one project", ordered by name.
CREATE INDEX repositories_by_project ON repositories (project_id, name);
