-- 042-plan-forecasts
--
-- A published forecast snapshot: "given these schedule inputs, at this moment,
-- the plan looks like this".
--
-- Three tables, and the split matters:
--
--   plan_forecasts         one row per publication, immutable.
--   plan_forecast_entries  one row per work order in that publication, immutable.
--   plan_forecast_heads    exactly one current row per project, mutable.
--
-- The snapshot is immutable because it is evidence. "The date we told the
-- customer last Tuesday" must not change because someone edited an estimate on
-- Wednesday; a reader that wants the newest answer reads the head, a reader that
-- wants to know what was promised reads the old snapshot.
--
-- The head is a separate table rather than an `is_current` flag on the snapshot
-- for a boring reason: a flag would be an UPDATE against an otherwise
-- append-only row, and append-only triggers are how this codebase keeps evidence
-- honest (see 014-repository-baselines, 031-work-order-dependencies).
--
-- The forecast result is *derived*, so it is stored as a document (entries plus
-- a few roll-up counters) and never as the truth about a work order. Nothing in
-- the control plane reads a date from here to decide what to do; the scheduler
-- reads it to show a plan. That is why there is no foreign key from entries back
-- into anything mutable except the work order identity.
--
-- depends-on: 012-project-events, 031-work-order-dependencies, 040-schedule-calendars, 041-schedule-inputs

CREATE TABLE plan_forecasts (
  id                uuid PRIMARY KEY,
  project_id        uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  -- The schedule input version this snapshot describes. Together with
  -- input_hash it is the identity of "which plan was computed".
  input_version     integer NOT NULL,
  -- sha256 over the exact inputs the forecast consumed. If the version matches
  -- but the hash does not, the inputs changed without bumping their version:
  -- that is a bug worth detecting rather than publishing over.
  input_hash        char(64) NOT NULL,
  -- Why this snapshot exists. Recorded because "nobody touched anything but the
  -- date moved" is a question that gets asked about a published plan.
  trigger           text NOT NULL,
  -- The clock the forecast used. Stored explicitly: the result is a function of
  -- "now", and reproducing a snapshot without knowing its now is impossible.
  as_of             timestamptz NOT NULL,
  -- Minuted as_of, so a retry a few milliseconds later still recognises itself.
  as_of_bucket      timestamptz NOT NULL,
  horizon_days      integer NOT NULL,
  computed_at       timestamptz NOT NULL DEFAULT now(),
  computed_by       text NOT NULL,
  -- Which working calendar the arithmetic used. Kept on the snapshot because a
  -- project may hold several and the choice is part of the answer, not an
  -- implementation detail.
  calendar_id       uuid,
  entry_count       integer NOT NULL DEFAULT 0,
  scheduled_count   integer NOT NULL DEFAULT 0,
  unscheduled_count integer NOT NULL DEFAULT 0,
  hours_demand      numeric(9, 2) NOT NULL DEFAULT 0,
  hours_placed      numeric(9, 2) NOT NULL DEFAULT 0,
  span_start        date,
  span_end          date,
  CONSTRAINT plan_forecasts_input_version_non_negative
    CHECK (input_version >= 0),
  CONSTRAINT plan_forecasts_input_hash_shape
    CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT plan_forecasts_trigger_known
    CHECK (trigger IN ('manual', 'input-change', 'periodic')),
  CONSTRAINT plan_forecasts_horizon_positive
    CHECK (horizon_days > 0),
  CONSTRAINT plan_forecasts_counts_non_negative
    CHECK (
      entry_count >= 0
      AND scheduled_count >= 0
      AND unscheduled_count >= 0
      AND scheduled_count + unscheduled_count = entry_count
    ),
  CONSTRAINT plan_forecasts_hours_non_negative
    CHECK (hours_demand >= 0 AND hours_placed >= 0 AND hours_placed <= hours_demand + 0.01),
  CONSTRAINT plan_forecasts_span_order
    CHECK (span_start IS NULL OR span_end IS NULL OR span_start <= span_end)
);

