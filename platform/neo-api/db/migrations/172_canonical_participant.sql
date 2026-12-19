-- neo:dialect=postgres
CREATE TABLE canonical_participant_tenants (
  tenant_id TEXT PRIMARY KEY CHECK (tenant_id <> '')
);

-- These are the existing first-party route tenant IDs, not a route allowlist.
INSERT INTO canonical_participant_tenants (tenant_id) VALUES ('neo'), ('neo-homes');

ALTER TABLE users ADD COLUMN identity_state TEXT NOT NULL DEFAULT 'active'
  CHECK (identity_state IN ('active', 'suspended', 'erased'));
-- Commerce privacy fulfilment already replaced these phones with 'deleted:<request id>'.
-- Keep updated_at: this records an existing erasure, it is not a new account change.
UPDATE users SET identity_state = 'erased' WHERE phone_number LIKE 'deleted:%';

ALTER TABLE homes_participants
  ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN erased_at TEXT;
CREATE UNIQUE INDEX idx_homes_participants_canonical_user ON homes_participants(user_id)
  WHERE user_id IS NOT NULL;

-- Normalize just known aliases. Alias keys are used to detect conflicts, not to link
-- historical rows whose stored number differs from the verified canonical number.
CREATE FUNCTION canonical_participant_phone_key(value TEXT) RETURNS TEXT
LANGUAGE SQL IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT CASE
    WHEN value ~ '^\+[1-9][0-9]{1,14}$' THEN value
    WHEN value ~ '^[+0-9 ()-]+$'
     AND compact ~ '^(\+?234|0)?[789][0-9]{9}$'
      THEN '+234' || right(compact, 10)
    ELSE NULL
  END
  FROM (SELECT regexp_replace(value, '[ ()-]', '', 'g') AS compact) AS normalized;
$$;

CREATE INDEX idx_users_canonical_phone_key ON users(canonical_participant_phone_key(phone_number));
CREATE INDEX idx_homes_participants_canonical_phone_key
  ON homes_participants(canonical_participant_phone_key(canonical_phone));

-- Install the backfill without invoking it. Creating users here would change
-- what the legacy phone-based entry points see before cutover.
CREATE FUNCTION backfill_canonical_participants() RETURNS VOID
LANGUAGE SQL
SET search_path FROM CURRENT
AS $$
  INSERT INTO users (id, phone_number, roles_json, created_at, updated_at)
  SELECT gen_random_uuid()::text, candidate.phone_key, '[]', candidate.created_at, candidate.updated_at
  FROM (
    SELECT p.id, p.canonical_phone, p.user_id, p.erased_at, p.created_at, p.updated_at,
           canonical_participant_phone_key(p.canonical_phone) AS phone_key,
           count(*) OVER (PARTITION BY canonical_participant_phone_key(p.canonical_phone)) AS homes_claims
    FROM homes_participants p JOIN canonical_participant_tenants t USING (tenant_id)
  ) candidate
  WHERE candidate.homes_claims = 1 AND candidate.user_id IS NULL AND candidate.erased_at IS NULL
    AND candidate.canonical_phone = candidate.phone_key AND candidate.phone_key ~ '^\+234[789][0-9]{9}$'
    AND NOT EXISTS (
      SELECT 1 FROM users u WHERE canonical_participant_phone_key(u.phone_number) = candidate.phone_key
    )
  ON CONFLICT (phone_number) DO NOTHING;

  WITH homes_claims AS (
    SELECT p.id, p.canonical_phone, p.user_id, p.erased_at,
           canonical_participant_phone_key(p.canonical_phone) AS phone_key,
           count(*) OVER (PARTITION BY canonical_participant_phone_key(p.canonical_phone)) AS claims
    FROM homes_participants p JOIN canonical_participant_tenants t USING (tenant_id)
  ), commerce_claims AS (
    SELECT u.id, u.phone_number, u.identity_state,
           canonical_participant_phone_key(u.phone_number) AS phone_key,
           count(*) OVER (PARTITION BY canonical_participant_phone_key(u.phone_number)) AS claims
    FROM users u
  )
  UPDATE homes_participants p SET user_id = c.id
  FROM homes_claims h JOIN commerce_claims c USING (phone_key)
  WHERE p.id = h.id AND h.claims = 1 AND c.claims = 1 AND p.user_id IS NULL
    AND h.erased_at IS NULL AND h.canonical_phone = h.phone_key AND h.phone_key ~ '^\+234[789][0-9]{9}$'
    AND c.identity_state = 'active' AND c.phone_number = c.phone_key
    AND NOT EXISTS (SELECT 1 FROM homes_participants other WHERE other.user_id = c.id);
