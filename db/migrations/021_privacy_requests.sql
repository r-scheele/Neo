CREATE TABLE privacy_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  phone_number TEXT NOT NULL,
  request_type TEXT NOT NULL CHECK (request_type IN ('deletion')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'in_review', 'completed', 'rejected')),
  confirmation_code TEXT NOT NULL UNIQUE,
  requested_at TEXT NOT NULL,
  resolved_at TEXT,
  resolution_notes TEXT
);

CREATE INDEX idx_privacy_requests_phone_status ON privacy_requests(phone_number, status);
