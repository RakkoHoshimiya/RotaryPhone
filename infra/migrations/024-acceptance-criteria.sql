-- depends-on: 022-document-revisions

-- Acceptance criteria are carried inside `document_revisions.structured.criteria`
-- and mirrored here, one row per (document, revision, stable id).
--
-- The mirror exists because evidence links to a standard, not to a document:
-- "AC-042-01 passed" has to be resolvable to *which revision said that*, and it
-- has to keep resolving after the requirement is revised. A JSON array inside a
-- revision can only be searched by reading every revision body.

CREATE TABLE IF NOT EXISTS acceptance_criteria (
  project_id   uuid NOT NULL,
  document_id  uuid NOT NULL,
  rev          integer NOT NULL,
  stable_id    text NOT NULL,
  ordinal      integer NOT NULL,
  description  text NOT NULL,
  required     boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT acceptance_criteria_pkey PRIMARY KEY (document_id, rev, stable_id),
  CONSTRAINT acceptance_criteria_document
    FOREIGN KEY (project_id, document_id)
    REFERENCES documents (project_id, id) ON DELETE CASCADE,
  CONSTRAINT acceptance_criteria_revision
    FOREIGN KEY (document_id, rev)
    REFERENCES document_revisions (document_id, rev) ON DELETE CASCADE,
  CONSTRAINT acceptance_criteria_rev_positive CHECK (rev >= 1),
  CONSTRAINT acceptance_criteria_ordinal_non_negative CHECK (ordinal >= 0),
  -- `AC-042-01` and friends. The prefix is what makes a stable id recognisable
  -- when it appears in a test report or a commit message.
  CONSTRAINT acceptance_criteria_stable_id_shape
    CHECK (stable_id ~ '^AC-[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$'),
  CONSTRAINT acceptance_criteria_description_not_blank CHECK (btrim(description) <> ''),
  CONSTRAINT acceptance_criteria_description_length CHECK (char_length(description) <= 500)
);

CREATE INDEX IF NOT EXISTS acceptance_criteria_by_revision
  ON acceptance_criteria (document_id, rev, ordinal);

-- Evidence links by stable id alone, across revisions of the same requirement.
CREATE INDEX IF NOT EXISTS acceptance_criteria_by_stable
  ON acceptance_criteria (project_id, stable_id);

-- The index is generated in the same statement that writes the revision, which
-- is what makes "同事务索引" true even when a later writer forgets to call an
-- API helper: there is no path that stores a revision without its index.
CREATE OR REPLACE FUNCTION index_revision_criteria() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  entry   jsonb;
  seen    text[] := ARRAY[]::text[];
  ordinal integer := 0;
  sid     text;
  body    text;
  req     boolean;
BEGIN
  IF NEW.structured IS NULL OR NOT (NEW.structured ? 'criteria') THEN
    RETURN NEW;
  END IF;

  IF jsonb_typeof(NEW.structured -> 'criteria') <> 'array' THEN
    RAISE EXCEPTION 'acceptance criteria must be an array, got %',
      jsonb_typeof(NEW.structured -> 'criteria') USING ERRCODE = '22023';
  END IF;

  FOR entry IN SELECT value FROM jsonb_array_elements(NEW.structured -> 'criteria') LOOP
    IF jsonb_typeof(entry) <> 'object' THEN
      -- A bare string cannot carry a stable id, and a positional id would be
      -- silently renumbered the moment someone inserts a criterion above it,
      -- which is exactly the evolution this table has to survive.
      RAISE EXCEPTION
        'acceptance criterion #% must be an object with stableId and description; a bare string loses its identity across revisions',
        ordinal + 1 USING ERRCODE = '22023';
    END IF;

    sid := btrim(coalesce(entry ->> 'stableId', ''));
    body := btrim(coalesce(entry ->> 'description', ''));
    req := coalesce((entry ->> 'required')::boolean, true);

    IF sid = '' THEN
      RAISE EXCEPTION 'acceptance criterion #% is missing stableId', ordinal + 1 USING ERRCODE = '22023';
    END IF;
    IF body = '' THEN
      RAISE EXCEPTION 'acceptance criterion % has an empty description', sid USING ERRCODE = '22023';
    END IF;
    IF char_length(body) > 500 THEN
      RAISE EXCEPTION 'acceptance criterion % description is longer than 500 characters', sid
        USING ERRCODE = '22023';
    END IF;
    IF sid = ANY (seen) THEN
      RAISE EXCEPTION 'acceptance criterion % appears twice in the same revision', sid
        USING ERRCODE = '22023';
    END IF;

    seen := seen || sid;
    INSERT INTO acceptance_criteria
      (project_id, document_id, rev, stable_id, ordinal, description, required, created_at)
    VALUES
      (NEW.project_id, NEW.document_id, NEW.rev, sid, ordinal, body, req, NEW.created_at);
    ordinal := ordinal + 1;
  END LOOP;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS document_revisions_index_criteria ON document_revisions;
CREATE TRIGGER document_revisions_index_criteria
  AFTER INSERT ON document_revisions
  FOR EACH ROW EXECUTE FUNCTION index_revision_criteria();
