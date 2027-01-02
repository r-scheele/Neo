-- neo:dialect=postgres
-- Homes erasure for numbers outside Nigeria. 173 and 174 named a number by its last 10 digits,
-- which crashed erasure for many foreign numbers and, for others, matched a Nigerian user's number.
-- A +234 number is still named by those 10 digits; any other number is named by its whole
-- "+<country code><number>". Every function below is otherwise the 173 or 174 definition.
CREATE FUNCTION homes_privacy_phone_key(phone TEXT) RETURNS TEXT
LANGUAGE SQL IMMUTABLE STRICT PARALLEL SAFE SET search_path FROM CURRENT AS $$
  SELECT CASE WHEN key LIKE '+234%' THEN right(key, 10) ELSE key END
  FROM (SELECT canonical_participant_phone_key(phone) AS key) AS canonical;
$$;

CREATE OR REPLACE FUNCTION homes_privacy_phone_pattern(phone_digits TEXT) RETURNS TEXT
LANGUAGE SQL IMMUTABLE STRICT PARALLEL SAFE AS $$
  WITH parts AS (
    SELECT '(?:[\s\u00a0\u00ad\u061c\u2007\u2009\u200b-\u200f\u202a-\u202f\u2060\u2066-\u2069\ufeff\u2010-\u2015\u2212\uff0d.,/()_:;|-]|\\[nrtbf/]|%20){0,3}' AS sep,
           '[0-9\uff10-\uff19\u0660-\u0669\u06f0-\u06f9]' AS any_digit,
           homes_privacy_digit_class('0') AS zero
  )
  SELECT '(?<!' || any_digit || ')'
      || CASE WHEN left(phone_digits, 1) = '+'
        THEN '(?:(?:[+\uff0b]|' || zero || zero || ')' || sep || ')?'
        ELSE '(?:(?:(?:[+\uff0b]|' || zero || zero || ')' || sep || ')?'
          || homes_privacy_digit_class('2') || homes_privacy_digit_class('3') || homes_privacy_digit_class('4') || sep
          || '(?:\(?' || zero || '\)?' || sep || ')?|\(?' || zero || '\)?' || sep || ')?'
        END
      || (SELECT string_agg(homes_privacy_digit_class(digit),
            -- Another country's number may be written with "(0)" after its country code.
            sep || CASE WHEN left(phone_digits, 1) = '+' THEN '(?:\(' || zero || '\)' || sep || ')?' ELSE '' END ORDER BY position)
          FROM unnest(regexp_split_to_array(ltrim(phone_digits, '+'), '')) WITH ORDINALITY AS split(digit, position))
      || '(?!' || any_digit || ')'
  FROM parts;
$$;

CREATE OR REPLACE FUNCTION homes_privacy_subject_ids(p_tenant TEXT, p_participant TEXT, p_digits TEXT) RETURNS TEXT[]
LANGUAGE SQL STABLE AS $$
  SELECT array_agg(DISTINCT subject.id ORDER BY subject.id) FROM (
    SELECT p_participant AS id
    UNION ALL SELECT id FROM homes_inspection_agents WHERE tenant_id = p_tenant AND participant_id = p_participant
    UNION ALL SELECT id FROM homes_listings WHERE tenant_id = p_tenant AND owner_participant_id = p_participant
    UNION ALL SELECT id FROM homes_inspection_requests WHERE tenant_id = p_tenant AND requester_participant_id = p_participant
    UNION ALL SELECT request.id FROM homes_inspection_requests request
      JOIN homes_inspection_agents agent ON agent.id = request.agent_id AND agent.tenant_id = request.tenant_id
      WHERE request.tenant_id = p_tenant AND agent.participant_id = p_participant
    UNION ALL SELECT id FROM homes_approved_testers
      WHERE tenant_id = p_tenant AND homes_privacy_phone_key(phone_number) = p_digits
  ) subject;
$$;

CREATE OR REPLACE FUNCTION homes_privacy_names_held_number(p_tenant TEXT, p_report TEXT, p_value TEXT) RETURNS BOOLEAN
LANGUAGE SQL STABLE PARALLEL SAFE AS $$
  SELECT EXISTS (SELECT 1 FROM homes_privacy_erasure_holds hold
    WHERE hold.tenant_id = p_tenant AND hold.report_id = p_report AND hold.status = 'active'
      AND canonical_participant_phone_key(hold.retained_phone) IS NOT NULL
      AND p_value ~ homes_privacy_phone_pattern(homes_privacy_phone_key(hold.retained_phone)));
$$;

CREATE OR REPLACE FUNCTION homes_privacy_cut_held_numbers(p_tenant TEXT, p_value TEXT) RETURNS TEXT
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
  IF length(digits) < 8 THEN RETURN p_value; END IF;
  FOR national IN
    SELECT DISTINCT held.national FROM (
      SELECT homes_privacy_phone_key(hold.retained_phone) AS national FROM homes_privacy_erasure_holds hold
      WHERE hold.tenant_id = p_tenant AND hold.status = 'active' AND hold.retained_phone IS NOT NULL
    ) AS held
    WHERE held.national IS NOT NULL AND strpos(digits, ltrim(held.national, '+')) > 0 ORDER BY 1
  LOOP
    result := homes_privacy_cut_number(result, homes_privacy_phone_pattern(national));
  END LOOP;
  RETURN result;
END
$fn$;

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
  IF digits !~ '^([789][0-9]{9}|\+[1-9][0-9]{1,14})$' OR old_row ->> 'tenant_id' IS DISTINCT FROM scope_tenant THEN RETURN FALSE; END IF;
  -- The digits must be the erased participant's own number, read from its row.
  IF NOT EXISTS (SELECT 1 FROM homes_participants WHERE id = scope_participant AND tenant_id = scope_tenant
      AND erased_at IS NOT NULL AND user_id IS NULL
      AND homes_privacy_phone_key(canonical_phone) = digits) THEN RETURN FALSE; END IF;
  IF NOT (
    (request_ref LIKE 'homes:%' AND EXISTS (SELECT 1 FROM homes_privacy_requests WHERE id = substr(request_ref, 7)
      AND tenant_id = scope_tenant AND participant_id = scope_participant AND request_type = 'homes_information_deletion'))
    OR (request_ref LIKE 'canonical:%' AND EXISTS (SELECT 1 FROM privacy_requests WHERE id = substr(request_ref, 11)
      AND request_type = 'deletion' AND status <> 'rejected'
      AND homes_privacy_phone_key(phone_number) = digits))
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

CREATE OR REPLACE FUNCTION homes_privacy_redact_participant_history(p_tenant TEXT, p_participant TEXT, p_phone TEXT, p_request_ref TEXT)
RETURNS JSONB LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE
  digits TEXT := homes_privacy_phone_key(p_phone);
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
  IF digits IS NULL OR digits !~ '^([789][0-9]{9}|\+[1-9][0-9]{1,14})$' THEN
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

-- Redefining a function drops the search_path pin 173 and 174 put on it.
DO $$
DECLARE routine TEXT;
BEGIN
  FOREACH routine IN ARRAY ARRAY[
    'homes_privacy_phone_key(text)',
    'homes_privacy_phone_pattern(text)',
    'homes_privacy_subject_ids(text, text, text)',
    'homes_privacy_names_held_number(text, text, text)',
    'homes_privacy_cut_held_numbers(text, text)',
    'homes_privacy_erasure_update_allowed(text, jsonb, jsonb)',
    'homes_privacy_redact_participant_history(text, text, text, text)'
  ] LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = %I, pg_temp', routine, current_schema());
  END LOOP;
END
$$;
-- neo:dialect=end
