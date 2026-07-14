CREATE TABLE waitlist_leads (
  id TEXT PRIMARY KEY,
  raw_phone_number TEXT NOT NULL,
  phone_number TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL,
  consent_text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('joined', 'contacted', 'converted')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_waitlist_leads_status ON waitlist_leads(status);
