CREATE TABLE neo_application_definitions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  key TEXT NOT NULL CHECK (key ~ '^[a-z][a-z0-9_-]{0,63}$'),
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 160),
  status TEXT NOT NULL CHECK (status IN ('active', 'retired')),
  draft_definition_json TEXT NOT NULL CHECK (length(draft_definition_json) <= 263000),
  draft_digest_sha256 TEXT NOT NULL CHECK (length(draft_digest_sha256) = 64),
  latest_version_id TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  updated_by_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  retired_at TEXT,
  UNIQUE (workspace_id, key),
  UNIQUE (workspace_id, id),
  CHECK ((status = 'retired') = (retired_at IS NOT NULL))
);

CREATE TABLE neo_application_definition_versions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  definition_id TEXT NOT NULL,
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  contract_version INTEGER NOT NULL CHECK (contract_version >= 1),
  digest_sha256 TEXT NOT NULL CHECK (length(digest_sha256) = 64),
  definition_json TEXT NOT NULL CHECK (length(definition_json) <= 263000),
  published_by_user_id TEXT NOT NULL REFERENCES users(id),
  published_at TEXT NOT NULL,
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, definition_id, version_number),
  UNIQUE (workspace_id, definition_id, digest_sha256),
  FOREIGN KEY (workspace_id, definition_id) REFERENCES neo_application_definitions(workspace_id, id) ON DELETE CASCADE
);

ALTER TABLE neo_application_definitions
  ADD CONSTRAINT fk_neo_application_definitions_latest_version
  FOREIGN KEY (workspace_id, latest_version_id)
  REFERENCES neo_application_definition_versions(workspace_id, id)
  ON DELETE SET NULL (latest_version_id);

CREATE INDEX idx_neo_application_definitions_workspace
  ON neo_application_definitions (workspace_id, status, updated_at DESC);
CREATE INDEX idx_neo_application_definition_versions_definition
  ON neo_application_definition_versions (workspace_id, definition_id, version_number DESC);

CREATE FUNCTION reject_neo_application_version_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Published application definition versions are immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER neo_application_definition_versions_immutable
BEFORE UPDATE OR DELETE ON neo_application_definition_versions
FOR EACH ROW EXECUTE FUNCTION reject_neo_application_version_mutation();
