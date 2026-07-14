CREATE TABLE return_cases (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  buyer_id TEXT NOT NULL REFERENCES users(id),
  merchant_id TEXT NOT NULL REFERENCES merchants(id),
  type TEXT NOT NULL,
  status TEXT NOT NULL,
  buyer_claim TEXT NOT NULL,
  merchant_response TEXT,
  evidence_urls_json TEXT NOT NULL,
  resolution TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_return_cases_order_id ON return_cases(order_id);
CREATE INDEX idx_return_cases_buyer_id ON return_cases(buyer_id);
CREATE INDEX idx_return_cases_merchant_id ON return_cases(merchant_id);
CREATE INDEX idx_return_cases_status ON return_cases(status);
