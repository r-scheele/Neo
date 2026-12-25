-- Lets a participant undo a global STOP. The stop time keeps a delayed older opt-in from reopening a newer stop.
ALTER TABLE neo_notification_preferences ADD COLUMN opted_out_at TIMESTAMPTZ;

ALTER TABLE neo_notification_ingress DROP CONSTRAINT neo_notification_ingress_command_check;
ALTER TABLE neo_notification_ingress ADD CONSTRAINT neo_notification_ingress_command_check
  CHECK (command IN ('stop_all', 'stop_marketing', 'stop_purpose', 'opt_in'));
