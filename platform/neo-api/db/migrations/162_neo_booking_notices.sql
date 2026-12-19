CREATE TABLE neo_booking_notices (
  workspace_id TEXT NOT NULL,
  schedule_id TEXT NOT NULL,
  id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  customer_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('confirmed', 'rescheduled', 'cancelled', 'reminder', 'waitlist_ready')),
  starts_at TIMESTAMPTZ NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  delivered_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, schedule_id) REFERENCES neo_booking_schedules (workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_neo_booking_notices_inbox ON neo_booking_notices (workspace_id, schedule_id, delivered_at DESC, id DESC);
