ALTER TABLE neo_public_registration_starts
  ADD COLUMN whatsapp_origin_event_id TEXT;

CREATE UNIQUE INDEX neo_whatsapp_registration_participant
  ON neo_public_registration_starts (workspace_id, instance_id, operation_digest)
  WHERE whatsapp_origin_event_id IS NOT NULL;
