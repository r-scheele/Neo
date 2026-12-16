CREATE TABLE neo_records (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  instance_id TEXT NOT NULL,
  record_type TEXT NOT NULL CHECK (record_type ~ '^[a-z][a-z0-9_-]{0,63}$'),
  data_json TEXT NOT NULL CHECK (octet_length(data_json) <= 131072),
  duplicate_fields_json TEXT,
  duplicate_key TEXT CHECK (duplicate_key IS NULL OR length(duplicate_key) = 64),
  archived_at TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  updated_by_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, instance_id, id),
  FOREIGN KEY (workspace_id, instance_id)
    REFERENCES neo_programme_instances(workspace_id, id) ON DELETE CASCADE,
  CHECK ((archived_at IS NULL) OR (length(archived_at) >= 20)),
  CHECK ((duplicate_fields_json IS NULL) = (duplicate_key IS NULL))
);

CREATE TABLE neo_record_relationships (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  from_record_id TEXT NOT NULL,
  field_key TEXT NOT NULL CHECK (field_key ~ '^[a-z][a-z0-9_-]{0,63}$'),
  to_record_id TEXT NOT NULL,
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, instance_id, id),
  UNIQUE (workspace_id, instance_id, from_record_id, field_key, to_record_id),
  FOREIGN KEY (workspace_id, instance_id)
    REFERENCES neo_programme_instances(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, instance_id, from_record_id)
    REFERENCES neo_records(workspace_id, instance_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, instance_id, to_record_id)
    REFERENCES neo_records(workspace_id, instance_id, id) ON DELETE CASCADE,
  CHECK (from_record_id <> to_record_id)
);

CREATE TABLE neo_record_history (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  action TEXT NOT NULL CHECK (action IN (
    'created', 'updated', 'archived', 'restored', 'relationship_added', 'relationship_removed', 'imported'
  )),
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  before_json TEXT,
  after_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, record_id, revision),
  FOREIGN KEY (workspace_id, instance_id, record_id)
    REFERENCES neo_records(workspace_id, instance_id, id) ON DELETE RESTRICT
);

CREATE TABLE neo_record_imports (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  instance_id TEXT NOT NULL,
  record_type TEXT NOT NULL CHECK (record_type ~ '^[a-z][a-z0-9_-]{0,63}$'),
  idempotency_key TEXT NOT NULL CHECK (length(btrim(idempotency_key)) BETWEEN 1 AND 200),
  source_digest_sha256 TEXT NOT NULL CHECK (length(source_digest_sha256) = 64),
  status TEXT NOT NULL CHECK (status IN ('preview', 'committed', 'failed')),
  preview_json TEXT NOT NULL,
  result_json TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, idempotency_key),
  FOREIGN KEY (workspace_id, instance_id)
    REFERENCES neo_programme_instances(workspace_id, id) ON DELETE CASCADE
);

-- Default (non-archived) record queries/exports filter `archived_at IS NULL`, so `archived_at`
-- participates in the ordered index before `created_at, id`.
CREATE INDEX idx_neo_records_instance_type
  ON neo_records (workspace_id, instance_id, record_type, archived_at, created_at, id);
-- includeArchived queries/exports omit the archived_at filter, so a separate index without
-- archived_at keeps the ORDER BY created_at ASC, id ASC sort index-backed.
CREATE INDEX idx_neo_records_instance_type_created
  ON neo_records (workspace_id, instance_id, record_type, created_at, id);
-- Duplicate detection is complete and index-backed: findDuplicate filters by the normalized rule
-- and its SHA-256 key. The partial unique index enforces non-archived uniqueness per rule at the DB level.
CREATE UNIQUE INDEX idx_neo_records_duplicate_key
  ON neo_records (workspace_id, instance_id, record_type, duplicate_fields_json, duplicate_key)
  WHERE archived_at IS NULL AND duplicate_key IS NOT NULL;
CREATE INDEX idx_neo_record_relationships_from
  ON neo_record_relationships (workspace_id, instance_id, from_record_id, field_key, created_at, id);
CREATE INDEX idx_neo_record_relationships_to
  ON neo_record_relationships (workspace_id, instance_id, to_record_id, field_key, created_at, id);
CREATE INDEX idx_neo_record_history_record
  ON neo_record_history (workspace_id, record_id, revision);
CREATE INDEX idx_neo_record_imports_instance
  ON neo_record_imports (workspace_id, instance_id, record_type, updated_at);

CREATE FUNCTION reject_neo_record_history_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Record history is append-only and immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER neo_record_history_immutable
BEFORE UPDATE OR DELETE ON neo_record_history
FOR EACH ROW EXECUTE FUNCTION reject_neo_record_history_mutation();

CREATE TRIGGER neo_record_history_no_truncate
BEFORE TRUNCATE ON neo_record_history
FOR EACH STATEMENT EXECUTE FUNCTION reject_neo_record_history_mutation();
