CREATE TABLE meta_catalog_items (
  product_variant_id TEXT PRIMARY KEY REFERENCES product_variants(id) ON DELETE CASCADE,
  catalog_id TEXT NOT NULL,
  product_retailer_id TEXT NOT NULL,
  remote_item_id TEXT,
  fingerprint TEXT NOT NULL,
  sync_status TEXT NOT NULL,
  last_error TEXT,
  last_synced_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (catalog_id, product_retailer_id)
);

CREATE INDEX idx_meta_catalog_items_status ON meta_catalog_items(catalog_id, sync_status);

CREATE TABLE whatsapp_flow_submissions (
  id TEXT PRIMARY KEY,
  provider_message_id TEXT NOT NULL UNIQUE,
  flow_id TEXT,
  flow_token TEXT,
  flow_type TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  merchant_id TEXT REFERENCES merchants(id) ON DELETE SET NULL,
  address_id TEXT REFERENCES addresses(id) ON DELETE SET NULL,
  status TEXT NOT NULL,
  payload_redacted_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_whatsapp_flow_submissions_user ON whatsapp_flow_submissions(user_id, flow_type, created_at);

CREATE TABLE merchant_identity_verification_requests (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  legal_name TEXT NOT NULL,
  identity_number_hash TEXT,
  consented_at TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_reference TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_merchant_identity_verification_status ON merchant_identity_verification_requests(merchant_id, status);
