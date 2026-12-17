CREATE TABLE neo_external_connections (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  target_ref TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  status TEXT NOT NULL CHECK (status IN ('active', 'reauth_required', 'revoked')),
  credential_ciphertext TEXT,
  consented_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((status = 'active') = (credential_ciphertext IS NOT NULL)),
  UNIQUE (provider, target_ref),
  UNIQUE (workspace_id, id)
);

CREATE TABLE neo_external_webhook_keys (
  workspace_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  webhook_key_digest TEXT NOT NULL,
  PRIMARY KEY (workspace_id, connection_id, webhook_key_digest),
  FOREIGN KEY (workspace_id, connection_id) REFERENCES neo_external_connections(workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE neo_external_commands (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  idempotency_digest TEXT NOT NULL,
  scope TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'awaiting_receipt', 'succeeded', 'failed', 'cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (workspace_id, connection_id) REFERENCES neo_external_connections(workspace_id, id) ON DELETE CASCADE,
  UNIQUE (workspace_id, connection_id, generation, idempotency_digest),
  UNIQUE (workspace_id, connection_id, generation, id)
);

CREATE INDEX neo_external_commands_unsettled
  ON neo_external_commands (workspace_id, connection_id, created_at, id)
  WHERE status IN ('queued', 'awaiting_receipt');

CREATE TABLE neo_external_receipts (
  workspace_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  command_id TEXT NOT NULL,
  event_digest TEXT NOT NULL,
  body_digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed')),
  received_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, connection_id, generation, event_digest),
  FOREIGN KEY (workspace_id, connection_id, generation, command_id)
    REFERENCES neo_external_commands(workspace_id, connection_id, generation, id) ON DELETE CASCADE
);
