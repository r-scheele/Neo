CREATE TABLE shipments (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL UNIQUE REFERENCES orders(id),
  provider TEXT NOT NULL,
  status TEXT NOT NULL,
  pickup_address_id TEXT NOT NULL REFERENCES addresses(id),
  delivery_address_id TEXT NOT NULL REFERENCES addresses(id),
  tracking_number TEXT NOT NULL,
  tracking_url TEXT,
  quoted_fee INTEGER NOT NULL CHECK (quoted_fee >= 0),
  promised_delivery_window TEXT NOT NULL,
  provider_reference TEXT NOT NULL,
  provider_payload TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (provider, provider_reference),
  UNIQUE (provider, tracking_number)
);

CREATE INDEX idx_shipments_order_id ON shipments(order_id);
CREATE INDEX idx_shipments_status ON shipments(status);

CREATE TABLE tracking_events (
  id TEXT PRIMARY KEY,
  shipment_id TEXT NOT NULL REFERENCES shipments(id),
  status TEXT NOT NULL,
  description TEXT NOT NULL,
  location TEXT,
  occurred_at TEXT NOT NULL,
  raw_payload TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_tracking_events_shipment_id ON tracking_events(shipment_id);

CREATE TABLE shipment_webhook_events (
  id TEXT PRIMARY KEY,
  shipment_id TEXT NOT NULL REFERENCES shipments(id),
  provider TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  processed_at TEXT NOT NULL,
  UNIQUE (provider, provider_event_id)
);

CREATE INDEX idx_shipment_webhook_events_shipment_id ON shipment_webhook_events(shipment_id);
