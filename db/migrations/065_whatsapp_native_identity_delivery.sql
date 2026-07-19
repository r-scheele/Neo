ALTER TABLE merchant_identity_verification_requests
  ADD COLUMN provider_message_id TEXT;
ALTER TABLE merchant_identity_verification_requests
  ADD COLUMN chat_session_id TEXT REFERENCES chat_sessions(id) ON DELETE SET NULL;
ALTER TABLE merchant_identity_verification_requests
  ADD COLUMN identity_number_encrypted TEXT;
ALTER TABLE merchant_identity_verification_requests
  ADD COLUMN identity_number_last4 TEXT;
ALTER TABLE merchant_identity_verification_requests
  ADD COLUMN legal_name_encrypted TEXT;
ALTER TABLE merchant_identity_verification_requests
  ADD COLUMN legal_name_hash TEXT;
ALTER TABLE merchant_identity_verification_requests
  ADD COLUMN provider_result_hash TEXT;
ALTER TABLE merchant_identity_verification_requests
  ADD COLUMN registered_phone_last4 TEXT;
ALTER TABLE merchant_identity_verification_requests
  ADD COLUMN failure_code TEXT;
ALTER TABLE merchant_identity_verification_requests
  ADD COLUMN verified_at TEXT;
ALTER TABLE merchant_identity_verification_requests
  ADD COLUMN sensitive_data_purged_at TEXT;

CREATE UNIQUE INDEX idx_merchant_identity_verification_provider_message
  ON merchant_identity_verification_requests(provider_message_id)
  WHERE provider_message_id IS NOT NULL;

CREATE INDEX idx_merchant_identity_verification_processing
  ON merchant_identity_verification_requests(status, created_at);

ALTER TABLE addresses
  ADD COLUMN delivery_instructions TEXT;
ALTER TABLE addresses
  ADD COLUMN preferred_delivery_window TEXT;
