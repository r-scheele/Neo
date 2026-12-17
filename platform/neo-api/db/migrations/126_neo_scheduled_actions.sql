ALTER TABLE neo_programme_instances
  ADD COLUMN time_zone TEXT NOT NULL DEFAULT 'UTC',
  ADD COLUMN schedule_deadline_revision INTEGER NOT NULL DEFAULT 0 CHECK (schedule_deadline_revision >= 0),
  ADD CONSTRAINT neo_programme_instances_version_scope UNIQUE (workspace_id, id, version_id);

ALTER TABLE outbox_commands
  ADD CONSTRAINT outbox_commands_tenant_command_id UNIQUE (tenant_id, id);

CREATE TABLE neo_scheduled_actions (
  id TEXT PRIMARY KEY CHECK (id ~ '^[0-9a-f]{64}$'),
  workspace_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  submission_id TEXT,
  rule_key TEXT NOT NULL CHECK (rule_key ~ '^[a-z][a-z0-9_-]{0,63}$'),
  anchor_at TEXT NOT NULL,
  due_at TEXT NOT NULL,
  time_zone TEXT NOT NULL,
  handed_off_at TEXT,
  instalment_key TEXT CHECK (instalment_key ~ '^[a-z][a-z0-9_-]{0,63}$'),
  outbox_id TEXT NOT NULL UNIQUE,
  FOREIGN KEY (workspace_id, instance_id, version_id)
    REFERENCES neo_programme_instances (workspace_id, id, version_id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, instance_id, submission_id)
    REFERENCES neo_programme_submissions (workspace_id, instance_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, outbox_id)
    REFERENCES outbox_commands (tenant_id, id) ON DELETE CASCADE,
  CHECK (instalment_key IS NULL OR submission_id IS NOT NULL)
);

CREATE INDEX idx_neo_scheduled_actions_programme ON neo_scheduled_actions (workspace_id, instance_id, submission_id);

CREATE INDEX idx_neo_scheduled_actions_handoffs ON neo_scheduled_actions (workspace_id, handed_off_at)
  WHERE handed_off_at IS NOT NULL;
