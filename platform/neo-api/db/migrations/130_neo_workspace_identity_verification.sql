UPDATE neo_workspace_roles
SET permissions_json = (permissions_json::jsonb ||
  '["verification.request","verification.read","verification.review","verification.erase"]'::jsonb)::text
WHERE key = 'owner' AND is_system = 1;

CREATE TABLE neo_verification_requests (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  definition_id TEXT,
  subject_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  check_kind TEXT NOT NULL CHECK (check_kind IN ('document', 'government_id', 'phone', 'business')),
  purpose TEXT NOT NULL CHECK (purpose ~ '^[a-z][a-z0-9_-]{0,63}$'),
  policy_version TEXT NOT NULL CHECK (policy_version ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  status TEXT NOT NULL CHECK (status IN ('awaiting_consent', 'ready', 'checking', 'retry', 'review', 'verified', 'rejected', 'withdrawn', 'expired')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  consented_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL,
  retry_at TIMESTAMPTZ,
  active_attempt_id TEXT,
  claim_expires_at TIMESTAMPTZ,
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, definition_id)
    REFERENCES neo_application_definitions(workspace_id, id) ON DELETE CASCADE,
  CHECK (expires_at > created_at),
  CHECK ((status = 'checking') = (active_attempt_id IS NOT NULL AND claim_expires_at IS NOT NULL)),
  CHECK ((status = 'retry') = (retry_at IS NOT NULL)),
  CHECK ((status = 'verified') = (verified_at IS NOT NULL)),
  CHECK (status IN ('awaiting_consent', 'withdrawn', 'expired') OR consented_at IS NOT NULL)
);

CREATE INDEX idx_neo_verification_request_subject
  ON neo_verification_requests (workspace_id, subject_user_id, id);
CREATE INDEX idx_neo_verification_request_expiry
  ON neo_verification_requests (expires_at, id);
CREATE INDEX idx_neo_verification_request_claim
  ON neo_verification_requests (claim_expires_at, id) WHERE status = 'checking';

CREATE TABLE neo_verification_attempts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence BETWEEN 1 AND 3),
  result TEXT NOT NULL CHECK (result IN ('checking', 'verified', 'rejected', 'retry', 'review', 'discarded')),
  created_at TIMESTAMPTZ NOT NULL,
  finished_at TIMESTAMPTZ,
  UNIQUE (workspace_id, request_id, id),
  UNIQUE (workspace_id, request_id, sequence),
  FOREIGN KEY (workspace_id, request_id)
    REFERENCES neo_verification_requests(workspace_id, id) ON DELETE CASCADE,
  CHECK ((result = 'checking') = (finished_at IS NULL))
);

ALTER TABLE neo_verification_requests ADD CONSTRAINT fk_neo_verification_request_active_attempt
  FOREIGN KEY (workspace_id, id, active_attempt_id)
  REFERENCES neo_verification_attempts(workspace_id, request_id, id) ON DELETE NO ACTION;
