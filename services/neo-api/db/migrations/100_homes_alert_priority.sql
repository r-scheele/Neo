-- Homes urgency passes advertise priority processing. The outbox could order
-- work inside one aggregate but had no cross-aggregate priority, so a paid pass
-- changed nothing about queue order. Default 100 keeps every existing command at
-- the standard priority; pass alerts use the lower number from
-- homes-access/access-pass-entitlements.
ALTER TABLE outbox_commands ADD COLUMN priority INTEGER NOT NULL DEFAULT 100;

CREATE INDEX idx_outbox_commands_priority_claim
  ON outbox_commands(priority, status, next_attempt_at, created_at);
