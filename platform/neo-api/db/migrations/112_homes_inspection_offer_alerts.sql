-- Reserved by Thread 1 after 111 entered isolated local verification.
ALTER TABLE homes_mobile_notification_preferences DROP CONSTRAINT homes_mobile_notification_preferences_kind_check;
ALTER TABLE homes_mobile_notification_preferences ADD CONSTRAINT homes_mobile_notification_preferences_kind_check
  CHECK (kind IN ('match_alert','interest_request','connection_update','inspection_opportunity'));
ALTER TABLE homes_mobile_notifications DROP CONSTRAINT homes_mobile_notifications_kind_check;
ALTER TABLE homes_mobile_notifications ADD CONSTRAINT homes_mobile_notifications_kind_check
  CHECK (kind IN ('match_alert','interest_request','connection_update','inspection_opportunity'));

-- neo:dialect=postgres
CREATE FUNCTION protect_homes_inspection_offer() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Inspection offer history cannot be deleted.'; END IF;
  IF (to_jsonb(NEW)-'status') IS DISTINCT FROM (to_jsonb(OLD)-'status') THEN
    RAISE EXCEPTION 'Inspection offer terms are immutable; submit a new version.';
  END IF;
  IF OLD.status<>'submitted' OR NEW.status NOT IN ('revised','withdrawn','selected','not_selected') THEN
    RAISE EXCEPTION 'Invalid inspection offer status transition.';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER homes_inspection_offer_immutable BEFORE UPDATE OR DELETE ON homes_inspection_offers
  FOR EACH ROW EXECUTE FUNCTION protect_homes_inspection_offer();

CREATE FUNCTION protect_homes_inspection_bank_event() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Inspection bank audit events are immutable.';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER homes_inspection_bank_event_immutable BEFORE UPDATE OR DELETE ON homes_inspection_bank_events
  FOR EACH ROW EXECUTE FUNCTION protect_homes_inspection_bank_event();
-- neo:dialect=end
