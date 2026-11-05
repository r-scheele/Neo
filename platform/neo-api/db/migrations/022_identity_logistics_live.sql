CREATE TABLE merchant_payout_accounts (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  bank_code TEXT NOT NULL,
  bank_name TEXT NOT NULL,
  account_number_encrypted TEXT NOT NULL,
  account_number_last4 TEXT NOT NULL,
  resolved_account_name TEXT NOT NULL,
  provider_reference TEXT,
  status TEXT NOT NULL,
  confirmed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_merchant_payout_accounts_merchant ON merchant_payout_accounts(merchant_id, status);

CREATE TABLE shipment_quotes (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  provider_reference TEXT NOT NULL,
  fee INTEGER NOT NULL CHECK (fee >= 0),
  currency TEXT NOT NULL,
  promised_delivery_window TEXT NOT NULL,
  pickup_address_id TEXT NOT NULL REFERENCES addresses(id),
  delivery_address_id TEXT NOT NULL REFERENCES addresses(id),
  provider_payload TEXT,
  status TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (provider, provider_reference)
);

CREATE INDEX idx_shipment_quotes_order ON shipment_quotes(order_id, status);
