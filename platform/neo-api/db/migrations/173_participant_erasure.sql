-- neo:dialect=postgres
-- 88B of ENG-PLAN-0088. Apply with identity, auth, privacy and Homes writers paused
-- and drained, under a lock_timeout (docs/RUNBOOK.md, "Canonical participant cutover").

-- Commerce privacy fulfilment may have erased users after 172 ran. Idempotent.
UPDATE users SET identity_state = 'erased'
WHERE phone_number LIKE 'deleted:%' AND identity_state <> 'erased';

-- 172 created expression indexes that have no statistics until ANALYZE. Without them the
-- backfill's claim counts are estimated at one row and planned as nested loops (n x m).
ANALYZE users, homes_participants, chat_sessions, privacy_requests, pending_actions, inbox_events;

-- A staff authorization's tenant must be its participant's tenant.
ALTER TABLE homes_participants ADD CONSTRAINT homes_participants_id_tenant UNIQUE (id, tenant_id);
ALTER TABLE homes_staff_authorizations
  ADD CONSTRAINT homes_staff_authorizations_participant_tenant
  FOREIGN KEY (participant_id, tenant_id) REFERENCES homes_participants(id, tenant_id);

-- Coordinate legacy duplicate open requests by stored owner. The oldest request by
-- (requested_at, id) coordinates; the others keep their IDs, references, scope and work.
WITH ranked AS (
  SELECT id, first_value(id) OVER (PARTITION BY user_id, request_type ORDER BY requested_at, id) AS coordinator
  FROM privacy_requests
  WHERE status IN ('pending', 'in_review', 'fulfilment_blocked') AND coordinated_by_request_id IS NULL
), linked AS (
  UPDATE privacy_requests request SET coordinated_by_request_id = ranked.coordinator
  FROM ranked WHERE request.id = ranked.id AND ranked.id <> ranked.coordinator
  RETURNING request.id, request.coordinated_by_request_id
)
INSERT INTO audit_logs (id, actor_type, actor_id, action, entity_type, entity_id, before_snapshot, after_snapshot, ip_address, created_at)
SELECT gen_random_uuid()::text, 'system', 'migration:173', 'privacy_request.coordinated', 'privacy_request', linked.id,
  '{"coordinatedByRequestId":null}', json_build_object('coordinatedByRequestId', linked.coordinated_by_request_id)::text,
  NULL, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
FROM linked;

-- One level of coordination and no cycles. The 172 composite FK already pins owner and type.
CREATE FUNCTION check_privacy_request_coordination() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.coordinated_by_request_id IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM privacy_requests WHERE id = NEW.coordinated_by_request_id AND coordinated_by_request_id IS NOT NULL) THEN
      RAISE EXCEPTION 'A privacy request can only be coordinated by an uncoordinated request.';
    END IF;
    IF EXISTS (SELECT 1 FROM privacy_requests WHERE coordinated_by_request_id = NEW.id) THEN
      RAISE EXCEPTION 'A coordinating privacy request cannot itself be coordinated.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER privacy_request_coordination_depth
  BEFORE INSERT OR UPDATE OF coordinated_by_request_id ON privacy_requests
  FOR EACH ROW EXECUTE FUNCTION check_privacy_request_coordination();

-- The phone-keyed index from 029/069 stays until every writer coordinates by owner.
CREATE UNIQUE INDEX idx_privacy_requests_one_open_per_owner ON privacy_requests(user_id, request_type)
  WHERE status IN ('pending', 'in_review', 'fulfilment_blocked') AND coordinated_by_request_id IS NULL;

