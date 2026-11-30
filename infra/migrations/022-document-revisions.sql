-- depends-on: 011-command-receipts, 012-project-events, 021-features
--
-- 022-document-revisions: requirement, plan and acceptance documents, kept as an
-- append-only history of revisions.
--
-- Four decisions shape the schema.
--
-- 1. **A document is the stable identity; a revision is the content.** Work
--    orders, tickets and acceptance criteria quote `{documentId, revisionNo,
--    sha256}`. If the body lived on the document row, saving a second revision
--    would rewrite what an already-issued reference points at. So the document
--    row holds only identity and the pointer to the latest revision, and every
--    revision is its own immutable row.
--
-- 2. **Revisions are append-only, enforced by a trigger.** `UPDATE` on
--    `document_revisions` raises SQLSTATE 42501. Approval status is *not* stored
--    per revision as a mutable field that can be walked back: the review
--    workflow (RP-D04) appends a new revision when content changes, and records
--    a signature separately. A history that can be edited is not a history.
--
-- 3. **One logical document per (project, scope, kind, feature).** Two
--    requirement documents for the same feature would each look authoritative,
--    and readers would have no rule for picking one. The unique index uses a
--    sentinel UUID for the project scope because PostgreSQL treats NULLs as
--    distinct, which is exactly the bug this constraint exists to prevent.
--
-- 4. **`scope = 'feature'` and `scope = 'project'` are disjoint shapes.** A
--    feature-scoped document must name a feature; a project-scoped document must
--    not; and only `overview` may be project-scoped. Expressed as one `CHECK`
--    rather than three nullable conventions, so an impossible row cannot be
--    written even by hand.

CREATE TABLE documents (
    id          uuid        PRIMARY KEY,
    project_id  uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    scope       text        NOT NULL,
    -- NULL for project-scoped documents. Paired with `scope` by CHECK below.
    feature_id  uuid,
    kind        text        NOT NULL,
    title       text        NOT NULL DEFAULT '',
    status      text        NOT NULL DEFAULT 'draft',
    -- The revision counter. Also the compare-and-set token for edits: a caller
    -- that read revision 3 must present expectedVersion = 3 to append revision 4.
    current_rev integer     NOT NULL DEFAULT 1,
    -- The revision a reviewer signed. NULL until a document is approved; set by
    -- RP-D04 and never inferred, because "latest" and "approved" diverge the
    -- moment someone drafts an edit on top of an approved version.
    approved_rev integer,
    created_by  text        NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT documents_scope_known CHECK (scope IN ('feature', 'project')),
    CONSTRAINT documents_scope_shape CHECK ((scope = 'feature') = (feature_id IS NOT NULL)),
    CONSTRAINT documents_kind_known
        CHECK (kind IN ('requirement', 'plan', 'acceptance_report', 'overview')),
    -- Only a project-level overview may sit above the feature tree.
    CONSTRAINT documents_kind_scope CHECK ((scope = 'project') = (kind = 'overview')),
    CONSTRAINT documents_status_known CHECK (status IN ('draft', 'in_review', 'approved')),
    CONSTRAINT documents_current_rev_positive CHECK (current_rev >= 1),
    CONSTRAINT documents_approved_rev_positive CHECK (approved_rev IS NULL OR (approved_rev >= 1 AND approved_rev <= current_rev)),
    -- An approved document must name the revision that was signed. The converse
    -- is deliberately *not* required: drafting a candidate on top of an approved
    -- document leaves status = 'draft' while approved_rev keeps pointing at the
    -- signed revision, which is exactly how readers keep seeing the agreed text
    -- while the candidate is being written.
    CONSTRAINT documents_approved_shape CHECK (status <> 'approved' OR approved_rev IS NOT NULL),
    CONSTRAINT documents_title_length CHECK (char_length(title) <= 200),

    -- Referenced by document_revisions so a revision cannot claim a different
    -- project than its document.
    CONSTRAINT documents_project_id_key UNIQUE (project_id, id),
    -- Composite reference: a feature-scoped document can only name a feature of
    -- the same project, which a single-column foreign key could not express.
    CONSTRAINT documents_feature_same_project
        FOREIGN KEY (project_id, feature_id) REFERENCES features (project_id, id)
);

-- One logical document per (project, scope, kind, feature). The sentinel UUID
-- stands in for NULL so that project-scoped documents are also unique.
CREATE UNIQUE INDEX documents_logical_key
    ON documents (
        project_id,
        scope,
        kind,
        COALESCE(feature_id, '00000000-0000-0000-0000-000000000000'::uuid)
    );

CREATE INDEX documents_by_feature ON documents (project_id, feature_id, kind);

CREATE TABLE document_revisions (
    document_id   uuid        NOT NULL,
    project_id    uuid        NOT NULL,
    rev           integer     NOT NULL,
    -- SHA-256 over the canonical form of (body, structured). Recomputed on every
    -- read; a mismatch means the row was altered outside the API.
    sha256        char(64)    NOT NULL,
    body          text        NOT NULL,
    structured    jsonb       NOT NULL DEFAULT '{}'::jsonb,
    byte_size     integer     NOT NULL,
    -- Draft revisions are visible to authors only; readers see approved content.
    review_status text        NOT NULL DEFAULT 'draft',
    author        text        NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),

    PRIMARY KEY (document_id, rev),

    CONSTRAINT document_revisions_document
        FOREIGN KEY (project_id, document_id) REFERENCES documents (project_id, id) ON DELETE CASCADE,
    CONSTRAINT document_revisions_rev_positive CHECK (rev >= 1),
    CONSTRAINT document_revisions_sha_shape CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    -- 256 KiB ceiling, matching MAX_BODY_BYTES plus room for structured fields.
    -- A document that grows past this is a document that should be split.
    CONSTRAINT document_revisions_byte_size CHECK (byte_size >= 0 AND byte_size <= 262144),
    CONSTRAINT document_revisions_review_known
        CHECK (review_status IN ('draft', 'in_review', 'approved', 'rejected')),
    CONSTRAINT document_revisions_structured_object CHECK (jsonb_typeof(structured) = 'object'),
    CONSTRAINT document_revisions_author_not_blank CHECK (btrim(author) <> '')
);

CREATE INDEX document_revisions_by_document ON document_revisions (document_id, rev DESC);

-- Append-only: a revision is a historical record, not a working row.
CREATE FUNCTION document_revisions_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'document revisions are append-only: % cannot be updated', OLD.document_id
        USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER document_revisions_no_update
    BEFORE UPDATE ON document_revisions
    FOR EACH ROW EXECUTE FUNCTION document_revisions_append_only();
