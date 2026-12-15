CREATE TABLE neo_public_access_tokens (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  scope_type TEXT NOT NULL CHECK (scope_type IN ('programme', 'submission', 'document_request', 'status_page')),
  scope_ref TEXT NOT NULL CHECK (length(btrim(scope_ref)) BETWEEN 1 AND 200),
  capabilities_json TEXT NOT NULL,
  label TEXT,
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked', 'expired')),
  expires_at TEXT NOT NULL,
  max_uses INTEGER CHECK (max_uses IS NULL OR (max_uses > 0 AND max_uses <= 1000000)),
  used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  revoked_by_user_id TEXT REFERENCES users(id),
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL)),
  CHECK (max_uses IS NULL OR used_count <= max_uses)
);

CREATE INDEX idx_neo_public_access_tokens_workspace
  ON neo_public_access_tokens (workspace_id, status, created_at, id);
CREATE INDEX idx_neo_public_access_tokens_scope
  ON neo_public_access_tokens (workspace_id, scope_type, scope_ref, status);
