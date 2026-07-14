CREATE TABLE products (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  category TEXT NOT NULL,
  images_json TEXT NOT NULL,
  base_price INTEGER NOT NULL CHECK (base_price >= 0),
  currency TEXT NOT NULL DEFAULT 'NGN',
  status TEXT NOT NULL,
  ai_generated_fields_json TEXT,
  moderation_status TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_products_store_id ON products(store_id);
CREATE INDEX idx_products_status ON products(status);

CREATE TABLE product_variants (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  sku TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  attributes_json TEXT NOT NULL,
  price INTEGER NOT NULL CHECK (price >= 0),
  quantity_available INTEGER NOT NULL CHECK (quantity_available >= 0),
  reserved_quantity INTEGER NOT NULL CHECK (reserved_quantity >= 0),
  weight_kg REAL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (reserved_quantity <= quantity_available)
);

CREATE INDEX idx_product_variants_product_id ON product_variants(product_id);

CREATE TABLE inventory_ledger (
  id TEXT PRIMARY KEY,
  product_variant_id TEXT NOT NULL REFERENCES product_variants(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  quantity_delta INTEGER NOT NULL,
  reason TEXT,
  actor_id TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_inventory_ledger_variant_id ON inventory_ledger(product_variant_id);