-- Establish scope only where one completed confirmation points at exactly this request and
-- its chat session and signed inbox origin agree on owner, tenant, domain and route.
-- Each inbox payload is parsed once and joined on plain columns. CTE row estimates are poor,
-- and a nested loop here is confirmations x inbox rows, so this statement alone hash-joins.
SET LOCAL enable_nestloop = off;
WITH confirmations AS MATERIALIZED (
  SELECT request.id AS request_id, action.tenant_id, action.domain, action.confirmation_event_id,
         canonical_participant_phone_key(chat.phone_number) AS phone_key
  FROM privacy_requests request
  JOIN pending_actions action ON action.action_type = 'request_privacy_deletion' AND action.status = 'completed'
    AND action.actor_user_id = request.user_id
    AND action.result_entity_ids_json IS NOT NULL
    AND action.result_entity_ids_json::jsonb ->> 'privacyRequestId' = request.id
  JOIN chat_sessions chat ON chat.id = action.chat_session_id AND chat.user_id = request.user_id
  WHERE request.scope_review_required
), origins AS MATERIALIZED (
  SELECT origin.id, origin.tenant_id, origin.domain,
         parsed.payload ->> 'providerMessageId' AS message_id,
         parsed.payload #>> '{channelRoute,tenantId}' AS route_tenant,
         parsed.payload #>> '{channelRoute,domain}' AS route_domain,
         parsed.payload #>> '{channelRoute,routeId}' AS route_id,
         canonical_participant_phone_key(parsed.payload ->> 'fromPhoneNumber') AS phone_key
  FROM inbox_events origin CROSS JOIN LATERAL (SELECT origin.payload_json::jsonb AS payload) parsed
  WHERE origin.event_type = 'whatsapp_message' AND EXISTS (SELECT 1 FROM confirmations)
), proof AS (
  SELECT confirmation.request_id, confirmation.tenant_id, confirmation.domain, origin.route_id, origin.id AS origin_id,
         count(*) OVER (PARTITION BY confirmation.request_id) AS proofs
  FROM confirmations confirmation
  JOIN origins origin ON origin.message_id = confirmation.confirmation_event_id
    AND origin.tenant_id = confirmation.tenant_id AND origin.domain = confirmation.domain
    AND origin.route_tenant = confirmation.tenant_id AND origin.route_domain = confirmation.domain
    AND origin.phone_key = confirmation.phone_key
)
UPDATE privacy_requests request
SET tenant_id = proof.tenant_id, domain = proof.domain, route_id = proof.route_id,
    verified_origin_id = proof.origin_id, scope_review_required = FALSE
FROM proof
WHERE request.id = proof.request_id AND proof.proofs = 1 AND COALESCE(proof.route_id, '') <> '';
RESET enable_nestloop;

-- Restricted Homes erasure redaction. The triggers stay enabled. An UPDATE passes only inside
-- homes_privacy_redact_participant_history, inside the erasure transaction: the participant is
-- already erased and unlinked but still holds the number being redacted (the marker replaces it
-- right after), the deletion request belongs to that participant or that number, the row is
-- attributable to that participant, and the change is the deterministic replacement of the
-- approved fields. Ordinary UPDATE and DELETE keep failing, and once the marker is in place no
-- scope can name the number again.
--
-- Role model: the application connects as the single role that owns this schema, so a REVOKE
-- cannot keep it from calling the routine (the owner always may) and the routine is
-- deliberately not SECURITY DEFINER. The REVOKE below only keeps other roles out. What makes a
-- call outside erasure harmless is the state check above, not a grant: before erasure the
-- participant is not erased, and after it the number is gone, so every UPDATE is refused.
-- One digit in ASCII, fullwidth, Arabic-Indic or extended Arabic-Indic form.
CREATE FUNCTION homes_privacy_digit_class(digit TEXT) RETURNS TEXT
LANGUAGE SQL IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT '[' || digit || chr(65296 + digit::int) || chr(1632 + digit::int) || chr(1776 + digit::int) || ']';
$$;

