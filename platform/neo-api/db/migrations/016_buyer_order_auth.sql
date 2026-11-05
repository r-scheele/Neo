CREATE TABLE buyer_order_auth_challenges (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  phone_number TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_buyer_order_auth_challenges_order_id ON buyer_order_auth_challenges(order_id);
CREATE INDEX idx_buyer_order_auth_challenges_user_id ON buyer_order_auth_challenges(user_id);

CREATE TABLE buyer_order_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_buyer_order_sessions_order_id ON buyer_order_sessions(order_id);
CREATE INDEX idx_buyer_order_sessions_user_id ON buyer_order_sessions(user_id);
