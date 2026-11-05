CREATE TABLE payment_receipts (
  id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  buyer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  receipt_url TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending_review', 'confirmed', 'rejected')),
  reviewed_by_user_id TEXT REFERENCES users(id),
  review_note TEXT,
  submitted_at TEXT NOT NULL,
  reviewed_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_payment_receipts_payment_id ON payment_receipts(payment_id);
CREATE INDEX idx_payment_receipts_order_id ON payment_receipts(order_id);
CREATE INDEX idx_payment_receipts_status ON payment_receipts(status);
