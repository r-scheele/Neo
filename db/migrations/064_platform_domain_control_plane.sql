ALTER TABLE platform_execution_records ADD COLUMN subject_type TEXT NOT NULL DEFAULT 'domain_subject';
ALTER TABLE platform_execution_records ADD COLUMN conversation_id TEXT;
ALTER TABLE platform_execution_records ADD COLUMN payload_schema_version TEXT NOT NULL DEFAULT 'neo-platform-execution-state-v1';
UPDATE platform_execution_records SET conversation_id = COALESCE(chat_session_id, id) WHERE conversation_id IS NULL;
-- neo:dialect=postgres
ALTER TABLE platform_execution_records ALTER COLUMN conversation_id SET NOT NULL;
-- neo:dialect=end
ALTER TABLE chat_sessions ADD COLUMN platform_conversation_id TEXT;
UPDATE chat_sessions SET platform_conversation_id = id WHERE platform_conversation_id IS NULL;

CREATE UNIQUE INDEX idx_chat_sessions_platform_conversation
  ON chat_sessions(tenant_id, domain, platform_conversation_id)
  WHERE platform_conversation_id IS NOT NULL;

CREATE INDEX idx_platform_execution_conversation
  ON platform_execution_records(tenant_id, domain, conversation_id, created_at, id);

CREATE TABLE platform_pending_confirmations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  action_type TEXT NOT NULL,
  action_contract_version TEXT NOT NULL,
  payload_schema_version TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  canonical_payload_json TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  displayed_summary TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('awaiting_confirmation', 'executing', 'completed', 'cancelled', 'expired', 'invalidated')),
  expires_at TEXT NOT NULL,
  confirmation_event_id TEXT,
  confirmation_digest TEXT,
  idempotency_key TEXT NOT NULL,
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE(tenant_id, domain, idempotency_key),
  CHECK (tenant_id <> '' AND domain <> '' AND action_type <> ''),
  CHECK (actor_id <> '' AND subject_id <> '' AND session_id <> '')
);

CREATE UNIQUE INDEX idx_platform_confirmation_one_open_action
  ON platform_pending_confirmations(tenant_id, domain, session_id, action_type)
  WHERE status IN ('awaiting_confirmation', 'executing');

CREATE INDEX idx_platform_confirmation_scope
  ON platform_pending_confirmations(tenant_id, domain, actor_id, session_id, created_at, id);

CREATE TABLE platform_conversation_contexts (
  tenant_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  active_domain TEXT NOT NULL,
  context_version TEXT NOT NULL,
  domain_stack_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id, conversation_id),
  CHECK (tenant_id <> '' AND conversation_id <> '' AND active_domain <> '')
);

CREATE TABLE platform_state_transitions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  state_schema_version TEXT NOT NULL,
  transition_type TEXT NOT NULL,
  from_state TEXT NOT NULL,
  to_state TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK (tenant_id <> '' AND domain <> '' AND conversation_id <> ''),
  CHECK (actor_id <> '' AND subject_id <> '' AND transition_type <> '' AND trace_id <> '')
);

CREATE INDEX idx_platform_state_transitions_scope
  ON platform_state_transitions(tenant_id, domain, conversation_id, created_at, id);

CREATE TABLE platform_lifecycle_events (
  id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  stage TEXT NOT NULL,
  outcome TEXT NOT NULL,
  actor_id TEXT,
  session_id TEXT,
  execution_id TEXT,
  code TEXT,
  duration_ms INTEGER,
  occurred_at TEXT NOT NULL,
  CHECK (trace_id <> '' AND tenant_id <> '' AND domain <> '')
);

CREATE INDEX idx_platform_lifecycle_events_trace
  ON platform_lifecycle_events(tenant_id, domain, trace_id, occurred_at, id);
