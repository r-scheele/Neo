CREATE TABLE homes_listing_relationships (
  code TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  outgoing_occupant BOOLEAN NOT NULL DEFAULT FALSE
);
INSERT INTO homes_listing_relationships (code,label,outgoing_occupant) VALUES
  ('property_owner','Property owner',FALSE),('landlord','Landlord',FALSE),
  ('property_agent','Property agent',FALSE),('property_manager','Property manager',FALSE),
  ('representative','Friend or representative',FALSE),('outgoing_occupant','Outgoing occupant',TRUE);

CREATE TABLE homes_mover_declarations (
  tenant_id TEXT NOT NULL,
  listing_id TEXT NOT NULL REFERENCES homes_listings(id),
  participant_id TEXT NOT NULL REFERENCES homes_participants(id),
  relationship_code TEXT NOT NULL REFERENCES homes_listing_relationships(code),
  declaration_accepted BOOLEAN NOT NULL,
  listing_version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('declared','verified','rejected','revoked')),
  verification_reference TEXT,
  property_identity TEXT,
  verified_by TEXT,
  verified_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id,listing_id),
  CHECK (status<>'verified' OR (declaration_accepted AND verification_reference IS NOT NULL AND property_identity IS NOT NULL AND verified_by IS NOT NULL))
);

CREATE TABLE homes_reward_policies (
  version TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('sandbox','production')),
  amount_minor_units BIGINT CHECK (amount_minor_units>0 AND amount_minor_units<=9007199254740991),
  currency TEXT NOT NULL CHECK (currency='NGN'),
  effective_at TEXT NOT NULL,
  eligibility_milestone TEXT NOT NULL CHECK (eligibility_milestone='mutual_verified_handover'),
  max_rewards_per_person INTEGER NOT NULL CHECK (max_rewards_per_person>0),
  max_rewards_per_property INTEGER NOT NULL CHECK (max_rewards_per_property>0),
  cooling_seconds INTEGER NOT NULL CHECK (cooling_seconds>=0),
  payment_expiry_seconds INTEGER NOT NULL CHECK (payment_expiry_seconds>0),
  fraud_review_rules TEXT NOT NULL,
  cancellation_rule TEXT NOT NULL,
  reversal_rule TEXT NOT NULL,
  dispute_rule TEXT NOT NULL,
  payout_eligibility_rule TEXT NOT NULL,
  settlement_policy_version TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT FALSE,
  production_activated BOOLEAN NOT NULL DEFAULT FALSE,
  CHECK (NOT active OR amount_minor_units IS NOT NULL),
  CHECK (NOT production_activated),
  CHECK (environment<>'production' OR NOT active)
);

-- An amount and a later, separately approved activation are still required for production.
INSERT INTO homes_reward_policies (version,tenant_id,environment,amount_minor_units,currency,effective_at,
  eligibility_milestone,max_rewards_per_person,max_rewards_per_property,cooling_seconds,payment_expiry_seconds,
  fraud_review_rules,cancellation_rule,reversal_rule,dispute_rule,payout_eligibility_rule,settlement_policy_version,active,production_activated)
VALUES ('homes-mover-production-draft-v1','neo-homes','production',NULL,'NGN','2026-11-04T00:00:00.000Z',
  'mutual_verified_handover',1,1,259200,604800,
  'self_match,duplicate_property,repeat_participant,revoked_identity,disputed_inspection,disputed_introduction,changed_amount',
  'no_handover_no_payment','reverse_original_allocation','hold_funds_until_review',
  'settled_net_balance_and_all_existing_payout_gates','homes-mover-held-ngn-v1',FALSE,FALSE);

