-- Lets a participant undo a global STOP. The stop time keeps a delayed older opt-in from reopening a newer stop.
ALTER TABLE neo_notification_preferences ADD COLUMN opted_out_at TIMESTAMPTZ;
UPDATE neo_notification_preferences SET opted_out_at = now() WHERE opted_out;

-- A STOP also withdraws legacy alert consent, so opting back in cannot revive it.
UPDATE buyer_notification_consents SET status = 'withdrawn',
  withdrawn_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  updated_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  WHERE status = 'granted' AND buyer_id IN (SELECT participant_id FROM neo_notification_preferences WHERE opted_out);

ALTER TABLE neo_notification_ingress DROP CONSTRAINT neo_notification_ingress_command_check;
ALTER TABLE neo_notification_ingress ADD CONSTRAINT neo_notification_ingress_command_check
  CHECK (command IN ('stop_all', 'stop_marketing', 'stop_purpose', 'opt_in'));
