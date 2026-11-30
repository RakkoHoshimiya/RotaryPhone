-- depends-on:
--
-- 011-command-receipts: the idempotency ledger for every command that changes
-- state.
--
-- This file is a migration root on purpose. A receipt remembers "this caller
-- already ran this command with this key and here is what it got back", and it
-- has to survive changes to the aggregate it names: a foreign key to `projects`
-- would make deleting a project fail on a receipt left behind by a failed
-- attempt. Whether a project exists is the caller's check, not this table's.
--
-- The unique key is (principal_id, operation, resource_id, idempotency_key).
-- `resource_id` is NOT NULL with an empty-string default because PostgreSQL
-- treats NULLs as distinct in a unique index, so a nullable column would let two
-- concurrent "create" commands both insert the same key.

CREATE TABLE IF NOT EXISTS command_receipts (
  id uuid PRIMARY KEY,
  -- The scope the command ran under. Kept for diagnosis and cleanup; the unique
  -- key below is what actually prevents double execution.
  project_id uuid NOT NULL,
  principal_id text NOT NULL,
  operation text NOT NULL CHECK (length(operation) > 0),
  resource_id text NOT NULL DEFAULT '',
  idempotency_key text NOT NULL CHECK (length(idempotency_key) > 0),
  -- Hash of the normalized request. Same key with a different hash is a client
  -- bug and must surface as 409, never as a silently replayed old result.
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  status text NOT NULL CHECK (status IN ('pending', 'completed')),
  -- The value the caller received the first time, so a replay returns it
  -- identically instead of recomputing against state that has since moved.
  result_json jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CONSTRAINT command_receipts_unique_key UNIQUE (
    principal_id, operation, resource_id, idempotency_key
  )
);

-- Aging and per-project sweep of old keys go through this index.
CREATE INDEX IF NOT EXISTS command_receipts_by_project
  ON command_receipts (project_id, created_at);

COMMENT ON TABLE command_receipts IS
  'One row per executed command key; written in the same transaction as the business change.';
