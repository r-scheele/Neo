CREATE TABLE campaigns (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id),
  title TEXT NOT NULL,
  commission_type TEXT NOT NULL,
  commission_value INTEGER NOT NULL CHECK (commission_value >= 0),
  status TEXT NOT NULL,
  starts_at TEXT,
  ends_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_campaigns_merchant_id ON campaigns(merchant_id);
CREATE INDEX idx_campaigns_status ON campaigns(status);

CREATE TABLE campaign_products (
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES products(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (campaign_id, product_id)
);

CREATE INDEX idx_campaign_products_product_id ON campaign_products(product_id);

CREATE TABLE affiliate_links (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  creator_id TEXT NOT NULL REFERENCES creators(id),
  code TEXT NOT NULL UNIQUE,
  url TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_affiliate_links_campaign_id ON affiliate_links(campaign_id);
CREATE INDEX idx_affiliate_links_creator_id ON affiliate_links(creator_id);
CREATE INDEX idx_affiliate_links_status ON affiliate_links(status);

CREATE TABLE attribution_events (
  id TEXT PRIMARY KEY,
  affiliate_link_id TEXT NOT NULL REFERENCES affiliate_links(id),
  buyer_id TEXT REFERENCES users(id),
  order_id TEXT REFERENCES orders(id),
  event_type TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_attribution_events_affiliate_link_id ON attribution_events(affiliate_link_id);
CREATE INDEX idx_attribution_events_order_id ON attribution_events(order_id);
CREATE INDEX idx_attribution_events_event_type ON attribution_events(event_type);
