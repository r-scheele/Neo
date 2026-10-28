CREATE TABLE closed_beta_enrollments (
  id TEXT PRIMARY KEY,
  phone_number TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL CHECK (source = 'whatsapp_invite_link'),
  invite_fingerprint TEXT NOT NULL,
  first_inbox_event_id TEXT NOT NULL UNIQUE REFERENCES inbox_events(id),
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  enrolled_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX idx_closed_beta_enrollments_status
  ON closed_beta_enrollments(status, enrolled_at, id);
