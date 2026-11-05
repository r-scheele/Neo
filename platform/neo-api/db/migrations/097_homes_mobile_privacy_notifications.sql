-- Homes mobile privacy, notifications and help lane.
-- Feature 11, 33, 34, 35, 36, 37, 39.

-- Report reasons are database owned configuration. The mobile client and the
-- backend both read this list instead of carrying their own copy.
CREATE TABLE homes_report_reasons (
  id TEXT PRIMARY KEY,
  reason_code TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  guidance TEXT NOT NULL DEFAULT '',
  evidence_kinds TEXT NOT NULL DEFAULT '[]',
  requires_evidence BOOLEAN NOT NULL DEFAULT FALSE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  CHECK (reason_code <> '' AND label <> '')
);

INSERT INTO homes_report_reasons (id, reason_code, label, guidance, evidence_kinds, requires_evidence, active, sort_order, created_at) VALUES
  ('homes-report-reason-misleading', 'misleading_details', 'Apartment details are misleading', 'Tell us which detail does not match what you were told.', '["text","screenshot"]', false, true, 10, '2026-10-21T00:00:00.000Z'),
  ('homes-report-reason-wrong_price', 'wrong_price', 'Rent or fees are wrong', 'Include the price you were shown and the price you were told.', '["text","screenshot"]', false, true, 20, '2026-10-21T00:00:00.000Z'),
  ('homes-report-reason-fake_media', 'fake_media', 'Photos or videos are not this apartment', 'Screenshots help staff check the media.', '["text","screenshot"]', false, true, 30, '2026-10-21T00:00:00.000Z'),
  ('homes-report-reason-already_taken', 'already_taken', 'The apartment is no longer available', 'We check availability with the lister.', '["text"]', false, true, 40, '2026-10-21T00:00:00.000Z'),
  ('homes-report-reason-duplicate', 'duplicate_listing', 'The same apartment is listed twice', 'A link or screenshot of the other listing helps.', '["text","screenshot","link"]', false, true, 50, '2026-10-21T00:00:00.000Z'),
  ('homes-report-reason-scam', 'suspected_scam', 'This looks like a scam', 'Never send money to share documents or a code.', '["text","screenshot"]', true, true, 60, '2026-10-21T00:00:00.000Z'),
  ('homes-report-reason-harassment', 'harassment', 'Harassment or abuse', 'Staff read every report. Share what was said if you can.', '["text","screenshot"]', false, true, 70, '2026-10-21T00:00:00.000Z'),
  ('homes-report-reason-other', 'other', 'Something else', 'Describe the problem in your own words.', '["text","screenshot"]', false, true, 80, '2026-10-21T00:00:00.000Z');

-- Structured evidence attached to a canonical homes listing report. The report
-- row itself stays owned by the canonical homes domain.
CREATE TABLE homes_listing_report_evidence (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  report_id TEXT NOT NULL REFERENCES homes_listing_reports(id) ON DELETE CASCADE,
  evidence_kind TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id, report_id, evidence_kind, note),
  CHECK (evidence_kind <> '')
);

CREATE INDEX idx_homes_listing_report_evidence_report
  ON homes_listing_report_evidence(tenant_id, report_id, created_at, id);

-- Device push registrations. A token is bound to one Homes participant and one
-- mobile session. Revoking a session or unlinking an account revokes the row.
CREATE TABLE homes_mobile_device_tokens (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  session_id TEXT,
  platform TEXT NOT NULL CHECK (platform IN ('ios', 'android', 'web')),
  push_token TEXT NOT NULL,
  token_fingerprint TEXT NOT NULL,
  app_version TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'replaced')),
  revoked_reason TEXT,
  revoked_at TEXT,
  replaced_by_token_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, token_fingerprint),
  CHECK (push_token <> '' AND token_fingerprint <> '')
);

CREATE INDEX idx_homes_mobile_device_tokens_participant
  ON homes_mobile_device_tokens(tenant_id, participant_id, status, created_at, id);

CREATE INDEX idx_homes_mobile_device_tokens_session
  ON homes_mobile_device_tokens(tenant_id, session_id, status, created_at, id);

-- Per participant device notification preferences. Match alerts, interest
-- requests and connection updates are consented separately.
CREATE TABLE homes_mobile_notification_preferences (
  tenant_id TEXT NOT NULL,
  participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('match_alert', 'interest_request', 'connection_update')),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, participant_id, kind)
);

-- Device notification outbox and in app inbox. The idempotency key is the
-- single guard against duplicate notifications for the same event.
CREATE TABLE homes_mobile_notifications (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('match_alert', 'interest_request', 'connection_update')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  deep_link TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'delivered', 'failed', 'suppressed')),
  delivery_channel TEXT NOT NULL DEFAULT 'local' CHECK (delivery_channel IN ('local', 'sandbox', 'provider')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  read_at TEXT,
  delivered_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, idempotency_key),
  CHECK (title <> '' AND deep_link <> '' AND target_type <> '' AND target_id <> '')
);

CREATE INDEX idx_homes_mobile_notifications_participant
  ON homes_mobile_notifications(tenant_id, participant_id, created_at, id);

-- Privacy controls kept by a participant. Exact coordinates stay private
-- unless the participant chooses otherwise, and contact sharing still needs
-- mutual consent from both sides.
CREATE TABLE homes_mobile_privacy_settings (
  tenant_id TEXT NOT NULL,
  participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  exact_location_visible BOOLEAN NOT NULL DEFAULT FALSE,
  contact_visible_after_introduction BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, participant_id)
);

-- Deletion requests. The request row is the honest state of a request when a
-- full deletion cannot be completed because other records must be kept.
CREATE TABLE homes_privacy_requests (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  participant_id TEXT NOT NULL REFERENCES homes_participants(id) ON DELETE RESTRICT,
  request_type TEXT NOT NULL CHECK (request_type IN ('search_deletion', 'homes_information_deletion')),
  subject_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('received', 'processing', 'completed', 'completed_with_retained_records', 'cannot_complete')),
  acknowledgement TEXT NOT NULL DEFAULT '',
  deleted_summary TEXT NOT NULL DEFAULT '',
  retained_records TEXT NOT NULL DEFAULT '[]',
  source_event_id TEXT NOT NULL,
  confirmation_token TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE (tenant_id, participant_id, request_type, subject_id, source_event_id)
);

CREATE INDEX idx_homes_privacy_requests_participant
  ON homes_privacy_requests(tenant_id, participant_id, created_at, id);

-- Persist each device outcome so a partial retry cannot resend successful work.
CREATE TABLE homes_mobile_notification_deliveries (
  notification_id TEXT NOT NULL REFERENCES homes_mobile_notifications(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES homes_mobile_device_tokens(id) ON DELETE CASCADE,
  token_fingerprint TEXT NOT NULL,
  delivered_at TEXT NOT NULL,
  provider_reference TEXT NOT NULL,
  PRIMARY KEY (notification_id, device_id, token_fingerprint)
);
