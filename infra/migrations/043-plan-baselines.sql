-- 043-plan-baselines
--
-- A published baseline: "this is the plan we committed to, on this date, by this
-- person, with these numbers".
--
-- A forecast (042) answers "what does the plan look like now". A baseline answers
-- "what did we say it would be". Those are different questions and they must not
-- be served from the same row: a forecast is recomputed whenever an estimate
-- moves, and if the committed dates lived in the same place they would move with
-- them. A baseline therefore copies the numbers out of the forecast and keeps
-- them, and later publications never touch an earlier baseline.
--
-- Three tables, same split as 042 and for the same reason:
--
--   plan_baselines         one row per publication, immutable.
--   plan_baseline_entries  one row per work order in that publication, immutable.
--   plan_baseline_heads    exactly one current row per project, mutable.
--
-- The entries copy more than the forecast knows. A forecast entry says where a
-- work order lands; a baseline also has to keep the estimate it was measured
-- against, because the estimate is an input a human can edit after the fact and
-- "we committed to 8 hours" must survive that edit. The same applies to the
-- weight used for progress (RP-P06): it is resolved at freeze time and stored,
-- not recomputed on read, otherwise every published percentage would drift as
-- people correct their estimates.
--
-- A work order may legitimately have no estimate when a baseline is published.
-- Counting those is a feature ("this plan has three unknowns"), so the table
-- records a null estimate rather than refusing the publication; refusing would
-- mean a project with one unestimated order could never publish a plan at all.
--
-- depends-on: 011-command-receipts, 012-project-events, 042-plan-forecasts

