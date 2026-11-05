-- Reserved by Thread 1 in the shared migration record on 2026-11-05.
-- Extend the canonical inspection request, agent, slot and booking records.
CREATE TABLE homes_inspection_applications (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  participant_id TEXT NOT NULL REFERENCES homes_participants(id),
  display_name TEXT NOT NULL,
  experience TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('awaiting_approval','approved','rejected')),
  reviewed_by TEXT,
  review_reference TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id,participant_id)
);

CREATE TABLE homes_inspection_provider_preferences (
  tenant_id TEXT NOT NULL,
  participant_id TEXT NOT NULL REFERENCES homes_participants(id),
  available BOOLEAN NOT NULL DEFAULT FALSE,
  alerts BOOLEAN NOT NULL DEFAULT FALSE,
  areas_json TEXT NOT NULL DEFAULT '[]',
  version INTEGER NOT NULL DEFAULT 1 CHECK (version>0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id,participant_id)
);

ALTER TABLE homes_inspection_requests ADD COLUMN preferred_start TEXT;
ALTER TABLE homes_inspection_requests ADD COLUMN preferred_end TEXT;
ALTER TABLE homes_inspection_requests ADD COLUMN budget_minor_units BIGINT CHECK (budget_minor_units>=0);
ALTER TABLE homes_inspection_requests ADD COLUMN selected_offer_id TEXT;

CREATE TABLE homes_inspection_offers (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  request_id TEXT NOT NULL REFERENCES homes_inspection_requests(id),
  agent_id TEXT NOT NULL REFERENCES homes_inspection_agents(id),
  version INTEGER NOT NULL CHECK (version>0),
  status TEXT NOT NULL CHECK (status IN ('submitted','revised','withdrawn','selected','not_selected')),
  fee_minor_units BIGINT NOT NULL CHECK (fee_minor_units BETWEEN 0 AND 500000000),
  includes TEXT NOT NULL CHECK (includes<>''),
  slot_id TEXT NOT NULL REFERENCES homes_inspection_agent_slots(id),
  report_due_at TEXT NOT NULL,
  expense_minor_units BIGINT NOT NULL CHECK (expense_minor_units BETWEEN 0 AND 500000000),
  expense_description TEXT NOT NULL,
  cancellation_window_hours INTEGER NOT NULL CHECK (cancellation_window_hours BETWEEN 0 AND 720),
  cancellation_fee_minor_units BIGINT NOT NULL CHECK (cancellation_fee_minor_units>=0 AND cancellation_fee_minor_units<=fee_minor_units+expense_minor_units),
  refund_terms TEXT NOT NULL CHECK (refund_terms<>''),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id,request_id,agent_id,version)
);
CREATE UNIQUE INDEX idx_homes_inspection_offer_current ON homes_inspection_offers(tenant_id,request_id,agent_id) WHERE status IN ('submitted','selected');
CREATE UNIQUE INDEX idx_homes_inspection_offer_selected ON homes_inspection_offers(tenant_id,request_id) WHERE status='selected';
ALTER TABLE homes_inspection_requests ADD FOREIGN KEY(selected_offer_id) REFERENCES homes_inspection_offers(id);

CREATE TABLE homes_inspection_payment_destinations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  participant_id TEXT NOT NULL REFERENCES homes_participants(id),
  bank_code TEXT NOT NULL,
  bank_name TEXT NOT NULL,
  account_number_encrypted TEXT NOT NULL,
  account_last4 TEXT NOT NULL CHECK (length(account_last4)=4),
  account_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending_confirmation','sandbox_confirmed','replaced','removed')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version>0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_homes_inspection_destination_current ON homes_inspection_payment_destinations(tenant_id,participant_id) WHERE status IN ('pending_confirmation','sandbox_confirmed');

CREATE TABLE homes_inspection_arrangements (
  tenant_id TEXT NOT NULL,
  listing_id TEXT NOT NULL REFERENCES homes_listings(id),
  available BOOLEAN NOT NULL,
  access_note TEXT NOT NULL,
  viewing_charge_index INTEGER CHECK (viewing_charge_index>=0),
  listing_version INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version>0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id,listing_id)
);

CREATE TABLE homes_inspection_payment_attempts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  booking_id TEXT NOT NULL REFERENCES homes_inspection_bookings(id),
  charge_kind TEXT NOT NULL CHECK (charge_kind IN ('inspector_service','viewing_fee')),
  recipient_participant_id TEXT NOT NULL REFERENCES homes_participants(id),
  amount_minor_units BIGINT NOT NULL CHECK (amount_minor_units>0),
  status TEXT NOT NULL CHECK (status IN ('pending','sandbox_confirmed','refund_review','sandbox_refunded')),
  provider_reference TEXT NOT NULL UNIQUE,
  quote_digest TEXT NOT NULL,
  capture_journal_id TEXT REFERENCES financial_journal_transactions(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id,booking_id,charge_kind)
);
CREATE TABLE homes_inspection_bank_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  participant_id TEXT NOT NULL REFERENCES homes_participants(id),
  destination_id TEXT NOT NULL REFERENCES homes_inspection_payment_destinations(id),
  action TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id,participant_id,source_event_id)
);
