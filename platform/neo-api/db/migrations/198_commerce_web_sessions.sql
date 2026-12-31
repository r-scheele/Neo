-- neo:dialect=postgres
-- Web sign-in for a Commerce participant who has no shop and no Homes record (ENG-PLAN-0975 Phase A).
CREATE TABLE commerce_web_challenges (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose = 'personal_item_owner'),
  -- NULL for a number with no eligible account. The row still counts, so both answer the same way.
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  phone_proof TEXT NOT NULL,
  code_proof TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX commerce_web_challenges_phone ON commerce_web_challenges(phone_proof, created_at);
CREATE INDEX commerce_web_challenges_user ON commerce_web_challenges(user_id);
CREATE INDEX commerce_web_challenges_expiry ON commerce_web_challenges(expires_at);

CREATE TABLE commerce_web_sessions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose = 'personal_item_owner'),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  canonical_phone TEXT NOT NULL,
  token_digest TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX commerce_web_sessions_user ON commerce_web_sessions(user_id);
CREATE INDEX commerce_web_sessions_expiry ON commerce_web_sessions(expires_at);

-- A changed number or account state ends web access for good; a restored account signs in again.
CREATE FUNCTION revoke_commerce_web_access() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  UPDATE commerce_web_sessions SET revoked_at = clock_timestamp() WHERE user_id = OLD.id AND revoked_at IS NULL;
  DELETE FROM commerce_web_challenges WHERE user_id = OLD.id;
  RETURN NEW;
END $$;
CREATE TRIGGER revoke_commerce_web_access AFTER UPDATE OF phone_number, identity_state ON users
FOR EACH ROW WHEN (NEW.phone_number IS DISTINCT FROM OLD.phone_number OR NEW.identity_state IS DISTINCT FROM OLD.identity_state)
EXECUTE FUNCTION revoke_commerce_web_access();
-- neo:dialect=end
