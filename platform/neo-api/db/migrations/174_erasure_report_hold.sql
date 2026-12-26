-- neo:dialect=postgres
-- 88C of ENG-PLAN-0088 (owner decision 2026-12-21).
--
-- 1. A safety report that was open or in review when its participant asked for erasure, and that
--    the participant filed, is about the participant's listing, or disputes its inspection, is held
--    for staff: its row, evidence, the reported listing's risk signals, verification notes and
--    audit copies stay unchanged until staff close the report or 90 days pass. Everything else of
--    the erasure, immutable history included, still happens at once. Each hold is one row here;
--    only server code reads it and it never reaches a participant projection or a notification.
--    The reported listing's own text is erased on the listing at once, so no counterparty sees it
--    during the hold; when the participant listed it, the hold keeps a staff-only copy.
-- 2. Staff and system text keeps its wording: only the erased number is cut out of it, by
--    homes_privacy_cut_number, the one cut every erasure step and the history allowance use.

CREATE TABLE homes_privacy_erasure_holds (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  -- 'homes:<homes_privacy_requests.id>' or 'canonical:<privacy_requests.id>'.
  authority_ref TEXT NOT NULL CHECK (authority_ref ~ '^(homes|canonical):.+'),
  report_id TEXT NOT NULL REFERENCES homes_listing_reports(id) ON DELETE RESTRICT,
  listing_id TEXT,
  -- The participant's canonical phone at erasure. Release needs it to find the number in rows
  -- other people wrote; release clears it.
  retained_phone TEXT,
  -- The reported listing's registry text (JSON of its redacted columns) when the participant
  -- listed it: shown to staff only, since erasure replaces it on the listing at once. Release clears it.
  held_listing_text TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'released')),
  release_reason TEXT CHECK (release_reason IN ('report_closed', 'expired')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  released_at TEXT,
  FOREIGN KEY (participant_id, tenant_id) REFERENCES homes_participants(id, tenant_id),
  CHECK ((status = 'active' AND release_reason IS NULL AND released_at IS NULL)
    OR (status = 'released' AND release_reason IS NOT NULL AND released_at IS NOT NULL AND retained_phone IS NULL AND held_listing_text IS NULL))
);
CREATE UNIQUE INDEX idx_homes_privacy_erasure_holds_one_active ON homes_privacy_erasure_holds(tenant_id, participant_id, report_id) WHERE status = 'active';
CREATE INDEX idx_homes_privacy_erasure_holds_report ON homes_privacy_erasure_holds(tenant_id, report_id) WHERE status = 'active';
CREATE INDEX idx_homes_privacy_erasure_holds_listing ON homes_privacy_erasure_holds(tenant_id, listing_id) WHERE status = 'active';
CREATE INDEX idx_homes_privacy_erasure_holds_expiry ON homes_privacy_erasure_holds(expires_at) WHERE status = 'active';
-- Released rows hold IDs only and are purged a day after their expiry (the declared retention).
CREATE INDEX idx_homes_privacy_erasure_holds_released ON homes_privacy_erasure_holds(expires_at) WHERE status = 'released';

-- A hold keeps what it holds: only release changes it, once, by clearing the phone and the listing
-- copy and recording why and when it ended. An active hold cannot be deleted, or what it holds
-- would never be erased; a released one (IDs only) can, for the retention purge.
CREATE FUNCTION protect_homes_privacy_erasure_hold() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'released' THEN
      RAISE EXCEPTION 'An active Homes erasure hold cannot be deleted.';
    END IF;
    RETURN OLD;
  END IF;
  IF (to_jsonb(NEW) - ARRAY['retained_phone', 'held_listing_text', 'status', 'release_reason', 'released_at'])
      IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['retained_phone', 'held_listing_text', 'status', 'release_reason', 'released_at']) THEN
    RAISE EXCEPTION 'A Homes erasure hold cannot change what it holds.';
  END IF;
  IF (NEW.retained_phone IS DISTINCT FROM OLD.retained_phone AND NEW.retained_phone IS NOT NULL)
      OR (NEW.held_listing_text IS DISTINCT FROM OLD.held_listing_text AND NEW.held_listing_text IS NOT NULL) THEN
    RAISE EXCEPTION 'A Homes erasure hold phone and listing copy can only be cleared.';
  END IF;
  IF OLD.status = 'released' AND (to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD)) THEN
    RAISE EXCEPTION 'A released Homes erasure hold cannot change.';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (OLD.status = 'active' AND NEW.status = 'released') THEN
    RAISE EXCEPTION 'A Homes erasure hold can only be released.';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER homes_privacy_erasure_hold_guard
  BEFORE UPDATE OR DELETE ON homes_privacy_erasure_holds
  FOR EACH ROW EXECUTE FUNCTION protect_homes_privacy_erasure_hold();