-- The written forms of the 10-digit national number that redaction recognises:
-- * prefix +234, 00234, 234, 0, (0), +234 (0) or none (fullwidth plus too);
-- * up to three separators between any two digits, from: whitespace (space, tab, line breaks),
--   no-break, narrow no-break, figure and thin spaces, zero-width space and joiner, the hyphen
--   and dash family (U+2010-U+2015), and . / ( ) _ -;
-- * every digit in ASCII, fullwidth, Arabic-Indic or extended Arabic-Indic form.
-- Not recognised: numbers spelled in words, or digits split by other characters. The digit
-- guards on both sides leave a longer run of adjacent digits untouched; a run joined to the
-- number by a separator is redacted too (over-redaction, never under). Every quantifier is
-- bounded, so matching stays linear in the input.
CREATE FUNCTION homes_privacy_phone_pattern(phone_digits TEXT) RETURNS TEXT
LANGUAGE SQL IMMUTABLE STRICT PARALLEL SAFE AS $$
  WITH parts AS (
    SELECT '[\s\u00a0\u2007\u2009\u202f\u200b\u2060\ufeff\u2010-\u2015./()_-]{0,3}' AS sep,
           '[0-9\uff10-\uff19\u0660-\u0669\u06f0-\u06f9]' AS any_digit,
           homes_privacy_digit_class('0') AS zero
  )
  SELECT '(?<!' || any_digit || ')(?:(?:(?:[+\uff0b]|' || zero || zero || ')' || sep || ')?'
      || homes_privacy_digit_class('2') || homes_privacy_digit_class('3') || homes_privacy_digit_class('4') || sep
      || '(?:\(?' || zero || '\)?' || sep || ')?|\(?' || zero || '\)?' || sep || ')?'
      || (SELECT string_agg(homes_privacy_digit_class(digit), sep ORDER BY position)
          FROM unnest(regexp_split_to_array(phone_digits, '')) WITH ORDINALITY AS split(digit, position))
      || '(?!' || any_digit || ')'
  FROM parts;
$$;

CREATE FUNCTION homes_privacy_redact_text(value TEXT, phone_digits TEXT) RETURNS TEXT
LANGUAGE SQL IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT regexp_replace(value, homes_privacy_phone_pattern(phone_digits), '[erased]', 'g');
$$;

