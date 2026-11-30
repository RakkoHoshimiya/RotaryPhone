-- depends-on: 011-command-receipts, 012-project-events, 021-features
--
-- Work orders are the unit a runner executes, and every one of them has to
-- answer four questions before it may be dispatched: what result is wanted
-- (goal), what has to be produced (deliverables), where the work may happen
-- (scope), and how a reviewer will know it worked (criteria).
--
-- The four *types* differ in which of those are mandatory, never in which
-- columns exist: a design order that cannot say what it will produce is as
-- broken as a development order that cannot, and collapsing them into one
-- nullable soup would push the distinction into whatever code happens to read
-- the row. Keeping one table plus a type column means a query can list "all
-- work orders of this feature" without a union, and the type only ever narrows
-- what the API accepts.

CREATE TABLE work_orders (
    id                 uuid        PRIMARY KEY,
    project_id         uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    -- Human-quotable, allocated under the project row lock in commit order.
    number             integer     NOT NULL,
    work_order_key     text        NOT NULL,
    type               text        NOT NULL,
    title              text        NOT NULL,
    goal               text        NOT NULL,
    scope              text        NOT NULL,
    -- Ordered lists of strings; order is the author's, so it is preserved.
    deliverables       jsonb       NOT NULL DEFAULT '[]'::jsonb,
    criteria           jsonb       NOT NULL DEFAULT '[]'::jsonb,
    -- Frozen inputs (feature key, document revisions) captured at publish time.
    inputs             jsonb       NOT NULL DEFAULT '{}'::jsonb,
    feature_id         uuid,
    -- Business state machine lives in packages/domain (RP-W01); this is the
    -- current node. Dispatch-time narrowing happens in RP-W11.
    state              text        NOT NULL DEFAULT 'draft',
    -- agent => a runner executes it; manual => a human does, with their own
    -- progress reports. Fixed at creation: switching later would silently
    -- change who is accountable for the same ticket.
    mode               text        NOT NULL DEFAULT 'agent',
    -- Bumped when a published order is re-published; independent of version.
    generation         integer     NOT NULL DEFAULT 1,
    version            integer     NOT NULL DEFAULT 1,
    -- Set on first publish. Non-null means the draft is frozen: the inputs a
    -- published order names must keep meaning what they meant when it shipped.
    published_revision integer,
    created_by         text        NOT NULL,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT work_orders_project_number_key UNIQUE (project_id, number),
    CONSTRAINT work_orders_project_id_key UNIQUE (project_id, id),
    CONSTRAINT work_orders_key_unique UNIQUE (project_id, work_order_key),
    CONSTRAINT work_orders_number_positive CHECK (number >= 1),
    CONSTRAINT work_orders_version_positive CHECK (version >= 1),
    CONSTRAINT work_orders_generation_positive CHECK (generation >= 1),
    CONSTRAINT work_orders_published_positive CHECK (published_revision IS NULL OR published_revision >= 1),
    CONSTRAINT work_orders_key_shape CHECK (work_order_key ~ '^WO-[0-9]{3,}$'),
    CONSTRAINT work_orders_type_known CHECK (type IN ('design', 'development', 'test', 'acceptance')),
    CONSTRAINT work_orders_mode_known CHECK (mode IN ('agent', 'manual')),
    CONSTRAINT work_orders_state_known CHECK (
        state IN (
            'draft', 'ready', 'queued', 'running', 'waiting_input',
            'canceling', 'review', 'blocked', 'failed', 'done', 'canceled'
        )
    ),
    CONSTRAINT work_orders_title_not_blank CHECK (btrim(title) <> ''),
    CONSTRAINT work_orders_title_length CHECK (char_length(title) <= 200),
    CONSTRAINT work_orders_goal_not_blank CHECK (btrim(goal) <> ''),
    CONSTRAINT work_orders_goal_length CHECK (char_length(goal) <= 4000),
    CONSTRAINT work_orders_scope_not_blank CHECK (btrim(scope) <> ''),
    CONSTRAINT work_orders_scope_length CHECK (char_length(scope) <= 4000),
    CONSTRAINT work_orders_deliverables_is_array CHECK (jsonb_typeof(deliverables) = 'array'),
    CONSTRAINT work_orders_criteria_is_array CHECK (jsonb_typeof(criteria) = 'array'),
    CONSTRAINT work_orders_inputs_is_object CHECK (jsonb_typeof(inputs) = 'object'),
    CONSTRAINT work_orders_feature_same_project
        FOREIGN KEY (project_id, feature_id) REFERENCES features (project_id, id)
);

-- Listing a feature's orders is the most common read; the project-wide list
-- walks by creation order, which the second index serves.
CREATE INDEX work_orders_by_feature ON work_orders (project_id, feature_id, number);
CREATE INDEX work_orders_by_state ON work_orders (project_id, state, number);

-- Dependencies arrive in RP-W03; the table is declared there so this migration
-- stays within its own write scope.
