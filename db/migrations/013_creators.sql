CREATE TABLE creators (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL,
  handle TEXT NOT NULL UNIQUE,
  verification_status TEXT NOT NULL,
  payout_account_id TEXT,
  payout_account_status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_creators_handle ON creators(handle);
CREATE INDEX idx_creators_user_id ON creators(user_id);
CREATE INDEX idx_creators_verification_status ON creators(verification_status);
