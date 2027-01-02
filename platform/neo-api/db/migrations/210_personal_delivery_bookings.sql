-- neo:dialect=postgres
-- ENG-PLAN-0967 Phases B and C: test booking, cancellation and tracking. No real courier or payment.
ALTER TABLE personal_delivery_decisions DROP CONSTRAINT personal_delivery_decisions_action_check;
ALTER TABLE personal_delivery_decisions ADD CONSTRAINT personal_delivery_decisions_action_check
  CHECK (action IN ('quote', 'booking'));

-- No foreign key to the arrangement or the people: a booking the courier may hold outlives both.
-- It carries opaque ids and amounts only, never an address or contact.
CREATE TABLE personal_delivery_attempts (
  reference TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  arrangement_id TEXT NOT NULL,
  arrangement_revision INTEGER NOT NULL CHECK (arrangement_revision > 0),
  exchange_id TEXT NOT NULL,
  buyer_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  item_reference TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  quote_id TEXT NOT NULL,
  courier TEXT NOT NULL,
  fee_kobo BIGINT NOT NULL CHECK (fee_kobo >= 0),
  payer TEXT NOT NULL CHECK (payer IN ('buyer', 'owner')),
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'started', 'unknown', 'booked', 'not_booked', 'cancel_requested', 'cancelled')),
  tracking_status TEXT CHECK (tracking_status IN
    ('booked', 'pickup_scheduled', 'picked_up', 'in_transit', 'delivered', 'failed', 'returned')),
  courier_reference TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (courier, courier_reference)
);
-- One live attempt per agreed revision. A proven refusal or cancellation allows a new reviewed one.
CREATE UNIQUE INDEX personal_delivery_attempts_live ON personal_delivery_attempts (arrangement_id, arrangement_revision)
  WHERE state NOT IN ('not_booked', 'cancelled');
CREATE INDEX personal_delivery_attempts_item ON personal_delivery_attempts (item_reference);
CREATE INDEX personal_delivery_attempts_buyer ON personal_delivery_attempts (buyer_id);
CREATE INDEX personal_delivery_attempts_owner ON personal_delivery_attempts (owner_id);

CREATE TABLE personal_delivery_events (
  courier TEXT NOT NULL,
  event_id TEXT NOT NULL,
  reference TEXT NOT NULL REFERENCES personal_delivery_attempts(reference) ON DELETE CASCADE,
  status TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (courier, event_id)
);
CREATE INDEX personal_delivery_events_reference ON personal_delivery_events (reference);
-- neo:dialect=end
