CREATE TABLE privacy_legal_holds (
  id TEXT PRIMARY KEY,
  privacy_request_id TEXT NOT NULL REFERENCES privacy_requests(id) ON DELETE CASCADE,
  category TEXT NOT NULL CHECK (category IN (
    'identity_profile',
    'conversation_records',
    'private_uploads',
    'commerce_records',
    'provider_records',
    'retention_preferences'
  )),
  policy_version TEXT NOT NULL,
  legal_basis TEXT NOT NULL,
  scope_reference TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'released', 'expired')),
  reviewed_by_user_id TEXT NOT NULL REFERENCES users(id),
  review_notes TEXT NOT NULL,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  released_at TEXT
);

CREATE UNIQUE INDEX idx_privacy_legal_holds_one_active_scope
  ON privacy_legal_holds(privacy_request_id, category, scope_reference)
  WHERE status = 'active';

CREATE INDEX idx_privacy_legal_holds_request
  ON privacy_legal_holds(privacy_request_id, status, category, created_at, id);

CREATE TABLE privacy_legal_hold_events (
  id TEXT PRIMARY KEY,
  privacy_legal_hold_id TEXT NOT NULL REFERENCES privacy_legal_holds(id) ON DELETE CASCADE,
  privacy_request_id TEXT NOT NULL REFERENCES privacy_requests(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (event_type IN ('applied', 'released', 'expired')),
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  evidence_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_privacy_legal_hold_events_hold
  ON privacy_legal_hold_events(privacy_legal_hold_id, created_at, id);

CREATE TABLE privacy_fulfilment_tasks (
  id TEXT PRIMARY KEY,
  privacy_request_id TEXT NOT NULL REFERENCES privacy_requests(id) ON DELETE CASCADE,
  plan_version TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN (
    'identity_profile',
    'conversation_records',
    'private_uploads',
    'commerce_records',
    'provider_records',
    'retention_preferences'
  )),
  handler_version TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN (
    'delete',
    'anonymise',
    'retain_under_hold',
    'provider_delete',
    'verify_postcondition'
  )),
  provider TEXT,
  subject_reference TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN (
    'pending',
    'processing',
    'retry',
    'blocked',
    'completed',
    'cancelled'
  )),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 8 CHECK (max_attempts > 0),
  next_attempt_at TEXT NOT NULL,
  lease_owner TEXT,
  lease_expires_at TEXT,
  reason_code TEXT,
  evidence_json TEXT NOT NULL DEFAULT '{}',
  last_error_code TEXT,
  last_error_message TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_privacy_fulfilment_tasks_request
  ON privacy_fulfilment_tasks(privacy_request_id, category, status, created_at, id);

CREATE INDEX idx_privacy_fulfilment_tasks_claim
  ON privacy_fulfilment_tasks(status, next_attempt_at, lease_expires_at, created_at, id);

CREATE TABLE privacy_fulfilment_task_events (
  id TEXT PRIMARY KEY,
  privacy_fulfilment_task_id TEXT NOT NULL REFERENCES privacy_fulfilment_tasks(id) ON DELETE CASCADE,
  privacy_request_id TEXT NOT NULL REFERENCES privacy_requests(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (event_type IN (
    'planned',
    'claimed',
    'completed',
    'retry_scheduled',
    'blocked',
    'cancelled'
  )),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('system', 'admin')),
  actor_id TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_privacy_fulfilment_task_events_task
  ON privacy_fulfilment_task_events(privacy_fulfilment_task_id, created_at, id);

-- neo:dialect=postgres
CREATE OR REPLACE FUNCTION reject_privacy_fulfilment_task_event_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'privacy_fulfilment_task_events is append-only';
END;
$$;

CREATE TRIGGER privacy_fulfilment_task_events_append_only
BEFORE UPDATE OR DELETE ON privacy_fulfilment_task_events
FOR EACH ROW EXECUTE FUNCTION reject_privacy_fulfilment_task_event_mutation();

CREATE OR REPLACE FUNCTION reject_privacy_legal_hold_event_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'privacy_legal_hold_events is append-only';
END;
$$;

CREATE TRIGGER privacy_legal_hold_events_append_only
BEFORE UPDATE OR DELETE ON privacy_legal_hold_events
FOR EACH ROW EXECUTE FUNCTION reject_privacy_legal_hold_event_mutation();
-- neo:dialect=end