$$;

REVOKE ALL ON FUNCTION backfill_canonical_participants() FROM PUBLIC;

-- These provenance fields remain nullable for historical requests pending scope review.
ALTER TABLE privacy_requests
  ADD COLUMN tenant_id TEXT,
  ADD COLUMN domain TEXT,
  ADD COLUMN route_id TEXT,
  ADD COLUMN verified_origin_id TEXT,
  ADD COLUMN scope_review_required BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN coordinated_by_request_id TEXT,
  ADD CONSTRAINT privacy_request_verified_scope CHECK (
    (scope_review_required AND tenant_id IS NULL AND domain IS NULL AND route_id IS NULL AND verified_origin_id IS NULL)
    OR (NOT scope_review_required AND tenant_id IS NOT NULL AND domain IS NOT NULL
        AND route_id IS NOT NULL AND verified_origin_id IS NOT NULL
        AND tenant_id <> '' AND domain <> '' AND route_id <> '' AND verified_origin_id <> '')
  ),
  ADD CONSTRAINT privacy_request_coordinator_distinct CHECK (coordinated_by_request_id IS DISTINCT FROM id),
  ADD CONSTRAINT privacy_request_owner_binding UNIQUE (id, user_id, request_type),
  ADD CONSTRAINT privacy_request_coordinator_owner FOREIGN KEY (coordinated_by_request_id, user_id, request_type)
    REFERENCES privacy_requests(id, user_id, request_type);

-- Leave legacy open-request uniqueness in place until all review and retry
-- writers coordinate by verified owner.

ALTER TABLE homes_introductions ADD COLUMN disclosure_revoked_at TEXT;
ALTER TABLE inbox_events ADD COLUMN privacy_erased_at TEXT;
ALTER TABLE outbox_commands ADD COLUMN privacy_erased_at TEXT;

CREATE TABLE web_checkout_identity_proofs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  canonical_phone TEXT NOT NULL,
  intent_type TEXT NOT NULL CHECK (intent_type IN ('checkout', 'group_deal_join')),
  subject_id TEXT NOT NULL,
  intent_digest TEXT NOT NULL,
  browser_verifier_hash TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  verified_at TEXT,
  consumed_at TEXT
);
-- Retention is expiry-based (see PLATFORM_IDENTITY_DATA_CLASSIFICATION); this index serves the purge.
CREATE INDEX idx_web_checkout_identity_proofs_expiry ON web_checkout_identity_proofs(expires_at);

CREATE TABLE homes_staff_authorizations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  participant_id TEXT NOT NULL REFERENCES homes_participants(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  homes_session_id TEXT NOT NULL REFERENCES homes_mobile_sessions(id) ON DELETE CASCADE,
  admin_session_id TEXT REFERENCES admin_sessions(id) ON DELETE CASCADE,
  verifier_hash TEXT NOT NULL,
  credential_hash TEXT UNIQUE,
  expires_at TEXT NOT NULL,
  approved_at TEXT,
  redeemed_at TEXT,
  revoked_at TEXT
);
CREATE INDEX idx_homes_staff_authorizations_subject ON homes_staff_authorizations(tenant_id, participant_id);
CREATE INDEX idx_homes_staff_authorizations_expiry ON homes_staff_authorizations(expires_at);
-- neo:dialect=end
