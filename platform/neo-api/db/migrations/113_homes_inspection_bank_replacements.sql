-- Recorded reservation from the sole migration coordinator on 2026-11-05.
-- Keep the confirmed account during review of a pending replacement.
DROP INDEX idx_homes_inspection_destination_current;
CREATE UNIQUE INDEX idx_homes_inspection_destination_confirmed
  ON homes_inspection_payment_destinations(tenant_id,participant_id) WHERE status='sandbox_confirmed';
CREATE UNIQUE INDEX idx_homes_inspection_destination_pending
  ON homes_inspection_payment_destinations(tenant_id,participant_id) WHERE status='pending_confirmation';
