CREATE TABLE seller_auth_challenges (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  phone_number TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_seller_auth_challenges_phone ON seller_auth_challenges(phone_number);
CREATE INDEX idx_seller_auth_challenges_user_id ON seller_auth_challenges(user_id);

CREATE TABLE seller_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_seller_sessions_user_id ON seller_sessions(user_id);
CREATE INDEX idx_seller_sessions_merchant_id ON seller_sessions(merchant_id);
