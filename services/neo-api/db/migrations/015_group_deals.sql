CREATE TABLE group_deals (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id),
  store_id TEXT NOT NULL REFERENCES stores(id),
  product_id TEXT NOT NULL REFERENCES products(id),
  product_variant_id TEXT NOT NULL REFERENCES product_variants(id),
  code TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  threshold INTEGER NOT NULL CHECK (threshold > 1),
  regular_price INTEGER NOT NULL CHECK (regular_price >= 0),
  discounted_price INTEGER NOT NULL CHECK (discounted_price >= 0),
  currency TEXT NOT NULL DEFAULT 'NGN',
  status TEXT NOT NULL,
  deadline_at TEXT NOT NULL,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_group_deals_merchant_id ON group_deals(merchant_id);
CREATE INDEX idx_group_deals_store_id ON group_deals(store_id);
CREATE INDEX idx_group_deals_product_id ON group_deals(product_id);
CREATE INDEX idx_group_deals_status ON group_deals(status);
CREATE INDEX idx_group_deals_deadline_at ON group_deals(deadline_at);

CREATE TABLE group_deal_participants (
  id TEXT PRIMARY KEY,
  group_deal_id TEXT NOT NULL REFERENCES group_deals(id) ON DELETE CASCADE,
  buyer_id TEXT NOT NULL REFERENCES users(id),
  delivery_address_id TEXT NOT NULL REFERENCES addresses(id),
  order_id TEXT UNIQUE REFERENCES orders(id),
  status TEXT NOT NULL,
  joined_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (group_deal_id, buyer_id)
);

CREATE INDEX idx_group_deal_participants_group_deal_id ON group_deal_participants(group_deal_id);
CREATE INDEX idx_group_deal_participants_buyer_id ON group_deal_participants(buyer_id);
