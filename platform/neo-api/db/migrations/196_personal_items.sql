-- neo:dialect=postgres
CREATE TABLE neo_personal_items (
  reference TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  state TEXT NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','published','paused','sold','withdrawn')),
  facts JSONB NOT NULL,
  expires_at TIMESTAMPTZ,
  web_facts JSONB,
  review JSONB,
  review_until TIMESTAMPTZ,
  CHECK ((state = 'draft') = (expires_at IS NULL)),
  CHECK ((state = 'draft') = (web_facts IS NULL)),
  CHECK ((review IS NULL) = (review_until IS NULL))
);
CREATE INDEX neo_personal_items_owner ON neo_personal_items(participant_id);
CREATE INDEX neo_personal_items_live ON neo_personal_items(expires_at) WHERE state = 'published';

CREATE TABLE neo_personal_item_versions (
  reference TEXT NOT NULL REFERENCES neo_personal_items(reference) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  state TEXT NOT NULL,
  facts JSONB NOT NULL,
  expires_at TIMESTAMPTZ,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (reference, version)
);

CREATE FUNCTION record_personal_item_version() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  INSERT INTO neo_personal_item_versions(reference, version, state, facts, expires_at)
    VALUES (NEW.reference, NEW.version, NEW.state, COALESCE(NEW.web_facts, NEW.facts), NEW.expires_at);
  RETURN NEW;
END $$;
CREATE TRIGGER record_personal_item_version AFTER INSERT OR UPDATE OF version ON neo_personal_items
FOR EACH ROW EXECUTE FUNCTION record_personal_item_version();

-- A suspended owner's outstanding approvals and queued versions must stay invalid after reactivation.
CREATE FUNCTION restrict_personal_items() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF NEW.identity_state = 'erased' THEN
    DELETE FROM neo_personal_items WHERE participant_id = OLD.id;
  ELSIF NEW.identity_state = 'suspended' THEN
    UPDATE neo_personal_items SET review=NULL, review_until=NULL, version=version+1
      WHERE participant_id=OLD.id AND state IN ('draft','paused','published');
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER restrict_personal_items AFTER UPDATE OF identity_state ON users
FOR EACH ROW WHEN (NEW.identity_state IS DISTINCT FROM OLD.identity_state) EXECUTE FUNCTION restrict_personal_items();
-- neo:dialect=end
