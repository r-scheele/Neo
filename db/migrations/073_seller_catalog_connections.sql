CREATE TABLE seller_catalog_connections (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL UNIQUE REFERENCES merchants(id) ON DELETE CASCADE,
  authorized_by_user_id TEXT NOT NULL REFERENCES users(id),
  provider TEXT NOT NULL CHECK (provider IN ('meta')),
  status TEXT NOT NULL CHECK (status IN ('catalog_selection_required', 'preview_ready', 'connected', 'revoked', 'failed')),
  business_id TEXT NOT NULL,
  business_name TEXT NOT NULL,
  whatsapp_business_account_id TEXT,
  catalog_id TEXT,
  catalog_name TEXT,
  available_catalogs_json TEXT NOT NULL,
  access_token_encrypted TEXT,
  access_token_hash TEXT,
  access_token_expires_at TEXT,
  sync_mode TEXT NOT NULL DEFAULT 'one_time_import_neo_primary'
    CHECK (sync_mode IN ('one_time_import_neo_primary')),
  authorized_at TEXT NOT NULL,
  last_imported_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_seller_catalog_connections_status
  ON seller_catalog_connections(status, updated_at);

CREATE TABLE seller_catalog_imports (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES seller_catalog_connections(id) ON DELETE CASCADE,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  requested_by_user_id TEXT NOT NULL REFERENCES users(id),
  status TEXT NOT NULL CHECK (status IN ('preview', 'processing', 'completed', 'cancelled', 'failed')),
  preview_digest TEXT NOT NULL,
  remote_item_count INTEGER NOT NULL CHECK (remote_item_count >= 0),
  ready_count INTEGER NOT NULL CHECK (ready_count >= 0),
  needs_review_count INTEGER NOT NULL CHECK (needs_review_count >= 0),
  conflict_count INTEGER NOT NULL CHECK (conflict_count >= 0),
  rejected_count INTEGER NOT NULL CHECK (rejected_count >= 0),
  imported_count INTEGER NOT NULL DEFAULT 0 CHECK (imported_count >= 0),
  failure_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX idx_seller_catalog_imports_merchant
  ON seller_catalog_imports(merchant_id, created_at);

CREATE INDEX idx_seller_catalog_imports_connection_status
  ON seller_catalog_imports(connection_id, status, created_at);

CREATE TABLE seller_catalog_import_items (
  id TEXT PRIMARY KEY,
  import_id TEXT NOT NULL REFERENCES seller_catalog_imports(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL REFERENCES seller_catalog_connections(id) ON DELETE CASCADE,
  remote_item_id TEXT NOT NULL,
  retailer_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  category TEXT NOT NULL,
  image_url TEXT,
  price_minor INTEGER NOT NULL CHECK (price_minor >= 0),
  currency TEXT NOT NULL,
  inventory INTEGER NOT NULL CHECK (inventory >= 0),
  availability TEXT NOT NULL,
  variant_name TEXT NOT NULL,
  attributes_json TEXT NOT NULL,
  source_fingerprint TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ready', 'needs_review', 'conflict', 'rejected', 'imported')),
  review_reason TEXT,
  product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
  product_variant_id TEXT REFERENCES product_variants(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (import_id, remote_item_id)
);

CREATE INDEX idx_seller_catalog_import_items_import
  ON seller_catalog_import_items(import_id, status, remote_item_id);

CREATE UNIQUE INDEX idx_seller_catalog_import_items_imported_remote
  ON seller_catalog_import_items(connection_id, remote_item_id)
  WHERE status = 'imported';
