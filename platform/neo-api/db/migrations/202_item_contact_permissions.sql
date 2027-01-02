-- neo:dialect=postgres
CREATE TABLE item_contact_proofs (
  id TEXT PRIMARY KEY, exchange_id TEXT NOT NULL, revision INTEGER NOT NULL,
  actor_id TEXT NOT NULL REFERENCES users(id), contact TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL,
  FOREIGN KEY(exchange_id,revision) REFERENCES item_proposals(exchange_id,revision) ON DELETE CASCADE,
  UNIQUE(exchange_id,actor_id)
);
CREATE TABLE item_contact_permissions (
  proof_id TEXT PRIMARY KEY REFERENCES item_contact_proofs(id) ON DELETE CASCADE,
  peer_proof_id TEXT NOT NULL REFERENCES item_contact_proofs(id) ON DELETE CASCADE,
  approved_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), CHECK(proof_id <> peer_proof_id)
);
CREATE FUNCTION end_item_access() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  UPDATE item_interests SET state='closed',closed_at=clock_timestamp()
    WHERE state <> 'closed' AND (buyer_id=OLD.id OR owner_id=OLD.id);
  RETURN NEW;
END $$;
CREATE TRIGGER end_item_access AFTER UPDATE OF phone_number,identity_state ON users
FOR EACH ROW WHEN (NEW.phone_number IS DISTINCT FROM OLD.phone_number OR NEW.identity_state IS DISTINCT FROM OLD.identity_state)
EXECUTE FUNCTION end_item_access();
CREATE FUNCTION clear_closed_contacts() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  DELETE FROM item_contact_proofs WHERE exchange_id=NEW.id;
  RETURN NEW;
END $$;
CREATE TRIGGER clear_closed_contacts AFTER UPDATE OF state ON item_interests
FOR EACH ROW WHEN (NEW.state='closed') EXECUTE FUNCTION clear_closed_contacts();
-- Closing at the transition prevents a later resume from restoring a past grant.
CREATE FUNCTION close_changed_item_exchanges() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  UPDATE item_interests SET state='closed',closed_at=clock_timestamp()
    WHERE reference=OLD.reference AND state<>'closed';
  RETURN NEW;
END $$;
CREATE TRIGGER close_changed_item_exchanges AFTER UPDATE OF state,version,participant_id ON neo_personal_items
FOR EACH ROW WHEN (NEW.state <> 'published' OR NEW.version<>OLD.version OR NEW.participant_id<>OLD.participant_id)
EXECUTE FUNCTION close_changed_item_exchanges();

CREATE FUNCTION close_revoked_item_exchanges() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  UPDATE item_interests i SET state='closed',closed_at=clock_timestamp()
    FROM personal_web_submissions s WHERE s.id=NEW.submission_id AND s.reference=i.reference AND i.state<>'closed';
  RETURN NEW;
END $$;
CREATE TRIGGER close_revoked_item_exchanges AFTER UPDATE OF decision ON personal_web_reviews
FOR EACH ROW WHEN (NEW.decision='revoked' AND OLD.decision<>'revoked')
EXECUTE FUNCTION close_revoked_item_exchanges();

CREATE INDEX item_contact_proofs_expiry ON item_contact_proofs(expires_at);
-- neo:dialect=end