-- The one cut of the erased number out of staff or system text. Every match is cut; if what is
-- left still names the number (a spelling glued to the cut one, which the pattern's lookbehind
-- only sees once its neighbour is gone), the whole value becomes the text placeholder. So the
-- result never matches the pattern, and cutting it again changes nothing. Erasure steps in
-- application code and the immutable-history allowance below both use it.
CREATE FUNCTION homes_privacy_cut_number(value TEXT, pattern TEXT) RETURNS TEXT
LANGUAGE SQL IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT CASE WHEN value !~ pattern THEN value WHEN cut ~ pattern THEN '[erased]' ELSE cut END
  FROM (SELECT regexp_replace(value, pattern, '[number removed]', 'g') AS cut) AS cut_value;
$$;

-- True while an active hold on the report keeps a number the value names. The reporter's own
-- projection of a held report then shows such a value as erasure will leave it, '[erased]': held
-- text is for staff, never for a participant (ENG-PLAN-0088 88C).
CREATE FUNCTION homes_privacy_names_held_number(p_tenant TEXT, p_report TEXT, p_value TEXT) RETURNS BOOLEAN
LANGUAGE SQL STABLE PARALLEL SAFE AS $$
  SELECT EXISTS (SELECT 1 FROM homes_privacy_erasure_holds hold
    WHERE hold.tenant_id = p_tenant AND hold.report_id = p_report AND hold.status = 'active'
      AND canonical_participant_phone_key(hold.retained_phone) IS NOT NULL
      AND p_value ~ homes_privacy_phone_pattern(right(canonical_participant_phone_key(hold.retained_phone), 10)));
$$;

-- Staff and system text written while any hold in the tenant is active, with every held number cut
-- out, whatever the text is about (ENG-PLAN-0088 88C). Callers run it once at each write boundary
-- for staff text. A match of a held number's pattern always holds its 10 national digits in order
-- with only separators between them, and no separator is a digit except the '%20' token, so after
-- '%20' is dropped and the fullwidth, Arabic-Indic and Persian digits are folded to ASCII, those
-- 10 digits appear contiguously in the value's digit string. Only holds whose number does are
-- tried with the pattern, and a value with fewer than 10 recognised digits returns at once.
CREATE FUNCTION homes_privacy_cut_held_numbers(p_tenant TEXT, p_value TEXT) RETURNS TEXT
LANGUAGE plpgsql STABLE PARALLEL SAFE AS $fn$
DECLARE
  result TEXT := p_value;
  digits TEXT;
  national TEXT;
BEGIN
  IF p_value IS NULL OR p_value = '' THEN RETURN p_value; END IF;
  digits := regexp_replace(
    translate(replace(p_value, '%20', ''), '０１２３４５６７８９٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', '012345678901234567890123456789'),
    '[^0-9]', '', 'g');
  IF length(digits) < 10 THEN RETURN p_value; END IF;
  FOR national IN
    SELECT DISTINCT held.national FROM (
      SELECT right(canonical_participant_phone_key(hold.retained_phone), 10) AS national FROM homes_privacy_erasure_holds hold
      WHERE hold.tenant_id = p_tenant AND hold.status = 'active' AND hold.retained_phone IS NOT NULL
    ) AS held
    WHERE held.national IS NOT NULL AND strpos(digits, held.national) > 0 ORDER BY 1
  LOOP
    result := homes_privacy_cut_number(result, homes_privacy_phone_pattern(national));
  END LOOP;
  RETURN result;
