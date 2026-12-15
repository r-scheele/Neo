CREATE TABLE neo_workspace_audit_events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE RESTRICT,
  sequence_number INTEGER NOT NULL CHECK (sequence_number >= 1),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'system', 'public_token')),
  actor_user_id TEXT,
  action TEXT NOT NULL CHECK (length(btrim(action)) BETWEEN 1 AND 120),
  subject_type TEXT NOT NULL CHECK (length(btrim(subject_type)) BETWEEN 1 AND 80),
  subject_id TEXT NOT NULL CHECK (length(btrim(subject_id)) BETWEEN 1 AND 200),
  correlation_id TEXT NOT NULL CHECK (length(btrim(correlation_id)) BETWEEN 1 AND 120),
  metadata_json TEXT NOT NULL,
  previous_digest TEXT CHECK (previous_digest IS NULL OR length(previous_digest) = 64),
  digest_sha256 TEXT NOT NULL UNIQUE CHECK (length(digest_sha256) = 64),
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, sequence_number),
  CHECK ((actor_type = 'user') = (actor_user_id IS NOT NULL))
);

CREATE INDEX idx_neo_workspace_audit_events_workspace
  ON neo_workspace_audit_events (workspace_id, sequence_number);
CREATE INDEX idx_neo_workspace_audit_events_subject
  ON neo_workspace_audit_events (workspace_id, subject_type, subject_id, sequence_number);

CREATE FUNCTION reject_neo_workspace_audit_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Workspace audit events are immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER neo_workspace_audit_events_immutable
BEFORE UPDATE OR DELETE ON neo_workspace_audit_events
FOR EACH ROW EXECUTE FUNCTION reject_neo_workspace_audit_mutation();

CREATE TRIGGER neo_workspace_audit_events_no_truncate
BEFORE TRUNCATE ON neo_workspace_audit_events
FOR EACH STATEMENT EXECUTE FUNCTION reject_neo_workspace_audit_mutation();
