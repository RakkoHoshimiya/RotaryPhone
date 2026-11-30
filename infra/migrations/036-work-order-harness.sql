-- depends-on: 011-command-receipts, 012-project-events, 030-work-orders, 060-harness-instances
--
-- Which harness instance a work order will run on.
--
-- Two things are deliberately *not* here:
--
-- * The instance's configuration. A selection pins `(instance_id, config_version)`
--   and nothing else; a copy of the configuration would be a second answer to
--   "what executable runs this", and the two answers would drift the first time
--   an operator edits the instance. `readFrozenConfig` reads the pinned version.
-- * The run. Dispatch (RP-Q01) copies this selection into the run row; a
--   reassignment edits this table, never a queued run.
--
-- The pair is a foreign key into `harness_instance_versions`, so a pinned
-- configuration cannot disappear underneath a work order, and deleting an
-- instance that a work order still points at is refused rather than silently
-- orphaning the selection.

CREATE TABLE work_order_harness_selections (
    project_id         uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    work_order_id      uuid        PRIMARY KEY,
    instance_id        uuid        NOT NULL REFERENCES harness_instances (id) ON DELETE RESTRICT,
    -- The frozen configuration version this order was planned against.
    config_version     integer     NOT NULL,
    -- Resolved at selection time: a default left implicit would silently change
    -- meaning when the operator edits the instance's default model.
    model              text        NOT NULL,
    reasoning_effort   text,
    version            integer     NOT NULL DEFAULT 1,
    selected_by        text        NOT NULL,
    selected_at        timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT work_order_harness_order_fk
        FOREIGN KEY (project_id, work_order_id) REFERENCES work_orders (project_id, id) ON DELETE CASCADE,
    CONSTRAINT work_order_harness_config_fk
        FOREIGN KEY (instance_id, config_version) REFERENCES harness_instance_versions (instance_id, version),
    CONSTRAINT work_order_harness_version_positive CHECK (version >= 1),
    CONSTRAINT work_order_harness_model_not_blank CHECK (btrim(model) <> ''),
    CONSTRAINT work_order_harness_effort_shape
        CHECK (reasoning_effort IS NULL OR reasoning_effort ~ '^[a-z][a-z0-9_-]{0,31}$')
);

-- One row per change, so "who moved this order to another instance, and when"
-- is answerable after the fact. Only `ready` orders need this in practice
-- (drafts have no dispatch history), but recording every change keeps the two
-- paths identical and removes the "did we forget to log that state" question.
CREATE TABLE work_order_harness_history (
    id                  uuid        PRIMARY KEY,
    project_id          uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    work_order_id       uuid        NOT NULL,
    previous_instance_id uuid,
    instance_id         uuid        NOT NULL,
    previous_config_version integer,
    config_version      integer     NOT NULL,
    previous_model      text,
    model               text        NOT NULL,
    reasoning_effort    text,
    -- The work-order state at the time of the change: a `ready` reassignment is
    -- the one an auditor actually cares about.
    order_state         text        NOT NULL,
    reason              text,
    actor               text        NOT NULL,
    recorded_at         timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT work_order_harness_history_order_fk
        FOREIGN KEY (project_id, work_order_id) REFERENCES work_orders (project_id, id) ON DELETE CASCADE,
    CONSTRAINT work_order_harness_history_config_fk
        FOREIGN KEY (instance_id, config_version) REFERENCES harness_instance_versions (instance_id, version),
    CONSTRAINT work_order_harness_history_actor_not_blank CHECK (btrim(actor) <> ''),
    CONSTRAINT work_order_harness_history_reason_length CHECK (reason IS NULL OR char_length(reason) <= 500)
);

CREATE INDEX work_order_harness_history_by_order
    ON work_order_harness_history (project_id, work_order_id, recorded_at DESC);
CREATE INDEX work_order_harness_selections_by_instance
    ON work_order_harness_selections (instance_id, config_version);

-- The history is evidence: rewriting it would make the audit trail a claim
-- rather than a record.
CREATE FUNCTION work_order_harness_history_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'work order harness history is append-only: row % cannot be updated', OLD.id
        USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER work_order_harness_history_no_update
    BEFORE UPDATE ON work_order_harness_history
    FOR EACH ROW
    EXECUTE FUNCTION work_order_harness_history_append_only();
