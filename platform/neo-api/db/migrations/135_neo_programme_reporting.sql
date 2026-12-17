CREATE TABLE neo_report_schedules (
  id TEXT PRIMARY KEY,
  selection_digest TEXT NOT NULL CHECK (selection_digest ~ '^[0-9a-f]{64}$'),
  workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  recipient_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  selection_json TEXT NOT NULL CHECK (octet_length(selection_json) <= 4096),
  created_at TEXT NOT NULL,
  ended_at TEXT,
  UNIQUE (workspace_id, id)
);

CREATE TABLE neo_report_deliveries (
  workspace_id TEXT NOT NULL,
  schedule_id TEXT NOT NULL,
  month TEXT NOT NULL CHECK (month ~ '^20[0-9]{2}-(0[1-9]|1[0-2])$'),
  outbox_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'access_revoked', 'failed', 'cancelled')),
  processed_at TEXT,
  report_json TEXT,
  PRIMARY KEY (workspace_id, schedule_id, month),
  FOREIGN KEY (workspace_id, schedule_id) REFERENCES neo_report_schedules(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, outbox_id) REFERENCES outbox_commands(tenant_id, id) ON DELETE CASCADE,
  CHECK ((status = 'pending') = (processed_at IS NULL)),
  CHECK ((status = 'delivered') = (report_json IS NOT NULL))
);

CREATE INDEX idx_neo_report_schedules_recipient
  ON neo_report_schedules (workspace_id, recipient_user_id, id);

CREATE UNIQUE INDEX uq_neo_report_active_selection
  ON neo_report_schedules (selection_digest) WHERE ended_at IS NULL;
