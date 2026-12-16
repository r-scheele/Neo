CREATE TABLE neo_document_policies (
  workspace_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  rules_json TEXT NOT NULL CHECK (length(rules_json) <= 32000),
  sealed_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, version_id),
  FOREIGN KEY (workspace_id, version_id)
    REFERENCES neo_application_definition_versions (workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE neo_document_requests (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, instance_id, submission_id),
  FOREIGN KEY (workspace_id, instance_id, submission_id)
    REFERENCES neo_programme_submissions (workspace_id, instance_id, id) ON DELETE CASCADE
);

CREATE TABLE neo_document_revisions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  field_key TEXT NOT NULL CHECK (field_key ~ '^[a-z][a-z0-9_-]{0,63}$'),
  operation_key TEXT CHECK (length(operation_key) BETWEEN 1 AND 128),
  replaces_revision_id TEXT,
  uploaded_by_token_id TEXT,
  content_hash TEXT CHECK (length(content_hash) = 64),
  status TEXT NOT NULL CHECK (status IN ('staging', 'awaiting_review', 'accepted', 'rejected', 'replacement_requested', 'purge_pending', 'purged')),
  review_sequence INTEGER NOT NULL DEFAULT 0 CHECK (review_sequence >= 0),
  storage_key TEXT UNIQUE,
  display_name TEXT,
  content_type TEXT,
  size_bytes INTEGER CHECK (size_bytes > 0),
  created_at TEXT NOT NULL,
  finalized_at TEXT,
  valid_until TEXT NOT NULL,
  retain_until TEXT NOT NULL,
  replaced_at TEXT,
  purged_at TEXT,
  cleanup_not_before TEXT,
  UNIQUE (workspace_id, request_id, id),
  UNIQUE (workspace_id, request_id, operation_key),
  FOREIGN KEY (workspace_id, request_id) REFERENCES neo_document_requests (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, request_id, replaces_revision_id)
    REFERENCES neo_document_revisions (workspace_id, request_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, uploaded_by_token_id)
    REFERENCES neo_public_access_tokens (workspace_id, id) ON DELETE SET NULL (uploaded_by_token_id),
  CHECK (retain_until >= valid_until),
  CHECK ((status = 'purged') = (purged_at IS NOT NULL)),
  CHECK ((status = 'purged') = (storage_key IS NULL)),
  CHECK ((status = 'purged') = (operation_key IS NULL)),
  CHECK ((status = 'purged') = (content_hash IS NULL))
);

CREATE UNIQUE INDEX uq_neo_document_revisions_current ON neo_document_revisions (workspace_id, request_id, field_key)
  WHERE replaced_at IS NULL AND status IN ('awaiting_review', 'accepted', 'rejected', 'replacement_requested');
CREATE INDEX idx_neo_document_revisions_retention ON neo_document_revisions (retain_until, id) WHERE status <> 'purged';

CREATE FUNCTION prevent_neo_document_delete_before_cleanup() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.storage_key IS NOT NULL THEN
    RAISE EXCEPTION 'Remove the private file before deleting its document revision' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END;
$$;

CREATE TRIGGER neo_document_delete_after_cleanup
  BEFORE DELETE ON neo_document_revisions
  FOR EACH ROW EXECUTE FUNCTION prevent_neo_document_delete_before_cleanup();

CREATE TABLE neo_document_review_events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  reviewer_user_id TEXT NOT NULL REFERENCES users(id),
  decision TEXT NOT NULL CHECK (decision IN ('accepted', 'rejected', 'replacement_requested')),
  review_sequence INTEGER NOT NULL CHECK (review_sequence > 0),
  recorded_at TEXT NOT NULL,
  UNIQUE (workspace_id, request_id, revision_id, review_sequence),
  FOREIGN KEY (workspace_id, request_id, revision_id)
    REFERENCES neo_document_revisions (workspace_id, request_id, id) ON DELETE CASCADE
);

CREATE TABLE neo_document_reminders (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  field_key TEXT NOT NULL CHECK (field_key ~ '^[a-z][a-z0-9_-]{0,63}$'),
  revision_id TEXT,
  review_sequence INTEGER,
  purpose TEXT NOT NULL CHECK (purpose IN ('missing', 'expires_soon', 'replacement_requested')),
  due_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  handed_off_at TEXT,
  next_check_at TEXT,
  FOREIGN KEY (workspace_id, request_id) REFERENCES neo_document_requests (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, request_id, revision_id)
    REFERENCES neo_document_revisions (workspace_id, request_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, request_id, revision_id, review_sequence)
    REFERENCES neo_document_review_events (workspace_id, request_id, revision_id, review_sequence) ON DELETE CASCADE,
  CHECK (purpose = 'missing' OR revision_id IS NOT NULL),
  CHECK ((purpose = 'replacement_requested') = (review_sequence IS NOT NULL))
);

CREATE INDEX idx_neo_document_reminders_due ON neo_document_reminders (workspace_id, due_at, id)
  WHERE handed_off_at IS NULL;
