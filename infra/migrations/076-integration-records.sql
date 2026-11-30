-- Integration intents: the record of "we are about to move this ref, and here is
-- exactly what we promised to put there".
--
-- Five rules decide the shape of this table, each one from a way the naive
-- version loses evidence:
--
-- 1. **The intent is written before the ref moves.** A row here says "at this
--    moment we intended to take ref R from A to B, on behalf of approval V".
--    If the process dies between the conditional update and the bookkeeping,
--    the only surviving evidence of what happened is this row. Writing it
--    afterwards means a crash leaves a moved ref and no explanation.
--
-- 2. **One unsettled intent per ref.** Two system writers racing on one branch
--    cannot both be "in progress": the second one must read the first one's row
--    and wait. The partial unique index below makes that structural rather than
--    a convention two call sites have to honour.
--
-- 3. **The new sha is never inferred.** It is written down before the update
--    and compared with what the ref actually holds afterwards. A conditional
--    update that reports success but leaves the ref elsewhere is `unknown`,
--    not success — we record what we saw, and `observed_sha` is that column.
--
-- 4. **Approval is pinned, not looked up later.** `approval_id` and
--    `approval_version` are copied in at intent time. A later revocation makes
--    a *new* decision; it does not rewrite the fact that this integration was
--    approved when it ran. The reconciliation reader can compare the two
--    without guessing.
--
-- 5. **The candidate is the identity of the work.** `evidence` names the
--    delivery review, the validation record and any artifact digests the
--    approval rested on, so "which test results backed this sha" is answerable
--    from the row alone. Test results for another sha simply do not appear.
--
-- RP-V08 reads and writes this table over HTTP; RP-V05's trusted Git executor
-- talks to it through an injected intent port, so the runner never needs a
-- database connection of its own.

-- depends-on: 010-projects, 013-repositories, 014-repository-baselines, 074-delivery-reviews, 075-validation-results

CREATE TABLE integration_intents (
  -- The id the caller mints before doing anything. Replays carry it, so a
  -- retried request is recognised as the same intent rather than a second one.
  id                uuid        PRIMARY KEY,
  project_id        uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  repository_id     uuid        NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
  -- The branch or tag being moved. Never a range: the allow list check happens
  -- before this row is written, and the shape check here keeps a hand-written
  -- row from describing something Git would read as an option or a range.
  ref               text        NOT NULL,
  -- Where the ref stood when the intent was formed. The conditional update is
  -- "old -> new, or nothing"; this is the "or nothing" half.
  --
  -- Nullable on purpose: an intent that was refused *before* anyone read the
  -- target (an approval that does not cover this candidate, say) has no honest
  -- value here, and inventing one would put a fabricated commit id into the
  -- audit trail. Every state that actually moves a ref requires it.
  old_sha           text,
  -- What the caller promises to put there. 40 or 64 hex, lower case.
  new_sha           text        NOT NULL,
  -- The approval the integration rests on (RP-V03 delivery review) and its
  -- version at intent time. `approval_version` is what makes "was this
  -- approved before it ran" answerable after a revocation.
  approval_id       uuid        NOT NULL,
  approval_version  integer     NOT NULL DEFAULT 1,
  -- Which work order produced the candidate; needed to find the run, the
  -- closure and the validation record when someone reconciles by hand.
  work_order_id     uuid,
  -- The evidence the approval rested on. An array of {kind, id, sha256?} so a
  -- reviewer can follow each item; deliberately not a foreign key per item,
  -- because artifacts and reviews live in different tables.
  evidence          jsonb       NOT NULL DEFAULT '[]',
  -- Who is allowed to finish this intent, and under which lease. `owner` is the
  -- service id of the executor; `fence` is the attempt number of that lease.
  -- Together they answer "is this the same attempt, or a stale one".
  owner             text        NOT NULL,
  fence             text        NOT NULL,
  -- When this intent stops being valid. Past it, the executor must refuse
  -- rather than integrate on a stale approval.
  deadline          timestamptz NOT NULL,
  state             text        NOT NULL DEFAULT 'pending',
  -- How many conditional updates have been attempted for this intent. A retry
  -- increments it; the identity of the intent does not change.
  attempt           integer     NOT NULL DEFAULT 0,
  -- What the ref actually held when we last looked. NULL means "never read",
  -- which is different from "read and found nothing".
  observed_sha      text,
  -- Free-text explanation for whatever the state is. Never parsed by code; it
  -- exists so a person reading the row does not have to guess.
  detail            text,
  -- The executor's own report, verbatim, when it is not simply "the ref moved
  -- as asked". Kept as jsonb because the reconciler wants the whole receipt.
  confirmation      jsonb       NOT NULL DEFAULT '{}',
  -- The reconciliation of an intent that ended uncertain: who looked, what
  -- they saw, when. Written by RP-V08; the executor never closes these itself.
  reconciled_at     timestamptz,
  reconciled_by     text,
  requested_at      timestamptz NOT NULL DEFAULT now(),
  settled_at        timestamptz,

  CONSTRAINT integration_intents_ref_shape
    CHECK (
      char_length(ref) BETWEEN 1 AND 200
      AND btrim(ref) = ref
      AND ref NOT LIKE '-%'
      AND ref NOT LIKE 'HEAD'
      AND position('..' IN ref) = 0
      AND position('@{' IN ref) = 0
      AND ref !~ '[\s~^:*?\[\]\\]'
    ),
  CONSTRAINT integration_intents_sha_shape
    CHECK (
      old_sha IS NULL
      OR (char_length(old_sha) = 40 AND old_sha ~ '^[0-9a-f]{40}$')
      OR (char_length(old_sha) = 64 AND old_sha ~ '^[0-9a-f]{64}$')
    ),
  CONSTRAINT integration_intents_new_sha_shape
    CHECK (
      (char_length(new_sha) = 40 AND new_sha ~ '^[0-9a-f]{40}$')
      OR (char_length(new_sha) = 64 AND new_sha ~ '^[0-9a-f]{64}$')
    ),
  CONSTRAINT integration_intents_observed_sha_shape
    CHECK (
      observed_sha IS NULL
      OR (char_length(observed_sha) = 40 AND observed_sha ~ '^[0-9a-f]{40}$')
      OR (char_length(observed_sha) = 64 AND observed_sha ~ '^[0-9a-f]{64}$')
    ),
  -- A conditional update from a sha to itself is not an integration; it is a
  -- no-op that would still consume the ref's open-intent slot. Aborted intents
  -- are exempt because they never reached the point of naming an old value.
  CONSTRAINT integration_intents_moves_something
    CHECK (state = 'aborted' OR (old_sha IS NOT NULL AND old_sha <> new_sha)),
  CONSTRAINT integration_intents_state_known
    CHECK (state IN ('pending', 'applied', 'unknown', 'conflict', 'aborted')),
  -- `applied` and `conflict` are claims about what the ref holds, so they must
  -- carry the reading they are based on. `pending` may not.
  CONSTRAINT integration_intents_applied_has_observation
    CHECK (state NOT IN ('applied', 'conflict') OR observed_sha IS NOT NULL),
  CONSTRAINT integration_intents_settled_paired
    CHECK ((state = 'pending') = (settled_at IS NULL)),
  CONSTRAINT integration_intents_attempt_not_negative CHECK (attempt >= 0),
  CONSTRAINT integration_intents_approval_version_positive CHECK (approval_version >= 1),
  CONSTRAINT integration_intents_owner_not_blank CHECK (btrim(owner) <> ''),
  CONSTRAINT integration_intents_fence_shape CHECK (fence ~ '^[0-9]{1,32}$'),
  CONSTRAINT integration_intents_evidence_is_array CHECK (jsonb_typeof(evidence) = 'array'),
  CONSTRAINT integration_intents_confirmation_is_object
    CHECK (jsonb_typeof(confirmation) = 'object'),
  -- Reconciliation is V08's act. If one column is set, the other must be too:
  -- "when" without "who" cannot be audited.
  CONSTRAINT integration_intents_reconciled_paired
    CHECK ((reconciled_at IS NULL) = (reconciled_by IS NULL))
);

