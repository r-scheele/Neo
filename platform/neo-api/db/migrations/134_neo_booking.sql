CREATE TABLE neo_booking_schedules (
  workspace_id TEXT NOT NULL REFERENCES neo_workspaces (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  rules_json JSONB NOT NULL,
  PRIMARY KEY (workspace_id, id)
);

CREATE TABLE neo_bookings (
  workspace_id TEXT NOT NULL,
  schedule_id TEXT NOT NULL,
  id TEXT NOT NULL,
  customer_key TEXT NOT NULL,
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  occupied_from TIMESTAMPTZ NOT NULL,
  occupied_until TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('held', 'confirmed', 'cancelled', 'expired')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  expires_at TIMESTAMPTZ,
  payment_evidence_key TEXT,
  PRIMARY KEY (workspace_id, schedule_id, id),
  FOREIGN KEY (workspace_id, schedule_id) REFERENCES neo_booking_schedules (workspace_id, id) ON DELETE CASCADE,
  UNIQUE (workspace_id, payment_evidence_key),
  CHECK (occupied_from <= starts_at AND starts_at < ends_at AND ends_at <= occupied_until),
  CHECK ((status = 'held') = (expires_at IS NOT NULL)),
  CHECK (expires_at IS NULL OR expires_at <= occupied_from)
);

CREATE INDEX idx_neo_bookings_occupancy ON neo_bookings (workspace_id, schedule_id, occupied_from, occupied_until)
  WHERE status IN ('confirmed', 'held');

CREATE TABLE neo_booking_requests (
  workspace_id TEXT NOT NULL,
  schedule_id TEXT NOT NULL,
  request_key TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  result_json JSONB NOT NULL,
  PRIMARY KEY (workspace_id, schedule_id, request_key),
  FOREIGN KEY (workspace_id, schedule_id) REFERENCES neo_booking_schedules (workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE neo_booking_waitlist (
  workspace_id TEXT NOT NULL,
  schedule_id TEXT NOT NULL,
  id TEXT NOT NULL,
  customer_key TEXT NOT NULL,
  starts_at TIMESTAMPTZ NOT NULL,
  position BIGINT GENERATED ALWAYS AS IDENTITY,
  status TEXT NOT NULL CHECK (status IN ('waiting', 'offered', 'booked', 'left')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  PRIMARY KEY (workspace_id, schedule_id, id),
  FOREIGN KEY (workspace_id, schedule_id) REFERENCES neo_booking_schedules (workspace_id, id) ON DELETE CASCADE,
  UNIQUE (workspace_id, schedule_id, starts_at, customer_key)
);

CREATE INDEX idx_neo_booking_waitlist_waiting ON neo_booking_waitlist (workspace_id, schedule_id, starts_at, position)
  WHERE status = 'waiting';
