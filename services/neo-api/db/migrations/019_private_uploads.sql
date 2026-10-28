CREATE TABLE private_uploads (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  order_id TEXT REFERENCES orders(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK (purpose IN ('payment_receipt', 'dispute_evidence')),
  original_name TEXT NOT NULL,
  content_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  storage_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_private_uploads_owner_user_id ON private_uploads(owner_user_id);
CREATE INDEX idx_private_uploads_order_id ON private_uploads(order_id);
CREATE INDEX idx_private_uploads_purpose ON private_uploads(purpose);
