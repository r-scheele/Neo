-- neo:dialect=postgres
-- ENG-PLAN-0967 Phase A: two people agree delivery terms and compare test quotes. No booking.
-- exchange_id names a #960 conversation. There is no foreign key: it is read through a service.
CREATE TABLE personal_delivery_arrangements (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  exchange_id TEXT NOT NULL,
  buyer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_reference TEXT NOT NULL,
  listing_version INTEGER NOT NULL CHECK (listing_version > 0),
  conversation_revision INTEGER NOT NULL CHECK (conversation_revision > 0),
  terms JSONB CHECK (jsonb_typeof(terms) = 'object'),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'closed')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CHECK (buyer_id <> owner_id)
);
CREATE UNIQUE INDEX personal_delivery_arrangements_open ON personal_delivery_arrangements (tenant_id, exchange_id)
  WHERE state = 'open';
CREATE INDEX personal_delivery_arrangements_buyer ON personal_delivery_arrangements (buyer_id);
CREATE INDEX personal_delivery_arrangements_owner ON personal_delivery_arrangements (owner_id);

-- Only actor_id may read contact, address and directions. area is the shared summary.
CREATE TABLE personal_delivery_points (
  arrangement_id TEXT NOT NULL REFERENCES personal_delivery_arrangements(id) ON DELETE CASCADE,
  side TEXT NOT NULL CHECK (side IN ('pickup', 'destination')),
  actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision > 0),
  area TEXT NOT NULL,
  contact TEXT NOT NULL,
  address TEXT NOT NULL,
  directions TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (arrangement_id, side)
);
CREATE INDEX personal_delivery_points_actor ON personal_delivery_points (actor_id);

CREATE TABLE personal_delivery_decisions (
  arrangement_id TEXT NOT NULL REFERENCES personal_delivery_arrangements(id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action = 'quote'),
  revision INTEGER NOT NULL CHECK (revision > 0),
  terms_digest TEXT NOT NULL,
  receipt_reference TEXT NOT NULL,
  review_deadline TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (arrangement_id, actor_id, action, revision)
);
CREATE INDEX personal_delivery_decisions_actor ON personal_delivery_decisions (actor_id);

CREATE TABLE personal_delivery_quotes (
  id TEXT PRIMARY KEY,
  arrangement_id TEXT NOT NULL REFERENCES personal_delivery_arrangements(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision > 0),
  pickup_revision INTEGER NOT NULL,
  destination_revision INTEGER NOT NULL,
  courier TEXT NOT NULL,
  quote_reference TEXT NOT NULL,
  fee_kobo BIGINT NOT NULL CHECK (fee_kobo >= 0),
  currency TEXT NOT NULL CHECK (currency = 'NGN'),
  charges JSONB NOT NULL CHECK (jsonb_typeof(charges) = 'array'),
  delivery_window TEXT NOT NULL,
  latest_arrival TIMESTAMPTZ,
  arrival_proof TEXT,
  valid_until TIMESTAMPTZ NOT NULL,
  UNIQUE (arrangement_id, revision, courier, quote_reference),
  CHECK ((latest_arrival IS NULL) = (arrival_proof IS NULL))
);
-- neo:dialect=end
