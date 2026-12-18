CREATE TABLE neo_context_compactions (
  tenant_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  chat_session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  through_message_id TEXT NOT NULL REFERENCES message_events(id) ON DELETE CASCADE,
  schema_version TEXT NOT NULL,
  snapshot_json TEXT NOT NULL CHECK (octet_length(snapshot_json) <= 262144),
  snapshot_sha256 TEXT NOT NULL CHECK (snapshot_sha256 ~ '^[0-9a-f]{64}$'),
  result_json TEXT NOT NULL CHECK (octet_length(result_json) <= 262144),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (tenant_id, chat_session_id, through_message_id)
);

CREATE INDEX neo_context_compactions_session ON neo_context_compactions(chat_session_id);
CREATE INDEX neo_context_compactions_owner ON neo_context_compactions(owner_user_id);
CREATE INDEX neo_context_compactions_message ON neo_context_compactions(through_message_id);
CREATE INDEX idx_message_events_session_history ON message_events(chat_session_id, created_at DESC, id DESC);

-- Reuse the append-only execution rule. Privacy deletion is still permitted.
CREATE TRIGGER neo_context_compactions_immutable
BEFORE UPDATE ON neo_context_compactions
FOR EACH ROW EXECUTE FUNCTION reject_platform_execution_record_update();
