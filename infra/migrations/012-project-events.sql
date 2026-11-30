-- depends-on: 010-projects
--
-- 012-project-events: the append-only project timeline.
--
-- An event row is the durable record that "this happened in this project". It is
-- written in the same transaction as the state change it describes, so a
-- rolled-back command leaves no trace on the timeline and a committed one always
-- has one.
--
-- `seq` is per project, not global: a consumer follows one project, and a global
-- sequence would make every project's cursor sensitive to unrelated traffic.
-- It is allocated while holding the project row lock (see project-log.ts), which
-- makes sequence order equal to commit order. That is what lets a reader treat
-- "I have seen up to seq N" as "everything up to N is complete" — with a gap the
-- cursor would sail past an event that committed late and lose it forever.
--
-- The summary is deliberately a flat jsonb object of scalars: a short digest for
-- humans and tests, not a payload. Bodies, prompts, credentials and harness wire
-- data belong to their own tables with their own retention.

CREATE TABLE project_events (
    project_id  uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    seq         bigint      NOT NULL,
    type        text        NOT NULL,
    -- The aggregate the event is about. Empty for project-level events.
    resource_id text        NOT NULL DEFAULT '',
    -- The resource version after the change, so a replay can detect "this event
    -- describes a state I have already moved past".
    version     integer     NOT NULL,
    summary     jsonb       NOT NULL DEFAULT '{}'::jsonb,
    recorded_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, seq),
    CONSTRAINT project_events_seq_positive CHECK (seq > 0),
    CONSTRAINT project_events_version_positive CHECK (version >= 1),
    CONSTRAINT project_events_type_not_blank CHECK (btrim(type) <> ''),
    -- A digest is a flat object. An array or a scalar here means someone is
    -- using the timeline as a payload channel.
    CONSTRAINT project_events_summary_is_object CHECK (jsonb_typeof(summary) = 'object')
);

COMMENT ON TABLE project_events IS
    'Append-only project timeline. seq is dense per project and follows commit order.';

COMMENT ON COLUMN project_events.seq IS
    'Per-project sequence. Allocated under the projects row lock, so no committed gaps.';

COMMENT ON COLUMN project_events.summary IS
    'Flat digest of scalars. Never the payload itself.';
