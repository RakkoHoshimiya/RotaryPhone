-- depends-on: 011-command-receipts, 012-project-events, 022-document-revisions, 024-acceptance-criteria
--
-- Review decisions on document revisions.
--
-- A decision is a new row, never an edit: `document_revisions` is append-only,
-- so `review_status` on that row cannot carry the answer (it was written before
-- anybody read the text). The decision therefore lives here, and `documents`
-- keeps a pointer (`status`, `approved_rev`) to the latest one.
--
-- Two columns are pinned at approval time and never recomputed from the current
-- row: `sha256` says *which bytes* were approved, and `rev` says which revision.
-- Together they are what makes "the approved plan is the input to dispatch"
-- checkable later — a document that was edited after approval must fail to match
-- its approval, rather than silently inheriting it.

CREATE TABLE document_reviews (
    id          uuid        PRIMARY KEY,
    project_id  uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    document_id uuid        NOT NULL,
    rev         integer     NOT NULL,
    -- The hash of the revision as it was when the decision was taken.
    sha256      char(64)    NOT NULL,
    decision    text        NOT NULL,
    -- Required for a rejection: "no" without a reason is not a review, it is a
    -- message that costs the author another round trip to decode.
    reason      text,
    reviewer    text        NOT NULL,
    decided_at  timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT document_reviews_document_fk
        FOREIGN KEY (project_id, document_id) REFERENCES documents (project_id, id) ON DELETE CASCADE,
    CONSTRAINT document_reviews_revision_fk
        FOREIGN KEY (document_id, rev) REFERENCES document_revisions (document_id, rev) ON DELETE CASCADE,
    CONSTRAINT document_reviews_decision_known CHECK (decision IN ('submit', 'approve', 'reject')),
    CONSTRAINT document_reviews_sha_format CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT document_reviews_rev_positive CHECK (rev >= 1),
    CONSTRAINT document_reviews_reviewer_not_blank CHECK (btrim(reviewer) <> ''),
    CONSTRAINT document_reviews_reason_shape CHECK (
        (decision = 'reject' AND reason IS NOT NULL AND btrim(reason) <> '')
        OR (decision <> 'reject' AND (reason IS NULL OR char_length(reason) <= 2000))
    ),
    CONSTRAINT document_reviews_reason_length CHECK (reason IS NULL OR char_length(reason) <= 2000)
);

-- One approval per revision: re-approving is not a second decision, it is the
-- same decision repeated, and a second row would let two different hashes claim
-- to be "the" approval of revision n.
CREATE UNIQUE INDEX document_reviews_one_approval
    ON document_reviews (document_id, rev)
    WHERE decision = 'approve';

CREATE INDEX document_reviews_by_document
    ON document_reviews (project_id, document_id, decided_at DESC);
CREATE INDEX document_reviews_by_reviewer
    ON document_reviews (project_id, reviewer, decided_at DESC);

-- Decisions are evidence. A row that can be rewritten proves nothing about what
-- was approved, so the table is append-only at the storage layer, not just by
-- convention in the service.
CREATE FUNCTION document_reviews_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'document review decisions are append-only: row % cannot be updated', OLD.id
        USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER document_reviews_no_update
    BEFORE UPDATE ON document_reviews
    FOR EACH ROW
    EXECUTE FUNCTION document_reviews_append_only();