CREATE TABLE plan_forecast_entries (
  forecast_id       uuid NOT NULL REFERENCES plan_forecasts (id) ON DELETE CASCADE,
  project_id        uuid NOT NULL,
  work_order_id     uuid NOT NULL,
  starts_at         timestamptz,
  ends_at           timestamptz,
  start_local_date  date,
  reason            text NOT NULL,
  -- Predecessors whose unknown finish is the binding constraint, as a JSON array
  -- of ids. Small and read whole, so a child table would buy nothing.
  blocking          jsonb NOT NULL DEFAULT '[]'::jsonb,
  conflict_with     uuid,
  resource_kind     text,
  resource_id       text,
  placed_hours      numeric(7, 2) NOT NULL DEFAULT 0,
  PRIMARY KEY (forecast_id, work_order_id),
  CONSTRAINT plan_forecast_entries_reason_known
    CHECK (reason IN (
      'scheduled', 'completed', 'in_progress', 'dependency_unknown',
      'dependency_not_done', 'missing_estimate', 'missing_resource',
      'no_calendar', 'resource_conflict', 'no_capacity'
    )),
  -- A placed entry has both ends; an unplaced one has neither. Half a placement
  -- is not a state the scheduler can produce, so the table rejects it.
  CONSTRAINT plan_forecast_entries_placement_is_whole
    CHECK ((starts_at IS NULL) = (ends_at IS NULL)),
  CONSTRAINT plan_forecast_entries_blocking_is_array
    CHECK (jsonb_typeof(blocking) = 'array'),
  CONSTRAINT plan_forecast_entries_placed_hours_non_negative
    CHECK (placed_hours >= 0),
  CONSTRAINT plan_forecast_entries_resource_paired
    CHECK ((resource_kind IS NULL) = (resource_id IS NULL)),
  CONSTRAINT plan_forecast_entries_resource_kind_known
    CHECK (resource_kind IS NULL OR resource_kind IN ('human', 'harness'))
);

CREATE INDEX plan_forecast_entries_by_order
  ON plan_forecast_entries (project_id, work_order_id);

CREATE TABLE plan_forecast_heads (
  project_id    uuid PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  forecast_id   uuid NOT NULL REFERENCES plan_forecasts (id) ON DELETE CASCADE,
  input_version integer NOT NULL,
  input_hash    char(64) NOT NULL,
  as_of_bucket  timestamptz NOT NULL,
  published_at  timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT plan_forecast_heads_version_non_negative
    CHECK (input_version >= 0)
);

-- "Show me the last N publications" is the only history query there is.
CREATE INDEX plan_forecasts_by_project_version
  ON plan_forecasts (project_id, input_version DESC, computed_at DESC);

-- One snapshot per (inputs, clock minute).
--
-- A retry a few milliseconds later is the same question and must not create a
-- second answer, so the identity includes the minuted `as_of`: inside one minute
-- the recompute finds the earlier row instead of publishing a near-duplicate.
-- Past that minute the answer genuinely may differ — the forecast is a function
-- of "now" — so a new publication is correct rather than duplicated.
CREATE UNIQUE INDEX plan_forecasts_identity
  ON plan_forecasts (project_id, input_version, input_hash, as_of_bucket);

-- A published snapshot is evidence: neither the header nor its entries may be
-- edited afterwards. Correcting a forecast means publishing a new one.
CREATE FUNCTION plan_forecasts_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'plan forecasts are append-only: row % cannot be updated', OLD.id
    USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER plan_forecasts_no_update
  BEFORE UPDATE ON plan_forecasts
  FOR EACH ROW EXECUTE FUNCTION plan_forecasts_append_only();

CREATE FUNCTION plan_forecast_entries_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'plan forecast entries are append-only: entry % cannot be updated', OLD.work_order_id
    USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER plan_forecast_entries_no_update
  BEFORE UPDATE ON plan_forecast_entries
  FOR EACH ROW EXECUTE FUNCTION plan_forecast_entries_append_only();

COMMENT ON TABLE plan_forecasts IS
  'Immutable publication of a computed forecast. Read plan_forecast_heads for the current one.';
COMMENT ON COLUMN plan_forecasts.input_hash IS
  'sha256 of the exact inputs consumed; a version match with a hash mismatch means the inputs changed without a version bump.';
COMMENT ON COLUMN plan_forecasts.as_of IS
  'The clock the forecast used. The result is a function of now, so this is part of the answer.';
