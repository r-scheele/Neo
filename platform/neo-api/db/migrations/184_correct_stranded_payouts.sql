-- neo:dialect=postgres
-- ENG-PLAN-0798. Corrects payouts that a chargeback or refund left unreadable or stuck. Data only: it adds no
-- constraint, because the previous release still writes 'dispute_held' while both releases run. Both statements select
-- only rows that are still wrong, so running this again changes nothing. Payout rows are locked in ID order until commit.

-- 1. 'dispute_held' is not a payout status. 'held' means the same, and the reason already says why.
WITH wrong AS (
  SELECT id, status, amount, reason FROM payouts WHERE status = 'dispute_held' ORDER BY id FOR UPDATE
), corrected AS (
  UPDATE payouts payout SET status = 'held', updated_at = to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  FROM wrong WHERE payout.id = wrong.id
  RETURNING payout.id, payout.updated_at, wrong.amount, wrong.reason
)
INSERT INTO audit_logs (id, actor_type, actor_id, action, entity_type, entity_id, before_snapshot, after_snapshot, ip_address, created_at)
SELECT gen_random_uuid()::text, 'system', 'migration-184', 'payout.status_corrected', 'payout', id,
  json_build_object('status', 'dispute_held', 'amount', amount, 'reason', reason)::text,
  json_build_object('status', 'held', 'amount', amount, 'reason', reason)::text, NULL, updated_at
FROM corrected;

-- 2. A payout left 'processing' after its only transfers were cancelled before the provider was called. Anything that
--    may have reached the provider is left for the operations scan and staff. The proof matches payout-execution.ts.
WITH stuck AS (
  SELECT payout.id, payout.amount, payout.reason FROM payouts payout
  WHERE payout.status = 'processing'
    AND EXISTS (SELECT 1 FROM payout_transfer_attempts attempt WHERE attempt.payout_id = payout.id)
    AND NOT EXISTS (
      SELECT 1 FROM payout_transfer_attempts attempt WHERE attempt.payout_id = payout.id AND NOT (
        attempt.status = 'cancelled' AND attempt.started_at IS NULL AND attempt.provider_reference IS NULL
        AND NOT EXISTS (SELECT 1 FROM payout_transfer_events event WHERE event.payout_transfer_attempt_id = attempt.id
          AND (event.status IN ('processing', 'reconciling', 'paid') OR (event.actor_type = 'provider' AND event.status <> 'cancelled') OR event.provider_reference IS NOT NULL))
        AND NOT EXISTS (SELECT 1 FROM payout_reconciliation_evidence evidence WHERE evidence.payout_transfer_attempt_id = attempt.id
          AND NOT (evidence.provider_reference IS NULL AND (
            (evidence.evidence_type = 'poll' AND evidence.provider_status = 'not_found')
            OR (evidence.evidence_type = 'manual' AND evidence.provider_status = 'failed'))))
        AND NOT EXISTS (SELECT 1 FROM outbox_commands command WHERE command.id = attempt.outbox_command_id
          AND (command.provider_reference IS NOT NULL OR command.response_json IS NOT NULL OR command.status IN ('reconciling', 'completed')))
      ))
  ORDER BY payout.id FOR UPDATE
), corrected AS (
  UPDATE payouts payout SET status = 'held', amount = 0, reason = 'The transfer was cancelled before the provider was called.',
    updated_at = to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  FROM stuck WHERE payout.id = stuck.id
  RETURNING payout.id, payout.updated_at, payout.reason, stuck.amount AS amount_before, stuck.reason AS reason_before
)
INSERT INTO audit_logs (id, actor_type, actor_id, action, entity_type, entity_id, before_snapshot, after_snapshot, ip_address, created_at)
SELECT gen_random_uuid()::text, 'system', 'migration-184', 'payout.status_corrected', 'payout', id,
  json_build_object('status', 'processing', 'amount', amount_before, 'reason', reason_before)::text,
  json_build_object('status', 'held', 'amount', 0, 'reason', reason)::text, NULL, updated_at
FROM corrected;
-- neo:dialect=end
