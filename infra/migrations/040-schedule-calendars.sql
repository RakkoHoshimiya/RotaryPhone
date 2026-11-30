-- 040-schedule-calendars
--
-- The working calendar is a *policy* table pair: a project-level calendar plus
-- per-date overrides, and a per-resource daily capacity cap. The arithmetic that
-- turns them into UTC intervals lives in `packages/domain/src/scheduling/calendar.ts`
-- so that the scheduler, the API and the UI all fold the same numbers.
--
-- Two things are deliberately stored as JSON rather than as child rows:
--   * the weekly rule (`work_week`) is read as a whole, never queried by day;
--   * an exception's windows only make sense together with the exception date.
-- Row-shredding them would add joins for zero query capability.
--
-- Time zones are stored as IANA names, never as offsets: an offset captured at
-- insert time would silently become wrong at the next DST change.
--
-- depends-on: 010-projects, 012-project-events

CREATE TABLE working_calendars (
  id            uuid PRIMARY KEY,
  project_id    uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  name          text NOT NULL,
  time_zone     text NOT NULL,
  work_week     jsonb NOT NULL DEFAULT '[]'::jsonb,
  version       integer NOT NULL DEFAULT 1,
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT working_calendars_project_name_key UNIQUE (project_id, name),
  CONSTRAINT working_calendars_name_format
    CHECK (name ~ '^[a-z0-9][a-z0-9._-]{0,62}$'),
  -- Only the *container* shape is enforced here. PostgreSQL forbids subqueries
  -- in CHECK, so an element-wise rule ("every day is 0-6, every interval has
  -- start < end") cannot be expressed; `assertCalendar` in the domain module is
  -- the authority and every write path goes through it.
  CONSTRAINT working_calendars_work_week_is_array
    CHECK (jsonb_typeof(work_week) = 'array'),
  CONSTRAINT working_calendars_time_zone_not_blank
    CHECK (time_zone <> ''),
  CONSTRAINT working_calendars_version_positive
    CHECK (version >= 1)
);

-- Exceptions are keyed by date, so a holiday and a special opening cannot both
-- claim the same day — the last writer would otherwise win silently and the
-- schedule would depend on insertion order.
CREATE TABLE working_calendar_exceptions (
  calendar_id    uuid NOT NULL REFERENCES working_calendars (id) ON DELETE CASCADE,
  exception_date date NOT NULL,
  kind           text NOT NULL,
  intervals      jsonb NOT NULL DEFAULT '[]'::jsonb,
  note           text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (calendar_id, exception_date),
  CONSTRAINT working_calendar_exceptions_kind
    CHECK (kind IN ('holiday', 'open')),
  CONSTRAINT working_calendar_exceptions_intervals_is_array
    CHECK (jsonb_typeof(intervals) = 'array'),
  -- A holiday carries no windows; if it did, readers would have to guess whether
  -- "closed" means the empty list or the flag.
  CONSTRAINT working_calendar_exceptions_holiday_is_closed
    CHECK (kind <> 'holiday' OR intervals = '[]'::jsonb),
  -- A special opening with no windows is the same thing as a holiday, and two
  -- spellings for one fact is how schedules drift.
  CONSTRAINT working_calendar_exceptions_open_has_windows
    CHECK (kind <> 'open' OR jsonb_array_length(intervals) > 0)
);

-- First-pass capacity is a daily budget per resource (a person, or a harness
-- instance). It is a cap, not a reservation: reservations belong to the schedule
-- itself, which is why there is no booking table here.
CREATE TABLE schedule_capacities (
  project_id     uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  resource_kind  text NOT NULL,
  resource_id    text NOT NULL,
  hours_per_day  numeric(5, 2) NOT NULL DEFAULT 8,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, resource_kind, resource_id),
  CONSTRAINT schedule_capacities_kind
    CHECK (resource_kind IN ('human', 'harness')),
  CONSTRAINT schedule_capacities_hours
    CHECK (hours_per_day > 0 AND hours_per_day <= 24)
);

CREATE INDEX working_calendars_by_project
  ON working_calendars (project_id, name);

CREATE INDEX working_calendar_exceptions_by_date
  ON working_calendar_exceptions (calendar_id, exception_date);

CREATE INDEX schedule_capacities_by_resource
  ON schedule_capacities (project_id, resource_kind, resource_id);
