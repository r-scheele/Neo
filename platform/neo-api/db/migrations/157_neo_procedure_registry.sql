CREATE TABLE neo_procedure_versions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  domain TEXT NOT NULL,
  procedure_key TEXT NOT NULL,
  version_number INTEGER NOT NULL CHECK (version_number > 0),
  compiled_json TEXT NOT NULL CHECK (octet_length(compiled_json) <= 65536),
  digest_sha256 TEXT NOT NULL CHECK (length(digest_sha256) = 64),
  published_at TEXT NOT NULL,
  deprecated_at TEXT,
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, domain, procedure_key, version_number)
);

CREATE FUNCTION protect_neo_procedure_version() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF NOT EXISTS (SELECT 1 FROM neo_workspaces WHERE id = OLD.workspace_id) THEN
      RETURN OLD;
    END IF;
  ELSIF OLD.deprecated_at IS NULL AND NEW.deprecated_at IS NOT NULL
    AND (to_jsonb(NEW) - 'deprecated_at') = (to_jsonb(OLD) - 'deprecated_at') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Published procedure versions are immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER neo_procedure_versions_immutable
BEFORE UPDATE OR DELETE ON neo_procedure_versions
FOR EACH ROW EXECUTE FUNCTION protect_neo_procedure_version();

CREATE TABLE neo_procedure_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  request_key TEXT NOT NULL,
  inputs_json TEXT NOT NULL CHECK (octet_length(inputs_json) <= 65536),
  evidence_json TEXT NOT NULL DEFAULT '[]' CHECK (octet_length(evidence_json) <= 270336),
  next_step INTEGER NOT NULL DEFAULT 0 CHECK (next_step BETWEEN 0 AND 32),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'paused', 'review', 'completed', 'blocked', 'failed')),
  confirmation_id TEXT REFERENCES platform_pending_confirmations(id) ON DELETE SET NULL,
  UNIQUE (workspace_id, actor_user_id, request_key),
  FOREIGN KEY (workspace_id, version_id) REFERENCES neo_procedure_versions(workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX neo_procedure_runs_version ON neo_procedure_runs(workspace_id, version_id);

-- Procedure runs share their authenticated session but have independent reviews.
-- Homes already indexes open confirmations by subject.
DROP INDEX idx_platform_confirmation_one_open_action;
CREATE UNIQUE INDEX idx_platform_confirmation_one_open_action
  ON platform_pending_confirmations(tenant_id, domain, session_id, action_type)
  WHERE status IN ('awaiting_confirmation', 'executing')
    AND domain <> 'homes' AND subject_type <> 'neo_procedure_run';

CREATE UNIQUE INDEX idx_platform_confirmation_one_open_procedure
  ON platform_pending_confirmations(tenant_id, domain, session_id, action_type, subject_id)
  WHERE status IN ('awaiting_confirmation', 'executing')
    AND domain <> 'homes' AND subject_type = 'neo_procedure_run';
