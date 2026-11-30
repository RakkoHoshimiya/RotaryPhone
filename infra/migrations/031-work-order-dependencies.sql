-- 031-work-order-dependencies
--
-- One table, one direction.
--
-- The reference implementation keeps both `blocks` and `blocked_by` and derives
-- one from the other on read; two rows then describe one fact, and nothing stops
-- them from disagreeing. Here an edge always reads "this order waits for that
-- one", and the reverse relation is an index lookup rather than a second row.
--
-- The edge is declared at the *dependent* side because that is who the fact
-- belongs to: rewiring "A waits for B" is an edit to A's prerequisites, and
-- replacing them wholesale (`replaceDependencies`) is a single delete plus a
-- single insert set — one statement each, so two concurrent rewrites cannot
-- interleave into a graph neither author asked for.
--
-- depends-on: 030-work-orders

CREATE TABLE work_order_dependencies (
    project_id            uuid    NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    work_order_id         uuid    NOT NULL,
    depends_on_id         uuid    NOT NULL,
    -- Artefacts the predecessor must have produced *and* had verified. Empty
    -- means "finished is enough"; naming one moves the bar to its output.
    required_artifacts    jsonb   NOT NULL DEFAULT '[]'::jsonb,
    created_by            text    NOT NULL,
    created_at            timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, work_order_id, depends_on_id),
    -- Both ends must live in this project. The composite keys make a cross-
    -- project edge unrepresentable rather than merely rejected by a validator.
    CONSTRAINT work_order_dependencies_dependent
      FOREIGN KEY (project_id, work_order_id) REFERENCES work_orders (project_id, id) ON DELETE CASCADE,
    CONSTRAINT work_order_dependencies_dependency
      FOREIGN KEY (project_id, depends_on_id) REFERENCES work_orders (project_id, id) ON DELETE CASCADE,
    CONSTRAINT work_order_dependencies_no_self
      CHECK (work_order_id <> depends_on_id),
    CONSTRAINT work_order_dependencies_artifacts_is_array
      CHECK (jsonb_typeof(required_artifacts) = 'array'),
    -- The array carries artefact names; a name is a path fragment, so it must
    -- not be able to smuggle another relation or a wildcard.
    CONSTRAINT work_order_dependencies_artifact_shape
      CHECK (translate(required_artifacts::text, '[]', '') !~ '[*?{}]')
);

-- The reverse direction is read constantly ("what is waiting on this order?"),
-- so it gets its own index rather than a sequential scan of the forward key.
CREATE INDEX work_order_dependencies_by_dependency
    ON work_order_dependencies (project_id, depends_on_id);