CREATE TABLE homes_mover_rewards (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  listing_id TEXT NOT NULL REFERENCES homes_listings(id),
  listing_version INTEGER NOT NULL,
  match_id TEXT NOT NULL REFERENCES homes_matches(id),
  introduction_id TEXT REFERENCES homes_introductions(id),
  seeker_participant_id TEXT NOT NULL REFERENCES homes_participants(id),
  mover_participant_id TEXT NOT NULL REFERENCES homes_participants(id),
  property_identity TEXT NOT NULL,
  policy_version TEXT NOT NULL REFERENCES homes_reward_policies(version),
  amount_minor_units BIGINT NOT NULL CHECK (amount_minor_units>0),
  currency TEXT NOT NULL CHECK (currency='NGN'),
  disclosure_json TEXT NOT NULL,
  disclosure_digest TEXT NOT NULL,
  accepted_at TEXT,
  seeker_confirmed_at TEXT,
  mover_confirmed_at TEXT,
  expires_at TEXT,
  payment_status TEXT NOT NULL DEFAULT 'not_due' CHECK (payment_status IN ('not_due','initializing','pending','failed','confirmed','review','refunded','cancelled')),
  payment_attempt INTEGER NOT NULL DEFAULT 0,
  provider TEXT,
  provider_reference TEXT UNIQUE,
  checkout_url TEXT,
  captured_minor_units BIGINT,
  capture_journal_id TEXT REFERENCES financial_journal_transactions(id),
  reversal_journal_id TEXT REFERENCES financial_journal_transactions(id),
  payout_status TEXT NOT NULL DEFAULT 'not_eligible' CHECK (payout_status IN ('not_eligible','earned','scheduled','paid','review','reversed')),
  payout_reference TEXT,
  payout_journal_id TEXT REFERENCES financial_journal_transactions(id),
  disputed BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (seeker_participant_id<>mover_participant_id),
  UNIQUE (tenant_id,match_id,listing_version,policy_version)
);
CREATE INDEX homes_mover_rewards_parties ON homes_mover_rewards(tenant_id,mover_participant_id,seeker_participant_id);
CREATE INDEX homes_mover_rewards_property ON homes_mover_rewards(tenant_id,property_identity);

CREATE TABLE homes_reward_payment_attempts (
  provider_reference TEXT PRIMARY KEY,
  reward_id TEXT NOT NULL REFERENCES homes_mover_rewards(id),
  attempt_number INTEGER NOT NULL CHECK (attempt_number>0),
  provider TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('initializing','pending','failed','confirmed','review')),
  captured_minor_units BIGINT,
  capture_journal_id TEXT REFERENCES financial_journal_transactions(id),
  refunded_minor_units BIGINT NOT NULL DEFAULT 0 CHECK (refunded_minor_units>=0),
  refund_journal_id TEXT REFERENCES financial_journal_transactions(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (reward_id,attempt_number)
);

CREATE TABLE homes_reward_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  reward_id TEXT REFERENCES homes_mover_rewards(id),
  listing_id TEXT NOT NULL REFERENCES homes_listings(id),
  actor_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id,event_type,source_event_id)
);
CREATE TABLE homes_reward_provider_events (
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL,
  reward_id TEXT NOT NULL REFERENCES homes_mover_rewards(id),
  payload_digest TEXT NOT NULL,
  journal_id TEXT REFERENCES financial_journal_transactions(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (provider,event_id)
);

-- neo:dialect=postgres
CREATE TRIGGER homes_reward_policy_immutable BEFORE UPDATE OR DELETE ON homes_reward_policies
FOR EACH ROW EXECUTE FUNCTION reject_financial_ledger_mutation();
CREATE TRIGGER homes_reward_events_immutable BEFORE UPDATE OR DELETE ON homes_reward_events
FOR EACH ROW EXECUTE FUNCTION reject_financial_ledger_mutation();
CREATE TRIGGER homes_reward_provider_events_immutable BEFORE UPDATE OR DELETE ON homes_reward_provider_events
FOR EACH ROW EXECUTE FUNCTION reject_financial_ledger_mutation();
-- neo:dialect=end
