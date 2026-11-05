CREATE TABLE payout_verification_consents (
  id TEXT PRIMARY KEY,
  owner_type TEXT NOT NULL CHECK (owner_type IN ('merchant', 'creator')),
  owner_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  policy_version TEXT NOT NULL,
  source TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_payout_verification_one_current_consent
  ON payout_verification_consents(owner_type, owner_id)
  WHERE revoked_at IS NULL;

CREATE TABLE payout_verification_attempts (
  id TEXT PRIMARY KEY,
  owner_type TEXT NOT NULL CHECK (owner_type IN ('merchant', 'creator')),
  owner_id TEXT NOT NULL,
  consent_id TEXT NOT NULL REFERENCES payout_verification_consents(id),
  requested_by_user_id TEXT NOT NULL REFERENCES users(id),
  provider TEXT NOT NULL,
  provider_reference_encrypted TEXT,
  provider_reference_hash TEXT,
  provider_reference_last4 TEXT,
  hosted_url_encrypted TEXT,
  hosted_url_expires_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('starting', 'awaiting_provider', 'pending_review', 'approved', 'rejected', 'provider_failed', 'expired', 'cancelled')),
  failure_reason TEXT,
  provider_completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_payout_verification_attempt_owner
  ON payout_verification_attempts(owner_type, owner_id, status, created_at);
CREATE UNIQUE INDEX idx_payout_verification_provider_reference
  ON payout_verification_attempts(provider, provider_reference_hash)
  WHERE provider_reference_hash IS NOT NULL;
CREATE UNIQUE INDEX idx_payout_verification_one_open_attempt
  ON payout_verification_attempts(owner_type, owner_id)
  WHERE status IN ('starting', 'awaiting_provider', 'pending_review');

CREATE TABLE payout_recipients (
  id TEXT PRIMARY KEY,
  owner_type TEXT NOT NULL CHECK (owner_type IN ('merchant', 'creator')),
  owner_id TEXT NOT NULL,
  verification_attempt_id TEXT NOT NULL REFERENCES payout_verification_attempts(id),
  provider TEXT NOT NULL,
  provider_reference_encrypted TEXT NOT NULL,
  provider_reference_hash TEXT NOT NULL,
  provider_reference_last4 TEXT NOT NULL,
  account_name TEXT NOT NULL,
  bank_name TEXT NOT NULL,
  account_number_last4 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending_review', 'active', 'replaced', 'rejected', 'revoked')),
  cooling_until TEXT,
  activated_at TEXT,
  replaced_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_payout_recipients_owner
  ON payout_recipients(owner_type, owner_id, status, created_at);
CREATE UNIQUE INDEX idx_payout_recipient_provider_reference
  ON payout_recipients(provider, provider_reference_hash);
CREATE UNIQUE INDEX idx_payout_recipient_one_active
  ON payout_recipients(owner_type, owner_id)
  WHERE status = 'active';

CREATE TABLE payout_eligibilities (
  id TEXT PRIMARY KEY,
  owner_type TEXT NOT NULL CHECK (owner_type IN ('merchant', 'creator')),
  owner_id TEXT NOT NULL,
  recipient_id TEXT REFERENCES payout_recipients(id),
  verification_attempt_id TEXT REFERENCES payout_verification_attempts(id),
  status TEXT NOT NULL CHECK (status IN ('ineligible', 'pending_review', 'cooling', 'eligible', 'rejected', 'revoked')),
  reason TEXT NOT NULL,
  cooling_until TEXT,
  reviewed_by_user_id TEXT REFERENCES users(id),
  reviewed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (owner_type, owner_id)
);

CREATE INDEX idx_payout_eligibilities_review
  ON payout_eligibilities(status, updated_at, owner_type, owner_id);

CREATE TABLE payout_verification_reviews (
  id TEXT PRIMARY KEY,
  owner_type TEXT NOT NULL CHECK (owner_type IN ('merchant', 'creator')),
  owner_id TEXT NOT NULL,
  verification_attempt_id TEXT REFERENCES payout_verification_attempts(id),
  recipient_id TEXT REFERENCES payout_recipients(id),
  reviewer_user_id TEXT NOT NULL REFERENCES users(id),
  decision TEXT NOT NULL CHECK (decision IN ('approve', 'reject', 'revoke', 'release_cooling')),
  notes TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_payout_verification_reviews_owner
  ON payout_verification_reviews(owner_type, owner_id, created_at);

CREATE TABLE creator_auth_challenges (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  creator_id TEXT NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
  phone_number TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_creator_auth_challenges_phone ON creator_auth_challenges(phone_number, created_at);

CREATE TABLE creator_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  creator_id TEXT NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_creator_sessions_user ON creator_sessions(user_id, expires_at);

UPDATE merchant_identity_verification_requests
SET legal_name = '[MIGRATED TO HOSTED PROVIDER]',
    identity_number_hash = NULL,
    provider_reference = NULL,
    status = 'cancelled',
    updated_at = CURRENT_TIMESTAMP
WHERE identity_number_hash IS NOT NULL OR provider_reference IS NOT NULL;