CREATE TABLE plan_baselines (
  id                    uuid PRIMARY KEY,
  project_id            uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  -- The forecast this baseline froze. Kept as a reference rather than as a
  -- copy of its id in text so the provenance chain is checkable in SQL.
  forecast_id           uuid NOT NULL REFERENCES plan_forecasts (id),
  -- The input version the forecast described. Equal to schedule_version at the
  -- moment of publication; stored separately because "which plan" and "which
  -- inputs" are two different answers when somebody asks why a date changed.
  forecast_version      integer NOT NULL,
  -- The schedule input version in force when the baseline was frozen.
  schedule_version      integer NOT NULL,
  -- sha256 over the resolved per-work-order weights. Part of the identity: a
  -- re-publication of the same forecast with the same weights is a retry, while
  -- the same forecast with different weights is a deliberate new baseline.
  weights_hash          char(64) NOT NULL,
  -- Supersession is recorded as a link, not as a flag: the previous baseline
  -- stays exactly as it was and the new row points back at it.
  previous_baseline_id  uuid REFERENCES plan_baselines (id),
  -- Why this plan was frozen. Free text from the publisher, because the reason a
  -- date was committed to is not something a dropdown can carry.
  reason                text NOT NULL,
  published_by          text NOT NULL,
  published_at          timestamptz NOT NULL DEFAULT now(),
  entry_count           integer NOT NULL DEFAULT 0,
  scheduled_count       integer NOT NULL DEFAULT 0,
  unscheduled_count     integer NOT NULL DEFAULT 0,
  -- How many work orders in this baseline had no estimate when it was frozen.
  -- Stored as a counter so "is this plan complete" is answerable without
  -- walking the entries.
  missing_estimate_count integer NOT NULL DEFAULT 0,
  hours_demand          numeric(9, 2) NOT NULL DEFAULT 0,
  hours_placed          numeric(9, 2) NOT NULL DEFAULT 0,
  -- Sum of the resolved weights, so a progress percentage has a denominator
  -- that is frozen with the plan instead of recomputed from live inputs.
  weight_total          numeric(12, 4) NOT NULL DEFAULT 0,
  span_start            date,
  span_end              date,
  CONSTRAINT plan_baselines_forecast_version_non_negative
    CHECK (forecast_version >= 0),
  CONSTRAINT plan_baselines_schedule_version_non_negative
    CHECK (schedule_version >= 0),
  CONSTRAINT plan_baselines_weights_hash_shape
    CHECK (weights_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT plan_baselines_reason_not_blank
    CHECK (btrim(reason) <> ''),
  CONSTRAINT plan_baselines_reason_length
    CHECK (char_length(reason) <= 500),
  CONSTRAINT plan_baselines_published_by_not_blank
    CHECK (btrim(published_by) <> ''),
  CONSTRAINT plan_baselines_counts_non_negative
    CHECK (
      entry_count >= 0
      AND scheduled_count >= 0
      AND unscheduled_count >= 0
      AND missing_estimate_count >= 0
      AND missing_estimate_count <= entry_count
      AND scheduled_count + unscheduled_count = entry_count
    ),
  CONSTRAINT plan_baselines_hours_non_negative
    CHECK (hours_demand >= 0 AND hours_placed >= 0 AND hours_placed <= hours_demand + 0.01),
  CONSTRAINT plan_baselines_weight_total_non_negative
    CHECK (weight_total >= 0),
  CONSTRAINT plan_baselines_span_order
    CHECK (span_start IS NULL OR span_end IS NULL OR span_start <= span_end),
  -- A baseline supersedes a different baseline or nothing at all.
  CONSTRAINT plan_baselines_not_own_predecessor
    CHECK (previous_baseline_id IS NULL OR previous_baseline_id <> id)
);

CREATE TABLE plan_baseline_entries (
  baseline_id        uuid NOT NULL REFERENCES plan_baselines (id) ON DELETE CASCADE,
  project_id         uuid NOT NULL,
  work_order_id      uuid NOT NULL,
  -- Frozen at publication. Work order numbers are immutable (030), so this
  -- stays true; it is copied so a report does not need the order row to render.
  work_order_number  integer NOT NULL,
  -- The estimate the plan was measured against, or null when the publisher
  -- froze a plan that still had unknowns.
  estimate_hours     numeric(7, 2),
  -- The weight used for progress. Defaults to the estimate; may be set
  -- explicitly before publication for a phase that is not proportional to hours.
  weight             numeric(9, 4),
  -- The human's committed start date, if one was given. Distinct from
  -- starts_at, which is where the scheduler actually placed the work.
  planned_start      date,
  starts_at          timestamptz,
  ends_at            timestamptz,
  start_local_date   date,
  reason             text NOT NULL,
  blocking           jsonb NOT NULL DEFAULT '[]'::jsonb,
  resource_kind      text,
  resource_id        text,
  placed_hours       numeric(7, 2) NOT NULL DEFAULT 0,
  PRIMARY KEY (baseline_id, work_order_id),
  CONSTRAINT plan_baseline_entries_number_positive
    CHECK (work_order_number >= 1),
  CONSTRAINT plan_baseline_entries_estimate_positive
    CHECK (estimate_hours IS NULL OR estimate_hours > 0),
  CONSTRAINT plan_baseline_entries_weight_positive
    CHECK (weight IS NULL OR weight > 0),
  CONSTRAINT plan_baseline_entries_reason_known
    CHECK (reason IN (
      'scheduled', 'completed', 'in_progress', 'dependency_unknown',
      'dependency_not_done', 'missing_estimate', 'missing_resource',
      'no_calendar', 'resource_conflict', 'no_capacity'
    )),
  CONSTRAINT plan_baseline_entries_blocking_is_array
    CHECK (jsonb_typeof(blocking) = 'array'),
  CONSTRAINT plan_baseline_entries_placement_is_whole
    CHECK ((starts_at IS NULL) = (ends_at IS NULL)),
  CONSTRAINT plan_baseline_entries_placed_hours_non_negative
    CHECK (placed_hours >= 0),
  CONSTRAINT plan_baseline_entries_resource_paired
    CHECK ((resource_kind IS NULL) = (resource_id IS NULL)),
  CONSTRAINT plan_baseline_entries_resource_kind_known
    CHECK (resource_kind IS NULL OR resource_kind IN ('human', 'harness'))
);

CREATE INDEX plan_baseline_entries_by_order
  ON plan_baseline_entries (project_id, work_order_id);

-- "Which baseline did each work order land in over time" is the variance query
-- RP-P07 runs, and it is answered from this index without touching baselines.
CREATE INDEX plan_baselines_by_project_version
  ON plan_baselines (project_id, schedule_version DESC, published_at DESC);

CREATE TABLE plan_baseline_heads (
  project_id       uuid PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  baseline_id      uuid NOT NULL REFERENCES plan_baselines (id) ON DELETE CASCADE,
  forecast_version integer NOT NULL,
  schedule_version integer NOT NULL,
  published_at     timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT plan_baseline_heads_forecast_version_non_negative
    CHECK (forecast_version >= 0),
  CONSTRAINT plan_baseline_heads_schedule_version_non_negative
    CHECK (schedule_version >= 0)
);

-- One baseline per (forecast, resolved weights).
--
-- Publishing is a decision, and a decision repeated with the same inputs is a
-- retry rather than a second commitment. Including the weights in the identity
-- matters: re-publishing the same forecast after deciding a phase should carry
-- more weight is a genuine new baseline, not a duplicate to be swallowed.
CREATE UNIQUE INDEX plan_baselines_identity
  ON plan_baselines (project_id, forecast_id, weights_hash);

-- A baseline is what other people quote, so neither the header nor its entries
-- may be edited after publication. Correcting a plan means publishing another
-- one, which leaves the record of what was originally promised intact.
CREATE FUNCTION plan_baselines_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'plan baselines are append-only: baseline % cannot be updated', OLD.id
    USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER plan_baselines_no_update
  BEFORE UPDATE ON plan_baselines
  FOR EACH ROW EXECUTE FUNCTION plan_baselines_append_only();

CREATE FUNCTION plan_baseline_entries_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'plan baseline entries are append-only: entry % cannot be updated', OLD.work_order_id
    USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER plan_baseline_entries_no_update
  BEFORE UPDATE ON plan_baseline_entries
  FOR EACH ROW EXECUTE FUNCTION plan_baseline_entries_append_only();

COMMENT ON TABLE plan_baselines IS
  'Immutable publication of a frozen plan. Read plan_baseline_heads for the current one.';
COMMENT ON COLUMN plan_baselines.weights_hash IS
  'sha256 of the resolved per-work-order weights; part of the publication identity, so identical content is a replay.';
COMMENT ON COLUMN plan_baselines.previous_baseline_id IS
  'The baseline this one superseded, or null for the first published plan.';
COMMENT ON COLUMN plan_baseline_entries.weight IS
  'Frozen progress weight: the estimate unless the publisher set one explicitly.';
COMMENT ON COLUMN plan_baseline_entries.estimate_hours IS
  'The estimate in force at publication; null means the plan was frozen with an unknown.';
