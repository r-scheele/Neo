-- neo:dialect=postgres
CREATE TABLE personal_item_links (
  alias TEXT PRIMARY KEY CHECK (alias ~ '^[0-9a-f]{32}$'),
  tenant_id TEXT NOT NULL,
  reference TEXT NOT NULL REFERENCES personal_web_submissions(reference) ON DELETE CASCADE,
  first_published_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  revoked_at TIMESTAMPTZ,
  allow_status BOOLEAN NOT NULL DEFAULT FALSE,
  sold_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX personal_item_current_link ON personal_item_links(tenant_id, reference) WHERE revoked_at IS NULL;
CREATE INDEX personal_item_link_subject ON personal_item_links(reference);

-- These actions permanently invalidate an issued URL, even if access is later restored.
CREATE FUNCTION close_personal_item_link() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF TG_TABLE_NAME = 'privacy_requests' THEN
    UPDATE personal_item_links SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL
      AND reference IN (SELECT reference FROM personal_web_submissions WHERE user_id=NEW.user_id);
  ELSIF TG_TABLE_NAME = 'personal_web_reviews' THEN
    UPDATE personal_item_links SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL
      AND reference IN (SELECT reference FROM personal_web_submissions WHERE id=NEW.submission_id);
  ELSIF NEW.state='sold' THEN
    UPDATE personal_item_links SET sold_at=clock_timestamp() WHERE reference=NEW.reference AND revoked_at IS NULL AND sold_at IS NULL;
  ELSE
    UPDATE personal_item_links SET revoked_at=clock_timestamp() WHERE reference=NEW.reference AND revoked_at IS NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER close_personal_link AFTER UPDATE OF state ON neo_personal_items
  FOR EACH ROW WHEN (NEW.state IN ('withdrawn','sold')) EXECUTE FUNCTION close_personal_item_link();
CREATE TRIGGER revoke_personal_link AFTER UPDATE OF decision ON personal_web_reviews
  FOR EACH ROW WHEN (NEW.decision='revoked') EXECUTE FUNCTION close_personal_item_link();
CREATE TRIGGER erase_personal_links AFTER INSERT OR UPDATE OF status ON privacy_requests
  FOR EACH ROW WHEN (NEW.request_type='deletion' AND NEW.status IN ('pending','in_review','fulfilment_blocked'))
  EXECUTE FUNCTION close_personal_item_link();
-- neo:dialect=end
