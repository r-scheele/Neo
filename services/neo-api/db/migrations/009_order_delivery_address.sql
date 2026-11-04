ALTER TABLE orders ADD COLUMN delivery_address_id TEXT REFERENCES addresses(id);

CREATE INDEX idx_orders_delivery_address_id ON orders(delivery_address_id);
