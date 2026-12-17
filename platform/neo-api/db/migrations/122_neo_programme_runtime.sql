CREATE UNIQUE INDEX uq_neo_application_definition_versions_identity
  ON neo_application_definition_versions (workspace_id, definition_id, id);

CREATE TABLE neo_programme_instances (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  definition_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  key TEXT NOT NULL CHECK (key ~ '^[a-z][a-z0-9_-]{0,63}$'),
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 160),
  status TEXT NOT NULL CHECK (status IN ('draft', 'open', 'paused', 'closed', 'archived')),
  effective_max_applications INTEGER NOT NULL CHECK (effective_max_applications >= 1),
  opened_at TEXT,
  closes_at TEXT,
  closed_at TEXT,
  archived_at TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, key),
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, definition_id)
    REFERENCES neo_application_definitions(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, definition_id, version_id)
    REFERENCES neo_application_definition_versions(workspace_id, definition_id, id) ON DELETE RESTRICT,
  CHECK ((status = 'archived') = (archived_at IS NOT NULL)),
  CHECK (status <> 'draft' OR opened_at IS NULL)
);

CREATE TABLE neo_programme_submissions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('application', 'participant')),
  parent_submission_id TEXT,
  record_key TEXT NOT NULL CHECK (record_key ~ '^[a-z][a-z0-9_-]{0,63}$'),
  participant_index INTEGER CHECK (participant_index IS NULL OR participant_index >= 0),
  answers_json TEXT NOT NULL CHECK (length(answers_json) <= 263000),
  status TEXT NOT NULL CHECK (status IN ('draft', 'submitted', 'under_review', 'changes_requested', 'approved', 'rejected', 'withdrawn')),
  payment_status TEXT NOT NULL DEFAULT 'not_recorded' CHECK (payment_status IN ('not_recorded', 'pending', 'partially_paid', 'verified', 'failed', 'refund_required')),
  submitted_at TEXT,
  decided_at TEXT,
  withdrawn_at TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, instance_id, id),
  FOREIGN KEY (workspace_id, instance_id)
    REFERENCES neo_programme_instances(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, instance_id, parent_submission_id)
    REFERENCES neo_programme_submissions(workspace_id, instance_id, id) ON DELETE CASCADE,
  CHECK ((kind = 'application' AND parent_submission_id IS NULL) OR (kind = 'participant' AND parent_submission_id IS NOT NULL)),
  CHECK ((kind = 'participant') = (participant_index IS NOT NULL)),
  CHECK (status = 'withdrawn' OR ((status <> 'draft') = (submitted_at IS NOT NULL)))
);

CREATE TABLE neo_programme_capacity_changes (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  proposed_max_applications INTEGER NOT NULL CHECK (proposed_max_applications >= 1),
  status TEXT NOT NULL CHECK (status IN ('proposed', 'approved', 'rejected')),
  proposed_by_user_id TEXT NOT NULL REFERENCES users(id),
  decided_by_user_id TEXT REFERENCES users(id),
  decided_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, instance_id, id),
  FOREIGN KEY (workspace_id, instance_id)
    REFERENCES neo_programme_instances(workspace_id, id) ON DELETE CASCADE,
  CHECK ((status = 'proposed') = (decided_by_user_id IS NULL AND decided_at IS NULL))
);

CREATE UNIQUE INDEX uq_neo_programme_capacity_changes_pending
  ON neo_programme_capacity_changes (workspace_id, instance_id)
  WHERE status = 'proposed';

CREATE TABLE neo_programme_payment_events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  provider_event_key TEXT NOT NULL CHECK (length(btrim(provider_event_key)) BETWEEN 1 AND 200),
  status TEXT NOT NULL CHECK (status IN ('verified', 'failed')),
  amount_minor_units INTEGER NOT NULL CHECK (amount_minor_units >= 1),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  occurred_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  UNIQUE (workspace_id, provider_event_key),
  FOREIGN KEY (workspace_id, instance_id, submission_id)
    REFERENCES neo_programme_submissions(workspace_id, instance_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_neo_programme_instances_workspace
  ON neo_programme_instances (workspace_id, status, updated_at DESC);
CREATE INDEX idx_neo_programme_submissions_instance
  ON neo_programme_submissions (workspace_id, instance_id, kind, status);
CREATE INDEX idx_neo_programme_submissions_parent
  ON neo_programme_submissions (workspace_id, instance_id, parent_submission_id, participant_index)
  WHERE parent_submission_id IS NOT NULL;
CREATE UNIQUE INDEX uq_neo_programme_submissions_participant_index
  ON neo_programme_submissions (workspace_id, instance_id, parent_submission_id, participant_index)
  WHERE kind = 'participant' AND status NOT IN ('withdrawn', 'rejected');
CREATE INDEX idx_neo_programme_payment_events_submission
  ON neo_programme_payment_events (workspace_id, instance_id, submission_id, recorded_at);
