-- neo:dialect=postgres
CREATE TABLE item_interest_challenges (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose = 'item_interest'),
  -- NULL for a number with no eligible account. The row still counts, so both answer the same way.
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  phone_proof TEXT NOT NULL,
  code_proof TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX item_interest_challenges_phone ON item_interest_challenges(phone_proof, created_at);
CREATE INDEX item_interest_challenges_user ON item_interest_challenges(user_id);
CREATE INDEX item_interest_challenges_expiry ON item_interest_challenges(expires_at);

CREATE TABLE item_interest_sessions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose = 'item_interest'),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  canonical_phone TEXT NOT NULL,
  token_digest TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX item_interest_sessions_user ON item_interest_sessions(user_id);
CREATE INDEX item_interest_sessions_expiry ON item_interest_sessions(expires_at);

-- A changed number or account state ends web access for good; a restored account signs in again.
CREATE FUNCTION revoke_item_interest_access() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  UPDATE item_interest_sessions SET revoked_at = clock_timestamp() WHERE user_id = OLD.id AND revoked_at IS NULL;
  DELETE FROM item_interest_challenges WHERE user_id = OLD.id;
  RETURN NEW;
END $$;
CREATE TRIGGER revoke_item_interest_access AFTER UPDATE OF phone_number, identity_state ON users
FOR EACH ROW WHEN (NEW.phone_number IS DISTINCT FROM OLD.phone_number OR NEW.identity_state IS DISTINCT FROM OLD.identity_state)
EXECUTE FUNCTION revoke_item_interest_access();

CREATE TABLE item_interests (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
  buyer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reference TEXT NOT NULL REFERENCES neo_personal_items(reference) ON DELETE CASCADE,
  listing_version INTEGER NOT NULL, revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 5),
  state TEXT NOT NULL CHECK (state IN ('pending','accepted','closed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), expires_at TIMESTAMPTZ NOT NULL,
  closed_at TIMESTAMPTZ, CHECK (buyer_id <> owner_id),
  UNIQUE (tenant_id, buyer_id, reference, listing_version)
);
CREATE UNIQUE INDEX item_interest_open ON item_interests(tenant_id,buyer_id,reference) WHERE state <> 'closed';
CREATE INDEX item_interest_owner ON item_interests(owner_id);
CREATE INDEX item_interest_buyer ON item_interests(buyer_id,created_at);
CREATE TABLE item_proposals (
  exchange_id TEXT NOT NULL REFERENCES item_interests(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL, sender_id TEXT NOT NULL REFERENCES users(id), recipient_id TEXT NOT NULL REFERENCES users(id),
  amount_kobo BIGINT CHECK (amount_kobo BETWEEN 1 AND 9007199254740991),
  decision TEXT NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending','accepted','superseded','declined')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), decided_at TIMESTAMPTZ,
  PRIMARY KEY(exchange_id,revision), CHECK(sender_id <> recipient_id)
);
CREATE TABLE item_blocks (
  tenant_id TEXT NOT NULL, blocker_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id TEXT NOT NULL DEFAULT gen_random_uuid()::text UNIQUE,
  PRIMARY KEY(tenant_id, blocker_id, blocked_id), CHECK(blocker_id <> blocked_id)
);
CREATE TABLE item_reports (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, reporter_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  subject_id TEXT REFERENCES users(id) ON DELETE SET NULL, exchange_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK(reason IN ('fraud','abuse','misleading','unsafe')),
  evidence_id TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  resolved_at TIMESTAMPTZ, legal_hold BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX item_reports_open ON item_reports(tenant_id,created_at) WHERE resolved_at IS NULL;
CREATE TABLE item_outcomes (
  exchange_id TEXT NOT NULL REFERENCES item_interests(id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL REFERENCES users(id), revision INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('bought','sold','no_deal')),
  PRIMARY KEY(exchange_id,actor_id)
);
CREATE INDEX item_interests_expiry ON item_interests(expires_at);
-- neo:dialect=end
