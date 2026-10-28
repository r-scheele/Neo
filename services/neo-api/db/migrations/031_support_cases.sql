CREATE TABLE support_cases (
  id TEXT PRIMARY KEY,
  case_reference TEXT NOT NULL UNIQUE,
  chat_session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  requester_user_id TEXT NOT NULL REFERENCES users(id),
  status TEXT NOT NULL CHECK (status IN ('open', 'assigned', 'closed')),
  reason TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('low', 'normal', 'high', 'urgent')),
  source TEXT NOT NULL CHECK (source IN ('whatsapp', 'admin', 'system')),
  sla_due_at TEXT NOT NULL,
  transcript_checkpoint_json TEXT NOT NULL,
  resume_state_json TEXT NOT NULL,
  opened_message_event_id TEXT REFERENCES message_events(id),
  last_message_event_id TEXT REFERENCES message_events(id),
  assigned_admin_user_id TEXT REFERENCES users(id),
  resolution_notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  assigned_at TEXT,
  closed_at TEXT
);

CREATE UNIQUE INDEX idx_support_cases_one_open_per_session
  ON support_cases(chat_session_id)
  WHERE status IN ('open', 'assigned');

CREATE INDEX idx_support_cases_queue
  ON support_cases(status, severity, sla_due_at, created_at, id);

CREATE INDEX idx_support_cases_assignee
  ON support_cases(assigned_admin_user_id, status, sla_due_at);

CREATE TABLE support_case_events (
  id TEXT PRIMARY KEY,
  support_case_id TEXT NOT NULL REFERENCES support_cases(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (event_type IN ('opened', 'message_received', 'assigned', 'resumed')),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'admin', 'system')),
  actor_id TEXT NOT NULL,
  message_event_id TEXT REFERENCES message_events(id),
  idempotency_key TEXT NOT NULL UNIQUE,
  details_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_support_case_events_case_created
  ON support_case_events(support_case_id, created_at, id);
