-- 032-task-package-drafts
--
-- A task package is a *selection* of work orders, not a copy of them.
--
-- The tempting shape is to snapshot each work order's fields into the package
-- row and publish that. It reads fine until an editor fixes a typo in the
-- original: the package then describes a work order that no longer exists while
-- claiming to be the frozen record of it. So the package holds ids and an
-- ordinal only, and freezing happens at publication (RP-W05), which is the
-- first moment a snapshot has a reason to exist.
--
-- depends-on: 011-command-receipts, 012-project-events, 030-work-orders

CREATE TABLE task_packages (
    id           uuid   PRIMARY KEY,
    project_id   uuid   NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    feature_id   uuid   NOT NULL,
    -- planning assembles design orders; delivery and change assemble work that
    -- produces something. The distinction is enforced on the items, because a
    -- package's kind is only as honest as the orders it points at.
    kind         text   NOT NULL,
    state        text   NOT NULL DEFAULT 'draft',
    revision     integer NOT NULL DEFAULT 0,
    version      integer NOT NULL DEFAULT 1,
    created_by   text   NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT task_packages_project_id_key UNIQUE (project_id, id),
    CONSTRAINT task_packages_kind_known CHECK (kind IN ('planning', 'delivery', 'change')),
    CONSTRAINT task_packages_state_known CHECK (state IN ('draft', 'published', 'superseded')),
    CONSTRAINT task_packages_revision_not_negative CHECK (revision >= 0),
    CONSTRAINT task_packages_version_positive CHECK (version >= 1),
    CONSTRAINT task_packages_feature_same_project
      FOREIGN KEY (project_id, feature_id) REFERENCES features (project_id, id) ON DELETE CASCADE
);

-- One live draft per feature and kind. Two drafts for the same slot would let
-- two editors each believe they hold "the" package, and publication (W05) would
-- have to pick one arbitrarily.
CREATE UNIQUE INDEX task_packages_single_draft
    ON task_packages (project_id, feature_id, kind)
 WHERE state = 'draft';

CREATE INDEX task_packages_by_feature ON task_packages (project_id, feature_id, kind);

CREATE TABLE task_package_items (
    project_id    uuid    NOT NULL,
    package_id    uuid    NOT NULL,
    work_order_id uuid    NOT NULL,
    ordinal       integer NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (package_id, work_order_id),
    CONSTRAINT task_package_items_package
      FOREIGN KEY (project_id, package_id) REFERENCES task_packages (project_id, id) ON DELETE CASCADE,
    CONSTRAINT task_package_items_order
      FOREIGN KEY (project_id, work_order_id) REFERENCES work_orders (project_id, id) ON DELETE CASCADE,
    CONSTRAINT task_package_items_ordinal_not_negative CHECK (ordinal >= 0),
    CONSTRAINT task_package_items_ordinal_unique UNIQUE (package_id, ordinal)
);