END
$fn$;

-- Staff action reasons: the allowance admits, inside the same verified erasure scope as 173, a
-- reason whose only change is the erased number cut out. Every other change stays refused.
CREATE OR REPLACE FUNCTION homes_privacy_erasure_update_allowed(target TEXT, old_row JSONB, new_row JSONB) RETURNS BOOLEAN
LANGUAGE plpgsql STABLE SET search_path FROM CURRENT AS $$
DECLARE
  scope TEXT := current_setting('neo.homes_erasure_scope', true);
  scope_tenant TEXT; scope_participant TEXT; digits TEXT; request_ref TEXT; marker TEXT; pattern TEXT;
  stub CONSTANT TEXT := '{"privacyErased":true}';
  allowed TEXT[]; owned BOOLEAN := FALSE; field TEXT; old_value TEXT; new_value TEXT; changed BOOLEAN := FALSE;
BEGIN
  IF scope IS NULL OR scope = '' THEN RETURN FALSE; END IF;
  scope_tenant := split_part(scope, '|', 1);
  scope_participant := split_part(scope, '|', 2);
  digits := split_part(scope, '|', 3);
  request_ref := split_part(scope, '|', 4);
  marker := 'deleted:participant:' || scope_participant;
  IF digits !~ '^[789][0-9]{9}$' OR old_row ->> 'tenant_id' IS DISTINCT FROM scope_tenant THEN RETURN FALSE; END IF;
  -- The digits must be the erased participant's own number, read from its row.
  IF NOT EXISTS (SELECT 1 FROM homes_participants WHERE id = scope_participant AND tenant_id = scope_tenant
      AND erased_at IS NOT NULL AND user_id IS NULL
      AND right(canonical_participant_phone_key(canonical_phone), 10) = digits) THEN RETURN FALSE; END IF;
  IF NOT (
    (request_ref LIKE 'homes:%' AND EXISTS (SELECT 1 FROM homes_privacy_requests WHERE id = substr(request_ref, 7)
      AND tenant_id = scope_tenant AND participant_id = scope_participant AND request_type = 'homes_information_deletion'))
    OR (request_ref LIKE 'canonical:%' AND EXISTS (SELECT 1 FROM privacy_requests WHERE id = substr(request_ref, 11)
      AND request_type = 'deletion' AND status <> 'rejected'
      AND right(canonical_participant_phone_key(phone_number), 10) = digits))
  ) THEN RETURN FALSE; END IF;
  pattern := homes_privacy_phone_pattern(digits);

  IF target = 'homes_listing_events' THEN
    IF old_row ->> 'owner_participant_id' IS DISTINCT FROM scope_participant THEN RETURN FALSE; END IF;
    allowed := ARRAY['actor_id', 'trace_id', 'metadata_json'];
  ELSIF target IN ('homes_search_events', 'homes_access_events', 'homes_journey_events') THEN
    IF old_row ->> 'participant_id' IS DISTINCT FROM scope_participant THEN RETURN FALSE; END IF;
    allowed := ARRAY['actor_id', 'trace_id', 'metadata_json'];
  ELSIF target = 'homes_connection_events' THEN
    IF NOT homes_privacy_connection_subject_owned(scope_tenant, scope_participant, old_row ->> 'subject_type', old_row ->> 'subject_id') THEN
      RETURN FALSE;
    END IF;
    allowed := ARRAY['actor_id', 'trace_id', 'metadata_json'];
  ELSIF target = 'homes_inspection_offers' THEN
    -- The participant's own offer text, written as its inspection agent: replaced whether or not
    -- it names the number. Another agent's offer on a request the participant made: only a value
    -- that names the number.
    IF EXISTS (SELECT 1 FROM homes_inspection_agents WHERE id = old_row ->> 'agent_id'
        AND tenant_id = scope_tenant AND participant_id = scope_participant) THEN
      owned := TRUE;
    ELSIF NOT EXISTS (SELECT 1 FROM homes_inspection_requests WHERE id = old_row ->> 'request_id'
        AND tenant_id = scope_tenant AND requester_participant_id = scope_participant) THEN
      RETURN FALSE;
    END IF;
    allowed := ARRAY['includes', 'expense_description', 'refund_terms'];
  ELSIF target = 'homes_inspection_mutation_results' THEN
    -- The idempotency cache keeps its key and payload hash, so a retry still conflicts instead
    -- of running again. A result the participant's own action stored, or any actor's result that
    -- names the participant, is replaced by the fixed stub and nothing else.
    RETURN (old_row ->> 'actor_id' = scope_participant
        OR homes_privacy_mentions(old_row ->> 'result_json', pattern, homes_privacy_subject_ids(scope_tenant, scope_participant, digits)))
      AND (old_row - 'result_json') = (new_row - 'result_json')
      AND new_row ->> 'result_json' = stub
      AND old_row ->> 'result_json' IS DISTINCT FROM stub;
  ELSIF target = 'homes_staff_action_events' THEN
    -- A staff action on one of the participant's subjects, or whose metadata names the
    -- participant: the metadata becomes the stub. A reason that names the number keeps its
    -- wording; only the number is cut out. Actor, action, subject and outcome stay.
    IF (old_row - ARRAY['metadata_json', 'reason']) IS DISTINCT FROM (new_row - ARRAY['metadata_json', 'reason']) THEN RETURN FALSE; END IF;
    IF (old_row -> 'metadata_json') IS DISTINCT FROM (new_row -> 'metadata_json') THEN
      IF NOT ((old_row ->> 'subject_id' = ANY(homes_privacy_subject_ids(scope_tenant, scope_participant, digits))
          OR homes_privacy_mentions(old_row ->> 'metadata_json', pattern, homes_privacy_subject_ids(scope_tenant, scope_participant, digits)))
        AND new_row ->> 'metadata_json' = stub
        AND old_row ->> 'metadata_json' IS DISTINCT FROM stub) THEN RETURN FALSE; END IF;
      changed := TRUE;
    END IF;
    IF (old_row -> 'reason') IS DISTINCT FROM (new_row -> 'reason') THEN
      IF old_row ->> 'reason' IS NULL OR old_row ->> 'reason' !~ pattern
        OR new_row ->> 'reason' IS DISTINCT FROM homes_privacy_cut_number(old_row ->> 'reason', pattern) THEN RETURN FALSE; END IF;
      changed := TRUE;
    END IF;
    RETURN changed;
  ELSE
    RETURN FALSE;
  END IF;

  -- History rows: an approved field that names the number (any field of an owned row) is
  -- replaced whole, by the marker for an actor, the stub for JSON and '[erased]' for text.
  FOR field IN SELECT key FROM jsonb_each(old_row) UNION SELECT key FROM jsonb_each(new_row) LOOP
    IF (old_row -> field) IS DISTINCT FROM (new_row -> field) THEN
      IF NOT field = ANY(allowed) THEN RETURN FALSE; END IF;
      old_value := old_row ->> field;
      new_value := new_row ->> field;
      IF old_value IS NULL OR old_value = '' THEN RETURN FALSE; END IF;
      IF NOT owned AND old_value !~ pattern THEN RETURN FALSE; END IF;
      IF new_value IS DISTINCT FROM (CASE WHEN field = 'actor_id' THEN marker WHEN field = 'metadata_json' THEN stub ELSE '[erased]' END) THEN
        RETURN FALSE;
      END IF;
      changed := TRUE;
    END IF;
  END LOOP;
  RETURN changed;
