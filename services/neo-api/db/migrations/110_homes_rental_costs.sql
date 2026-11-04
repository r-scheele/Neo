CREATE TABLE homes_rental_fee_types (
  id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  display_name TEXT NOT NULL,
  short_name TEXT,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  accepts_fixed BOOLEAN NOT NULL,
  accepts_percentage BOOLEAN NOT NULL,
  percentage_bases_json TEXT NOT NULL DEFAULT '[]',
  max_percentage_basis_points INTEGER NOT NULL DEFAULT 10000 CHECK (max_percentage_basis_points BETWEEN 0 AND 10000),
  normally_included BOOLEAN NOT NULL,
  payment_stages_json TEXT NOT NULL,
  default_payment_stage TEXT NOT NULL,
  refundability_required BOOLEAN NOT NULL,
  custom_name_required BOOLEAN NOT NULL DEFAULT FALSE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  PRIMARY KEY (id, version)
);

-- Initial fee catalogue. Application code reads these records, including aliases and rules.
INSERT INTO homes_rental_fee_types
  (id,version,display_name,short_name,aliases_json,accepts_fixed,accepts_percentage,percentage_bases_json,normally_included,payment_stages_json,default_payment_stage,refundability_required,custom_name_required)
VALUES
  ('service',1,'Service charge',NULL,'["service charge"]',TRUE,FALSE,'[]',TRUE,'[{"id":"before_move_in","label":"Before moving in"},{"id":"recurring","label":"Recurring, due later","allowIncluded":false}]','before_move_in',FALSE,FALSE),
  ('agreement',1,'Agreement and Legal','A/L','["agreement and legal","a/l","a / l","agreement & legal"]',TRUE,TRUE,'["rent"]',TRUE,'[{"id":"before_move_in","label":"Before moving in"}]','before_move_in',FALSE,FALSE),
  ('agency',1,'Agency fee',NULL,'["agency fee","agency"]',TRUE,TRUE,'["rent"]',TRUE,'[{"id":"before_move_in","label":"Before moving in"}]','before_move_in',FALSE,FALSE),
  ('legal',1,'Legal fee',NULL,'["legal fee"]',TRUE,TRUE,'["rent"]',TRUE,'[{"id":"before_move_in","label":"Before moving in"}]','before_move_in',FALSE,FALSE),
  ('caution',1,'Caution fee',NULL,'["caution fee","caution deposit"]',TRUE,FALSE,'[]',TRUE,'[{"id":"before_move_in","label":"Before moving in"}]','before_move_in',TRUE,FALSE),
  ('inspection',1,'Inspection fee',NULL,'["inspection fee","inspection"]',TRUE,FALSE,'[]',FALSE,'[{"id":"before_inspection","label":"Before inspection"},{"id":"before_move_in","label":"Before moving in"}]','before_inspection',FALSE,FALSE),
  ('other',1,'Other disclosed charge',NULL,'[]',TRUE,FALSE,'[]',TRUE,'[{"id":"before_move_in","label":"Before moving in"},{"id":"before_inspection","label":"Before inspection"},{"id":"recurring","label":"Recurring, due later","allowIncluded":false}]','before_move_in',TRUE,TRUE);

ALTER TABLE homes_listings ADD COLUMN rental_costs_json TEXT;
CREATE TABLE homes_rental_cost_reviews (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  listing_id TEXT NOT NULL REFERENCES homes_listings(id),
  owner_participant_id TEXT NOT NULL,
  listing_version INTEGER NOT NULL,
  input_json TEXT NOT NULL,
  breakdown_json TEXT NOT NULL,
  previous_breakdown_json TEXT,
  previous_legacy_json TEXT,
  digest TEXT NOT NULL,
  request_key TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  confirmed_at TEXT,
  confirmed_listing_version INTEGER,
  UNIQUE (tenant_id, listing_id, request_key)
);
CREATE INDEX homes_rental_cost_reviews_owner ON homes_rental_cost_reviews(tenant_id, listing_id, owner_participant_id);
CREATE TABLE homes_rental_cost_drafts (
  tenant_id TEXT NOT NULL,
  listing_id TEXT NOT NULL REFERENCES homes_listings(id),
  owner_participant_id TEXT NOT NULL,
  input_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, listing_id)
);
ALTER TABLE homes_search_subscriptions ADD COLUMN allow_incomplete_costs BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE homes_mobile_listing_profiles DROP CONSTRAINT homes_mobile_listing_profiles_lister_role_check;
ALTER TABLE homes_mobile_listing_profiles ADD CONSTRAINT homes_mobile_listing_profiles_lister_role_check
  CHECK (lister_role IN ('moving_out', 'landlord', 'agent'));