-- Rule 2, enforced by the database: at most one intent per ref may be in a
-- state that still owns the ref's write slot. `conflict` counts, because the
-- whole point of that state is "stop, someone must look at this ref".
CREATE UNIQUE INDEX integration_intents_one_open
    ON integration_intents (repository_id, ref)
    WHERE state IN ('pending', 'unknown', 'conflict');

-- The reconciler's query: "what is unsettled on this repository, oldest first".
CREATE INDEX integration_intents_by_repository
    ON integration_intents (repository_id, requested_at DESC);

-- Listing a work order's integrations, and answering "was this candidate ever
-- integrated, and where did it land".
CREATE INDEX integration_intents_by_candidate
    ON integration_intents (project_id, new_sha, requested_at DESC);

CREATE INDEX integration_intents_by_work_order
    ON integration_intents (work_order_id, requested_at DESC)
    WHERE work_order_id IS NOT NULL;

COMMENT ON TABLE integration_intents IS
  'RP-V05/RP-V08: one row per attempt to move a repository ref to an approved candidate. Written before the ref moves, settled after it is read back.';
COMMENT ON COLUMN integration_intents.old_sha IS
  'The ref value the conditional update requires. NULL only for intents aborted before the target was ever read.';
COMMENT ON COLUMN integration_intents.new_sha IS
  'The approved candidate sha. Never inferred from the ref after the fact.';
COMMENT ON COLUMN integration_intents.approval_id IS
  'The delivery review (RP-V03) the integration rests on; pinned at intent time, never re-resolved.';
COMMENT ON COLUMN integration_intents.approval_version IS
  'The review revision seen when the intent was formed. A later revocation is a new decision, not a rewrite.';
COMMENT ON COLUMN integration_intents.evidence IS
  'Array of {kind,id,sha256?}: the validation record and artifacts the approval rested on.';
COMMENT ON COLUMN integration_intents.fence IS
  'Lease attempt number of the executor; with owner it distinguishes this attempt from a stale one.';
COMMENT ON COLUMN integration_intents.deadline IS
  'Past this instant the intent may not be acted on; the executor must refuse and a new approval is required.';
COMMENT ON COLUMN integration_intents.attempt IS
  'How many conditional updates were tried. A retry increments it; the intent id does not change.';
COMMENT ON COLUMN integration_intents.observed_sha IS
  'What the ref actually held on the last read-back. NULL means never read, which is not "nothing there".';
COMMENT ON COLUMN integration_intents.confirmation IS
  'The executor receipt verbatim, for intents that ended in anything other than a clean move.';
COMMENT ON COLUMN integration_intents.reconciled_at IS
  'When a person (RP-V08) resolved an unsettled intent. The executor never sets this itself.';