END;
$$;

-- The 173 routine, whose staff history step also cuts the number out of staff reasons.
CREATE OR REPLACE FUNCTION homes_privacy_redact_participant_history(p_tenant TEXT, p_participant TEXT, p_phone TEXT, p_request_ref TEXT)
RETURNS JSONB LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE
  digits TEXT := right(canonical_participant_phone_key(p_phone), 10);
  pattern TEXT;
  subjects TEXT[];
  uuid_subjects TEXT[];
  uuid_heads TEXT[];
  other_subjects TEXT[];
  marker TEXT := 'deleted:participant:' || p_participant;
  stub CONSTANT TEXT := '{"privacyErased":true}';
  counts JSONB := '{}';
  changed INTEGER;
  reasons_changed INTEGER;
BEGIN
  IF digits IS NULL OR digits !~ '^[789][0-9]{9}$' THEN
    RAISE EXCEPTION 'Homes history redaction needs the erased canonical phone.';
  END IF;
  pattern := homes_privacy_phone_pattern(digits);
  subjects := homes_privacy_subject_ids(p_tenant, p_participant, digits);
  -- Split once, so the tenant-wide scans below cost one pass per row, not one per subject.
  uuid_subjects := ARRAY(SELECT lower(id) FROM unnest(subjects) AS subject(id) WHERE id ~* ('^' || homes_privacy_uuid_pattern() || '$'));
  uuid_heads := ARRAY(SELECT DISTINCT left(id, 28) FROM unnest(uuid_subjects) AS subject(id));
  other_subjects := ARRAY(SELECT id FROM unnest(subjects) AS subject(id) WHERE id !~* ('^' || homes_privacy_uuid_pattern() || '$'));
  PERFORM set_config('neo.homes_erasure_scope', concat_ws('|', p_tenant, p_participant, digits, p_request_ref), true);

  UPDATE homes_listing_events SET
    actor_id = CASE WHEN actor_id ~ pattern THEN marker ELSE actor_id END,
    trace_id = CASE WHEN trace_id ~ pattern THEN '[erased]' ELSE trace_id END,
    metadata_json = CASE WHEN metadata_json ~ pattern THEN stub ELSE metadata_json END
  WHERE tenant_id = p_tenant AND owner_participant_id = p_participant
    AND (actor_id ~ pattern OR trace_id ~ pattern OR metadata_json ~ pattern);
  GET DIAGNOSTICS changed = ROW_COUNT; counts := counts || jsonb_build_object('listingEvents', changed);

  UPDATE homes_search_events SET
    actor_id = CASE WHEN actor_id ~ pattern THEN marker ELSE actor_id END,
    trace_id = CASE WHEN trace_id ~ pattern THEN '[erased]' ELSE trace_id END,
    metadata_json = CASE WHEN metadata_json ~ pattern THEN stub ELSE metadata_json END
  WHERE tenant_id = p_tenant AND participant_id = p_participant
    AND (actor_id ~ pattern OR trace_id ~ pattern OR metadata_json ~ pattern);
  GET DIAGNOSTICS changed = ROW_COUNT; counts := counts || jsonb_build_object('searchEvents', changed);

  UPDATE homes_access_events SET
    actor_id = CASE WHEN actor_id ~ pattern THEN marker ELSE actor_id END,
    trace_id = CASE WHEN trace_id ~ pattern THEN '[erased]' ELSE trace_id END,
    metadata_json = CASE WHEN metadata_json ~ pattern THEN stub ELSE metadata_json END
  WHERE tenant_id = p_tenant AND participant_id = p_participant
    AND (actor_id ~ pattern OR trace_id ~ pattern OR metadata_json ~ pattern);
  GET DIAGNOSTICS changed = ROW_COUNT; counts := counts || jsonb_build_object('accessEvents', changed);

  UPDATE homes_journey_events SET
    actor_id = CASE WHEN actor_id ~ pattern THEN marker ELSE actor_id END,
    metadata_json = CASE WHEN metadata_json ~ pattern THEN stub ELSE metadata_json END
  WHERE tenant_id = p_tenant AND participant_id = p_participant AND (actor_id ~ pattern OR metadata_json ~ pattern);
  GET DIAGNOSTICS changed = ROW_COUNT; counts := counts || jsonb_build_object('journeyEvents', changed);

  -- Connection subjects are found through their indexed participant columns first.
  WITH owned(subject_type, subject_id) AS (
    SELECT 'match', id FROM homes_matches WHERE tenant_id = p_tenant AND seeker_participant_id = p_participant
    UNION SELECT 'match', id FROM homes_matches WHERE tenant_id = p_tenant AND lister_participant_id = p_participant
    UNION SELECT 'alert', id FROM homes_match_alerts WHERE tenant_id = p_tenant AND recipient_participant_id = p_participant
    UNION SELECT 'interest', id FROM homes_interests WHERE tenant_id = p_tenant AND seeker_participant_id = p_participant
    UNION SELECT 'consent', id FROM homes_introduction_consents WHERE tenant_id = p_tenant AND participant_id = p_participant
    UNION SELECT 'introduction', id FROM homes_introductions WHERE tenant_id = p_tenant AND seeker_participant_id = p_participant
    UNION SELECT 'introduction', id FROM homes_introductions WHERE tenant_id = p_tenant AND lister_participant_id = p_participant
  )
  UPDATE homes_connection_events event SET
    actor_id = CASE WHEN event.actor_id ~ pattern THEN marker ELSE event.actor_id END,
    trace_id = CASE WHEN event.trace_id ~ pattern THEN '[erased]' ELSE event.trace_id END,
    metadata_json = CASE WHEN event.metadata_json ~ pattern THEN stub ELSE event.metadata_json END
  FROM owned
  WHERE event.tenant_id = p_tenant AND event.subject_type = owned.subject_type AND event.subject_id = owned.subject_id
    AND (event.actor_id ~ pattern OR event.trace_id ~ pattern OR event.metadata_json ~ pattern);
  GET DIAGNOSTICS changed = ROW_COUNT; counts := counts || jsonb_build_object('connectionEvents', changed);

  -- Offer text the participant wrote as an inspection agent.
  UPDATE homes_inspection_offers SET
    includes = CASE WHEN includes IS NULL OR includes = '' THEN includes ELSE '[erased]' END,
    expense_description = CASE WHEN expense_description IS NULL OR expense_description = '' THEN expense_description ELSE '[erased]' END,
    refund_terms = CASE WHEN refund_terms IS NULL OR refund_terms = '' THEN refund_terms ELSE '[erased]' END
  WHERE tenant_id = p_tenant
    AND agent_id IN (SELECT id FROM homes_inspection_agents WHERE tenant_id = p_tenant AND participant_id = p_participant)
    AND (COALESCE(includes, '') NOT IN ('', '[erased]') OR COALESCE(expense_description, '') NOT IN ('', '[erased]')
      OR COALESCE(refund_terms, '') NOT IN ('', '[erased]'));
  GET DIAGNOSTICS changed = ROW_COUNT; counts := counts || jsonb_build_object('inspectionOffers', changed);

  -- Offer text other agents wrote on requests the participant made: only a value naming the number.
  UPDATE homes_inspection_offers SET
    includes = CASE WHEN includes ~ pattern THEN '[erased]' ELSE includes END,
    expense_description = CASE WHEN expense_description ~ pattern THEN '[erased]' ELSE expense_description END,
    refund_terms = CASE WHEN refund_terms ~ pattern THEN '[erased]' ELSE refund_terms END
  WHERE tenant_id = p_tenant
    AND request_id IN (SELECT id FROM homes_inspection_requests WHERE tenant_id = p_tenant AND requester_participant_id = p_participant)
    AND (includes ~ pattern OR expense_description ~ pattern OR refund_terms ~ pattern);
  GET DIAGNOSTICS changed = ROW_COUNT; counts := counts || jsonb_build_object('counterpartyInspectionOffers', changed);

  -- Replayed results of the participant's own inspection actions, and any staff or counterparty
  -- result that names the participant, become the stub; the key and payload hash stay.
  UPDATE homes_inspection_mutation_results SET result_json = stub
  WHERE tenant_id = p_tenant AND result_json IS DISTINCT FROM stub
    AND (actor_id = p_participant OR result_json ~ pattern
      OR CASE WHEN EXISTS (SELECT 1 FROM regexp_matches(result_json, homes_privacy_uuid_head_pattern(), 'gi') AS token(parts) WHERE lower(token.parts[1]) = ANY(uuid_heads))
        THEN EXISTS (WITH matched AS MATERIALIZED (SELECT subject.id FROM unnest(uuid_subjects) AS subject(id)
              JOIN (SELECT DISTINCT lower(token.parts[1]) AS head FROM regexp_matches(result_json, homes_privacy_uuid_head_pattern(), 'gi') AS token(parts)) AS found ON left(subject.id, 28) = found.head),
            folded AS MATERIALIZED (SELECT lower(result_json) AS text)
          SELECT 1 FROM matched, folded WHERE strpos(folded.text, matched.id) > 0)
        ELSE FALSE END
      OR EXISTS (SELECT 1 FROM unnest(other_subjects) AS subject(id) WHERE strpos(result_json, subject.id) > 0));
  GET DIAGNOSTICS changed = ROW_COUNT; counts := counts || jsonb_build_object('inspectionMutationResults', changed);

  -- One pass over the tenant's staff history. A staff action on the participant's subjects, or
  -- whose metadata names it: metadata becomes the stub. A staff reason anywhere in the tenant that
  -- names the number keeps its wording: homes_privacy_cut_number cuts the number out, and what it
  -- returns never matches the pattern, so a repeat changes nothing.
  WITH target AS MATERIALIZED (
    SELECT id,
      COALESCE(metadata_json IS DISTINCT FROM stub AND (subject_id = ANY(subjects) OR metadata_json ~ pattern
          OR CASE WHEN EXISTS (SELECT 1 FROM regexp_matches(metadata_json, homes_privacy_uuid_head_pattern(), 'gi') AS token(parts) WHERE lower(token.parts[1]) = ANY(uuid_heads))
            THEN EXISTS (WITH matched AS MATERIALIZED (SELECT subject.id FROM unnest(uuid_subjects) AS subject(id)
                  JOIN (SELECT DISTINCT lower(token.parts[1]) AS head FROM regexp_matches(metadata_json, homes_privacy_uuid_head_pattern(), 'gi') AS token(parts)) AS found ON left(subject.id, 28) = found.head),
                folded AS MATERIALIZED (SELECT lower(metadata_json) AS text)
              SELECT 1 FROM matched, folded WHERE strpos(folded.text, matched.id) > 0)
            ELSE FALSE END
          OR EXISTS (SELECT 1 FROM unnest(other_subjects) AS subject(id) WHERE strpos(metadata_json, subject.id) > 0)), FALSE) AS stub_metadata,
      COALESCE(reason ~ pattern, FALSE) AS cut_reason
    FROM homes_staff_action_events WHERE tenant_id = p_tenant
  ), updated AS (
    UPDATE homes_staff_action_events event SET
      metadata_json = CASE WHEN target.stub_metadata THEN stub ELSE event.metadata_json END,
      reason = CASE WHEN target.cut_reason THEN homes_privacy_cut_number(event.reason, pattern) ELSE event.reason END
    FROM target WHERE event.id = target.id AND (target.stub_metadata OR target.cut_reason)
    RETURNING target.stub_metadata, target.cut_reason
  )
  SELECT count(*) FILTER (WHERE updated.stub_metadata), count(*) FILTER (WHERE updated.cut_reason) INTO changed, reasons_changed FROM updated;
  counts := counts || jsonb_build_object('staffActionEvents', changed, 'staffActionReasons', reasons_changed);

  PERFORM set_config('neo.homes_erasure_scope', '', true);
  RETURN counts;
END;
$$;
REVOKE ALL ON FUNCTION homes_privacy_redact_participant_history(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;

-- CREATE OR REPLACE resets each function's settings: pin them again to this schema, pg_temp last (see 173).
DO $pin$
DECLARE routine TEXT;
BEGIN
  FOREACH routine IN ARRAY ARRAY[
    'homes_privacy_erasure_update_allowed(TEXT, JSONB, JSONB)',
    'homes_privacy_redact_participant_history(TEXT, TEXT, TEXT, TEXT)',
    'protect_homes_privacy_erasure_hold()',
    'homes_privacy_cut_number(TEXT, TEXT)',
    'homes_privacy_names_held_number(TEXT, TEXT, TEXT)',
    'homes_privacy_cut_held_numbers(TEXT, TEXT)'
  ] LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = %I, pg_temp', routine, current_schema());
  END LOOP;
END
$pin$;
-- neo:dialect=end
