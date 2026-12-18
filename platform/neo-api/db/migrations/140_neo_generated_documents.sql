CREATE TABLE neo_generated_documents (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('receipt', 'invoice', 'statement', 'confirmation', 'letter', 'certificate', 'student_id', 'checklist')),
  source_id TEXT NOT NULL,
  instance_id TEXT,
  submission_id TEXT,
  allocated_event_id TEXT,
  invoice_id TEXT,
  serial TEXT NOT NULL UNIQUE,
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, kind, source_id),
  FOREIGN KEY (workspace_id, instance_id, submission_id)
    REFERENCES neo_programme_submissions(workspace_id, instance_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, instance_id, submission_id, allocated_event_id)
    REFERENCES neo_programme_payment_events(workspace_id, instance_id, submission_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, invoice_id)
    REFERENCES neo_billing_invoices(workspace_id, id) ON DELETE RESTRICT,
  CHECK (
    (kind = 'invoice' AND invoice_id IS NOT NULL AND source_id = invoice_id
     AND instance_id IS NULL AND submission_id IS NULL AND allocated_event_id IS NULL)
    OR
    (kind <> 'invoice' AND invoice_id IS NULL AND instance_id IS NOT NULL AND submission_id IS NOT NULL
     AND ((kind = 'receipt' AND allocated_event_id IS NOT NULL AND source_id = allocated_event_id)
       OR (kind <> 'receipt' AND allocated_event_id IS NULL AND source_id = submission_id)))
  )
);

CREATE SEQUENCE neo_generated_document_serial;

CREATE TABLE neo_generated_document_versions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  UNIQUE (workspace_id, id),
  document_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  template_version INTEGER NOT NULL CHECK (template_version > 0),
  operation_key TEXT NOT NULL CHECK (length(operation_key) BETWEEN 1 AND 128),
  html TEXT NOT NULL CHECK (octet_length(html) BETWEEN 1 AND 65536),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  generated_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  generated_at TIMESTAMPTZ NOT NULL,
  UNIQUE (workspace_id, document_id, revision),
  UNIQUE (workspace_id, document_id, operation_key),
  FOREIGN KEY (workspace_id, document_id)
    REFERENCES neo_generated_documents(workspace_id, id) ON DELETE RESTRICT
);

ALTER TABLE neo_public_access_tokens
  DROP CONSTRAINT neo_public_access_tokens_scope_type_check,
  ADD CONSTRAINT neo_public_access_tokens_scope_type_check
    CHECK (scope_type IN ('programme', 'submission', 'document_request', 'status_page', 'generated_document_version'));

CREATE TABLE neo_generated_document_grants (
  workspace_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  grant_id TEXT NOT NULL PRIMARY KEY,
  FOREIGN KEY (workspace_id, version_id)
    REFERENCES neo_generated_document_versions(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, grant_id)
    REFERENCES neo_public_access_tokens(workspace_id, id) ON DELETE CASCADE
);

CREATE FUNCTION reject_neo_generated_document_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Generated document history is immutable' USING ERRCODE = '23514';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER neo_generated_documents_immutable
  BEFORE UPDATE OR DELETE ON neo_generated_documents
  FOR EACH ROW EXECUTE FUNCTION reject_neo_generated_document_mutation();

CREATE TRIGGER neo_generated_document_versions_immutable
  BEFORE UPDATE OR DELETE ON neo_generated_document_versions
  FOR EACH ROW EXECUTE FUNCTION reject_neo_generated_document_mutation();

CREATE TRIGGER neo_generated_documents_no_truncate
  BEFORE TRUNCATE ON neo_generated_documents
  FOR EACH STATEMENT EXECUTE FUNCTION reject_neo_generated_document_mutation();

CREATE TRIGGER neo_generated_document_versions_no_truncate
  BEFORE TRUNCATE ON neo_generated_document_versions
  FOR EACH STATEMENT EXECUTE FUNCTION reject_neo_generated_document_mutation();
