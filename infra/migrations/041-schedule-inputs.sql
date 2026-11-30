-- 041-schedule-inputs
--
-- What the scheduler is *told* about a work order, as opposed to what it
-- computes from it (that is RP-P03, a pure function).
--
-- Three tables, each earning its place:
--
--   schedule_input_state    one row per project, holding the aggregate version
--                           every PATCH compiles against;
--   schedule_inputs         the current value of each knob, one row per work
--                           order that has been touched;
--   schedule_input_changes  append-only log of every field that changed.
--
-- The version lives at project level rather than per work order because a
-- schedule patch is reviewed as one thing: "move this milestone's orders into
-- next week" is a single decision, and a per-row version would let half of it
-- land while the other half reported a conflict the operator cannot see.
--
-- The change log exists because clearing a date is a real decision that leaves
-- no trace in the current-value table: the row simply has `planned_start = NULL`
-- afterwards, indistinguishable from "never planned". The plan asks for that
-- clearing to be recorded, so it is recorded as an event per field.
--
-- depends-on: 011-command-receipts, 012-project-events, 030-work-orders, 040-schedule-calendars

CREATE TABLE schedule_input_state (
  project_id  uuid PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  version     integer NOT NULL DEFAULT 0,
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT schedule_input_state_version_non_negative CHECK (version >= 0)
);

CREATE TABLE schedule_inputs (
  project_id     uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  work_order_id  uuid NOT NULL,
  -- Forecast effort in hours. Null means "not stated", which the scheduler
  -- reports as unscheduled rather than guessing a duration.
  estimate_hours numeric(7, 2),
  -- A fixed start date the owner has committed to, as a calendar date: it is
  -- read by humans and by the forecast, never converted to an instant here.
  planned_start  date,
  -- Earliest instant a dispatcher may start the order. Separate from the
  -- forecast on purpose: moving a plan is not the same act as holding dispatch.
  not_before     timestamptz,
  resource_kind  text,
  resource_id    text,
  version        integer NOT NULL DEFAULT 1,
  updated_by     text NOT NULL,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, work_order_id),
  CONSTRAINT schedule_inputs_work_order FOREIGN KEY (project_id, work_order_id)
    REFERENCES work_orders (project_id, id) ON DELETE CASCADE,
  -- Negative or zero effort would make a task occupy no time while still
  -- consuming a slot; reject at the storage layer as well as in the API.
  CONSTRAINT schedule_inputs_estimate_positive
    CHECK (estimate_hours IS NULL OR estimate_hours > 0),
  CONSTRAINT schedule_inputs_estimate_reasonable
    CHECK (estimate_hours IS NULL OR estimate_hours <= 10000),
  CONSTRAINT schedule_inputs_resource_kind_known
    CHECK (resource_kind IS NULL OR resource_kind IN ('human', 'harness')),
  -- A kind without an id names nothing; an id without a kind cannot be resolved.
  CONSTRAINT schedule_inputs_resource_paired
    CHECK ((resource_kind IS NULL) = (resource_id IS NULL)),
  CONSTRAINT schedule_inputs_resource_id_not_blank
    CHECK (resource_id IS NULL OR resource_id <> ''),
  CONSTRAINT schedule_inputs_version_positive CHECK (version >= 1)
);

CREATE INDEX schedule_inputs_by_start ON schedule_inputs (project_id, planned_start);
CREATE INDEX schedule_inputs_by_resource ON schedule_inputs (project_id, resource_kind, resource_id);

CREATE TABLE schedule_input_changes (
  id             uuid PRIMARY KEY,
  project_id     uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  work_order_id  uuid NOT NULL,
  field          text NOT NULL,
  old_value      text,
  new_value      text,
  version        integer NOT NULL,
  changed_by     text NOT NULL,
  changed_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT schedule_input_changes_field_known
    CHECK (field IN ('estimate_hours', 'planned_start', 'not_before', 'resource')),
  CONSTRAINT schedule_input_changes_version_positive CHECK (version >= 1),
  -- Every row must describe an actual change; a no-op entry would pad the log
  -- and make "who touched this" unreadable.
  CONSTRAINT schedule_input_changes_actually_changed
    CHECK (old_value IS DISTINCT FROM new_value)
);

CREATE INDEX schedule_input_changes_by_order
  ON schedule_input_changes (project_id, work_order_id, changed_at DESC);

-- The log is evidence, so it is append-only: an operator must not be able to
-- remove the record that they moved a committed date.
CREATE FUNCTION schedule_input_changes_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'schedule input changes are append-only: row % cannot be updated', OLD.id
    USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER schedule_input_changes_no_update
  BEFORE UPDATE ON schedule_input_changes
  FOR EACH ROW EXECUTE FUNCTION schedule_input_changes_append_only();