-- JSON stays valid JSON: strings and keys are redacted as text, and a number that is the
-- phone number becomes the string "[erased]". Text that is not JSON is redacted as text.
CREATE FUNCTION homes_privacy_redact_jsonb(value JSONB, phone_digits TEXT) RETURNS JSONB
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
BEGIN
  CASE jsonb_typeof(value)
    WHEN 'object' THEN
      RETURN COALESCE((SELECT jsonb_object_agg(homes_privacy_redact_text(item.key, phone_digits), homes_privacy_redact_jsonb(item.value, phone_digits))
        FROM jsonb_each(value) AS item), '{}'::jsonb);
    WHEN 'array' THEN
      RETURN COALESCE((SELECT jsonb_agg(homes_privacy_redact_jsonb(item.value, phone_digits) ORDER BY item.position)
        FROM jsonb_array_elements(value) WITH ORDINALITY AS item(value, position)), '[]'::jsonb);
    WHEN 'string' THEN
      RETURN to_jsonb(homes_privacy_redact_text(value #>> '{}', phone_digits));
    WHEN 'number' THEN
      IF homes_privacy_redact_text(value::text, phone_digits) <> value::text THEN RETURN to_jsonb('[erased]'::text); END IF;
      RETURN value;
    ELSE
      RETURN value;
  END CASE;
END;
$$;

CREATE FUNCTION homes_privacy_redact_json(value TEXT, phone_digits TEXT) RETURNS TEXT
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
DECLARE parsed JSONB;
BEGIN
  IF homes_privacy_redact_text(value, phone_digits) = value THEN RETURN value; END IF;
  BEGIN
    parsed := value::jsonb;
  EXCEPTION WHEN others THEN
    RETURN homes_privacy_redact_text(value, phone_digits);
  END;
  RETURN homes_privacy_redact_jsonb(parsed, phone_digits)::text;
END;
$$;

CREATE FUNCTION homes_privacy_connection_subject_owned(p_tenant TEXT, p_participant TEXT, p_type TEXT, p_id TEXT) RETURNS BOOLEAN
LANGUAGE SQL STABLE SET search_path FROM CURRENT AS $$
  SELECT CASE p_type
    WHEN 'match' THEN EXISTS (SELECT 1 FROM homes_matches WHERE id = p_id AND tenant_id = p_tenant
      AND p_participant IN (seeker_participant_id, lister_participant_id))
    WHEN 'alert' THEN EXISTS (SELECT 1 FROM homes_match_alerts WHERE id = p_id AND tenant_id = p_tenant AND recipient_participant_id = p_participant)
    WHEN 'interest' THEN EXISTS (SELECT 1 FROM homes_interests WHERE id = p_id AND tenant_id = p_tenant AND seeker_participant_id = p_participant)
    WHEN 'consent' THEN EXISTS (SELECT 1 FROM homes_introduction_consents WHERE id = p_id AND tenant_id = p_tenant AND participant_id = p_participant)
    WHEN 'introduction' THEN EXISTS (SELECT 1 FROM homes_introductions WHERE id = p_id AND tenant_id = p_tenant
      AND p_participant IN (seeker_participant_id, lister_participant_id))
    ELSE FALSE
  END;
$$;

CREATE FUNCTION homes_privacy_erasure_update_allowed(target TEXT, old_row JSONB, new_row JSONB) RETURNS BOOLEAN
LANGUAGE plpgsql STABLE SET search_path FROM CURRENT AS $$
DECLARE
  scope TEXT := current_setting('neo.homes_erasure_scope', true);
  scope_tenant TEXT; scope_participant TEXT; digits TEXT; request_ref TEXT; marker TEXT;
  allowed TEXT[]; field TEXT; old_value TEXT; new_value TEXT; changed BOOLEAN := FALSE;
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
    IF NOT EXISTS (SELECT 1 FROM homes_inspection_agents WHERE id = old_row ->> 'agent_id'
        AND tenant_id = scope_tenant AND participant_id = scope_participant) THEN RETURN FALSE; END IF;
    allowed := ARRAY['includes', 'expense_description', 'refund_terms'];
  ELSIF target = 'homes_inspection_mutation_results' THEN
    -- The idempotency cache keeps its key and payload hash, so a retry still conflicts instead
    -- of running again; only the stored result is replaced, and only by the fixed stub.
    RETURN old_row ->> 'actor_id' = scope_participant
      AND (old_row - 'result_json') = (new_row - 'result_json')
      AND new_row ->> 'result_json' = '{"privacyErased":true}'
      AND old_row ->> 'result_json' IS DISTINCT FROM '{"privacyErased":true}';
  ELSE
    RETURN FALSE;
  END IF;

  FOR field IN SELECT key FROM jsonb_each(old_row) UNION SELECT key FROM jsonb_each(new_row) LOOP
    IF (old_row -> field) IS DISTINCT FROM (new_row -> field) THEN
      IF NOT field = ANY(allowed) THEN RETURN FALSE; END IF;
      old_value := old_row ->> field;
      new_value := new_row ->> field;
      IF old_value IS NULL OR homes_privacy_redact_text(old_value, digits) = old_value THEN RETURN FALSE; END IF;
      IF field = 'actor_id' THEN
        IF new_value IS DISTINCT FROM marker THEN RETURN FALSE; END IF;
      ELSIF new_value IS DISTINCT FROM homes_privacy_redact_text(old_value, digits) THEN
        RETURN FALSE;
      END IF;
      changed := TRUE;
    END IF;
  END LOOP;
  RETURN changed;
END;
$$;

CREATE OR REPLACE FUNCTION reject_homes_listing_event_mutation() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND homes_privacy_erasure_update_allowed(TG_TABLE_NAME, to_jsonb(OLD), to_jsonb(NEW)) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'Homes listing events are immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION reject_homes_search_event_mutation() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND homes_privacy_erasure_update_allowed(TG_TABLE_NAME, to_jsonb(OLD), to_jsonb(NEW)) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'Homes search events are immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION reject_homes_connection_event_mutation() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND homes_privacy_erasure_update_allowed(TG_TABLE_NAME, to_jsonb(OLD), to_jsonb(NEW)) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'Homes connection events are immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION reject_homes_access_event_mutation() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND homes_privacy_erasure_update_allowed(TG_TABLE_NAME, to_jsonb(OLD), to_jsonb(NEW)) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'Homes access events are immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION reject_homes_journey_event_mutation() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND homes_privacy_erasure_update_allowed(TG_TABLE_NAME, to_jsonb(OLD), to_jsonb(NEW)) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'Homes journey events are immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION reject_homes_inspection_event_mutation() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND homes_privacy_erasure_update_allowed(TG_TABLE_NAME, to_jsonb(OLD), to_jsonb(NEW)) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'Homes inspection events are immutable.';
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION protect_homes_inspection_offer() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND homes_privacy_erasure_update_allowed(TG_TABLE_NAME, to_jsonb(OLD), to_jsonb(NEW)) THEN RETURN NEW; END IF;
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

-- The single routine that redacts immutable Homes history. The caller holds the canonical
-- participant lock and has already marked the participant erased and unlinked in the same
-- transaction; it replaces the number with the marker right after this returns. The scope is
-- transaction-local and cleared before the routine returns.
CREATE FUNCTION homes_privacy_redact_participant_history(p_tenant TEXT, p_participant TEXT, p_phone TEXT, p_request_ref TEXT)
RETURNS JSONB LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE
  digits TEXT := right(canonical_participant_phone_key(p_phone), 10);
  pattern TEXT;
  marker TEXT := 'deleted:participant:' || p_participant;
  counts JSONB := '{}';
  changed INTEGER;
BEGIN
  IF digits IS NULL OR digits !~ '^[789][0-9]{9}$' THEN
    RAISE EXCEPTION 'Homes history redaction needs the erased canonical phone.';
  END IF;
  pattern := homes_privacy_phone_pattern(digits);
  PERFORM set_config('neo.homes_erasure_scope', concat_ws('|', p_tenant, p_participant, digits, p_request_ref), true);

  UPDATE homes_listing_events SET
    actor_id = CASE WHEN actor_id ~ pattern THEN marker ELSE actor_id END,
    trace_id = homes_privacy_redact_text(trace_id, digits), metadata_json = homes_privacy_redact_text(metadata_json, digits)
  WHERE tenant_id = p_tenant AND owner_participant_id = p_participant
    AND (actor_id ~ pattern OR trace_id ~ pattern OR metadata_json ~ pattern);
  GET DIAGNOSTICS changed = ROW_COUNT; counts := counts || jsonb_build_object('listingEvents', changed);

  UPDATE homes_search_events SET
    actor_id = CASE WHEN actor_id ~ pattern THEN marker ELSE actor_id END,
    trace_id = homes_privacy_redact_text(trace_id, digits), metadata_json = homes_privacy_redact_text(metadata_json, digits)
  WHERE tenant_id = p_tenant AND participant_id = p_participant
    AND (actor_id ~ pattern OR trace_id ~ pattern OR metadata_json ~ pattern);
  GET DIAGNOSTICS changed = ROW_COUNT; counts := counts || jsonb_build_object('searchEvents', changed);

  UPDATE homes_access_events SET
    actor_id = CASE WHEN actor_id ~ pattern THEN marker ELSE actor_id END,
    trace_id = homes_privacy_redact_text(trace_id, digits), metadata_json = homes_privacy_redact_text(metadata_json, digits)
  WHERE tenant_id = p_tenant AND participant_id = p_participant
    AND (actor_id ~ pattern OR trace_id ~ pattern OR metadata_json ~ pattern);
  GET DIAGNOSTICS changed = ROW_COUNT; counts := counts || jsonb_build_object('accessEvents', changed);

  UPDATE homes_journey_events SET
    actor_id = CASE WHEN actor_id ~ pattern THEN marker ELSE actor_id END,
    metadata_json = homes_privacy_redact_text(metadata_json, digits)
  WHERE tenant_id = p_tenant AND participant_id = p_participant AND (actor_id ~ pattern OR metadata_json ~ pattern);
  GET DIAGNOSTICS changed = ROW_COUNT; counts := counts || jsonb_build_object('journeyEvents', changed);

  UPDATE homes_connection_events SET
    actor_id = CASE WHEN actor_id ~ pattern THEN marker ELSE actor_id END,
    trace_id = homes_privacy_redact_text(trace_id, digits), metadata_json = homes_privacy_redact_text(metadata_json, digits)
  WHERE tenant_id = p_tenant AND (actor_id ~ pattern OR trace_id ~ pattern OR metadata_json ~ pattern)
    AND homes_privacy_connection_subject_owned(p_tenant, p_participant, subject_type, subject_id);
  GET DIAGNOSTICS changed = ROW_COUNT; counts := counts || jsonb_build_object('connectionEvents', changed);

  UPDATE homes_inspection_offers SET
    includes = homes_privacy_redact_text(includes, digits),
    expense_description = homes_privacy_redact_text(expense_description, digits),
    refund_terms = homes_privacy_redact_text(refund_terms, digits)
  WHERE tenant_id = p_tenant AND (includes ~ pattern OR expense_description ~ pattern OR refund_terms ~ pattern)
    AND agent_id IN (SELECT id FROM homes_inspection_agents WHERE tenant_id = p_tenant AND participant_id = p_participant);
  GET DIAGNOSTICS changed = ROW_COUNT; counts := counts || jsonb_build_object('inspectionOffers', changed);

  -- Replayed results of the participant's inspection actions (name, experience, reports, bank,
  -- access and preference results) become a stub; the key and payload hash stay.
  UPDATE homes_inspection_mutation_results SET result_json = '{"privacyErased":true}'
  WHERE tenant_id = p_tenant AND actor_id = p_participant AND result_json IS DISTINCT FROM '{"privacyErased":true}';
  GET DIAGNOSTICS changed = ROW_COUNT; counts := counts || jsonb_build_object('inspectionMutationResults', changed);

  PERFORM set_config('neo.homes_erasure_scope', '', true);
  RETURN counts;
END;
$$;
REVOKE ALL ON FUNCTION homes_privacy_redact_participant_history(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;

-- PostgreSQL searches pg_temp first for relations unless it is named, and resolves unqualified
-- functions through the caller's search_path. Pin the functions that read or write tables, and
-- the immutable-history triggers that call the allowance, to this schema with pg_temp
-- explicitly last: neither a temporary table nor a function in a schema placed first in the
-- session's search_path can stand in for homes_participants, a request table or the allowance.
DO $pin$
DECLARE routine TEXT;
BEGIN
  FOREACH routine IN ARRAY ARRAY[
    'homes_privacy_connection_subject_owned(TEXT, TEXT, TEXT, TEXT)',
    'homes_privacy_erasure_update_allowed(TEXT, JSONB, JSONB)',
    'homes_privacy_redact_participant_history(TEXT, TEXT, TEXT, TEXT)',
    'reject_homes_listing_event_mutation()',
    'reject_homes_search_event_mutation()',
    'reject_homes_connection_event_mutation()',
    'reject_homes_access_event_mutation()',
    'reject_homes_journey_event_mutation()',
    'protect_homes_inspection_offer()',
    'reject_homes_inspection_event_mutation()'
  ] LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = %I, pg_temp', routine, current_schema());
  END LOOP;
END
$pin$;

-- Cutover: run 172's backfill once through the migration runner. It converges on repeat.
SELECT backfill_canonical_participants();
-- neo:dialect=end
