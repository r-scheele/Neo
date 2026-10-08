-- neo:dialect=postgres
ALTER TABLE homes_search_subscriptions DROP CONSTRAINT homes_search_subscriptions_status_check;
ALTER TABLE homes_search_subscriptions ADD CONSTRAINT homes_search_subscriptions_status_check CHECK (status IN ('draft','active','paused','expired','deleted','completed'));
-- neo:dialect=end
CREATE TABLE homes_shortlist (
 tenant_id TEXT NOT NULL, participant_id TEXT NOT NULL REFERENCES homes_participants(id), match_id TEXT NOT NULL REFERENCES homes_matches(id), saved BOOLEAN NOT NULL DEFAULT TRUE, note TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL, PRIMARY KEY (tenant_id, participant_id, match_id)
);
CREATE TABLE homes_operations_tasks (
 id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, participant_id TEXT NOT NULL REFERENCES homes_participants(id), match_id TEXT REFERENCES homes_matches(id), kind TEXT NOT NULL CHECK (kind IN ('support','question','visit','sourcing')), status TEXT NOT NULL CHECK (status IN ('waiting','claimed','resolved','cancelled')), owner_user_id TEXT REFERENCES users(id), context_json TEXT NOT NULL, question TEXT NOT NULL, reply TEXT NOT NULL DEFAULT '', version INTEGER NOT NULL DEFAULT 1, source_event_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(tenant_id, participant_id, source_event_id)
);
CREATE TABLE homes_self_visits (
 id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, participant_id TEXT NOT NULL REFERENCES homes_participants(id), match_id TEXT NOT NULL REFERENCES homes_matches(id), status TEXT NOT NULL CHECK (status IN ('requested','proposed','confirmed','attended','no_show','cancelled')), version INTEGER NOT NULL DEFAULT 1, slot_at TEXT, access_evidence TEXT NOT NULL DEFAULT '', outcome TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX homes_one_open_visit ON homes_self_visits(tenant_id,participant_id,match_id) WHERE status IN ('requested','proposed','confirmed');
CREATE TABLE homes_journey_events (
 id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, participant_id TEXT NOT NULL REFERENCES homes_participants(id), subject_id TEXT NOT NULL, actor_id TEXT NOT NULL, event_type TEXT NOT NULL, source_event_id TEXT NOT NULL, metadata_json TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(tenant_id,subject_id,event_type,source_event_id)
);
-- neo:dialect=postgres
CREATE FUNCTION reject_homes_journey_event_mutation() RETURNS TRIGGER AS $$ BEGIN RAISE EXCEPTION 'Homes journey events are immutable.'; END; $$ LANGUAGE plpgsql;
CREATE TRIGGER homes_journey_events_no_update BEFORE UPDATE OR DELETE ON homes_journey_events FOR EACH ROW EXECUTE FUNCTION reject_homes_journey_event_mutation();
-- neo:dialect=end
CREATE TABLE homes_visit_reminders (
 id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, participant_id TEXT NOT NULL REFERENCES homes_participants(id), visit_id TEXT NOT NULL REFERENCES homes_self_visits(id), visit_version INTEGER NOT NULL, due_at TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('waiting','completed','cancelled')), route_id TEXT NOT NULL, completed_by TEXT REFERENCES users(id), updated_at TEXT NOT NULL, UNIQUE(tenant_id,visit_id,visit_version)
);
ALTER TABLE homes_search_subscriptions ADD COLUMN hard_requirements TEXT;
ALTER TABLE homes_search_subscriptions ADD COLUMN preferences TEXT;
ALTER TABLE homes_self_visits ADD COLUMN charges_text TEXT NOT NULL DEFAULT 'Unknown. Confirm any visit charges before spending.';
ALTER TABLE homes_self_visits ADD COLUMN meeting_details TEXT NOT NULL DEFAULT '';
ALTER TABLE homes_self_visits ADD COLUMN meeting_authorized BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE homes_renter_context (tenant_id TEXT NOT NULL,participant_id TEXT NOT NULL REFERENCES homes_participants(id),selected_match_id TEXT REFERENCES homes_matches(id),pending_kind TEXT,pending_visit_id TEXT REFERENCES homes_self_visits(id),updated_at TEXT NOT NULL,PRIMARY KEY(tenant_id,participant_id));
ALTER TABLE homes_listings ADD COLUMN matched_media_permission BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE homes_self_visits ADD COLUMN preferred_slots TEXT NOT NULL DEFAULT '';
