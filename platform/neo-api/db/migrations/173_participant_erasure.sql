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
  -- Only payloads jsonb accepts are parsed. A \u0000 escape, a lone surrogate (a split emoji)
  -- or any other text jsonb refuses would otherwise abort the migration and the deploy.
  FROM inbox_events origin
  CROSS JOIN LATERAL (SELECT pg_input_is_valid(origin.payload_json, 'jsonb') AS valid) checked
  CROSS JOIN LATERAL (SELECT CASE WHEN checked.valid THEN origin.payload_json::jsonb END AS payload) parsed
  WHERE origin.event_type = 'whatsapp_message' AND checked.valid AND EXISTS (SELECT 1 FROM confirmations)
), unparseable AS MATERIALIZED (
  SELECT origin.id, origin.tenant_id, origin.domain, origin.payload_json AS raw
  FROM inbox_events origin
  WHERE origin.event_type = 'whatsapp_message' AND EXISTS (SELECT 1 FROM confirmations)
    AND NOT pg_input_is_valid(origin.payload_json, 'jsonb')
), candidates AS (
  SELECT confirmation.request_id, confirmation.tenant_id, confirmation.domain, origin.route_id, origin.id AS origin_id
  FROM confirmations confirmation
  JOIN origins origin ON origin.message_id = confirmation.confirmation_event_id
    AND origin.tenant_id = confirmation.tenant_id AND origin.domain = confirmation.domain
    AND origin.route_tenant = confirmation.tenant_id AND origin.route_domain = confirmation.domain
    AND origin.phone_key = confirmation.phone_key
  UNION ALL
  -- An origin that cannot be parsed may still be this confirmation's message. It counts as a
  -- candidate with no route, so its request stays in scope review rather than being scoped to
  -- whichever other origin happened to parse.
  SELECT confirmation.request_id, confirmation.tenant_id, confirmation.domain, NULL, origin.id
  FROM confirmations confirmation
  JOIN unparseable origin ON origin.tenant_id = confirmation.tenant_id AND origin.domain = confirmation.domain
    AND strpos(origin.raw, confirmation.confirmation_event_id) > 0
), proof AS (
  SELECT candidate.*, count(*) OVER (PARTITION BY candidate.request_id) AS proofs
  FROM candidates candidate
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

-- The written forms of the 10-digit national number that erasure recognises:
-- * prefix +234, 00234, 234, 0, (0), +234 (0) or none (fullwidth plus too);
-- * up to three separators between any two digits, from: whitespace (space, tab, line breaks),
--   no-break, narrow no-break, figure and thin spaces, zero-width space, non-joiner and joiner,
--   word joiner and BOM, the direction marks (LRM, RLM, ALM) and the bidi embedding, override and
--   isolate controls (U+202A-U+202E, U+2066-U+2069), soft hyphen, the hyphen and dash family
--   (U+2010-U+2015), minus sign (U+2212), fullwidth hyphen-minus (U+FF0D),
--   . , / ( ) _ - : ; |, a URL-encoded space (%20), and the JSON escapes
--   \n \r \t \b \f \/, so a number split by a line break or slash inside stored JSON text is
--   still recognised;
-- * every digit in ASCII, fullwidth, Arabic-Indic or extended Arabic-Indic form.
-- Not recognised: numbers spelled in words, digits in other scripts or forms (such as Devanagari,
-- Bengali, superscript or circled), letters standing for digits, digits or separators written as
-- JSON \uXXXX escapes or HTML entities, digits split by four or more separators or by other
-- characters (such as the middle dot, bullet, U+FE63, + ~ # quotes, backslash, brackets, the
-- ellipsis, fullwidth stops and parentheses, or %2D), and a URL-encoded space directly before the
-- number (its 0 reads as a digit). The
-- digit guards on both sides leave a longer run of adjacent digits alone. Every
-- quantifier is bounded, so matching stays linear in the input and never fails on any text.
--
-- The pattern only SELECTS rows and values. Erasure never edits text with it: a selected value
-- is replaced whole by a fixed placeholder (see homes_privacy_redact_participant_history and
-- replaceClassifiedParticipantText).
CREATE FUNCTION homes_privacy_phone_pattern(phone_digits TEXT) RETURNS TEXT
LANGUAGE SQL IMMUTABLE STRICT PARALLEL SAFE AS $$
  WITH parts AS (
    SELECT '(?:[\s\u00a0\u00ad\u061c\u2007\u2009\u200b-\u200f\u202a-\u202f\u2060\u2066-\u2069\ufeff\u2010-\u2015\u2212\uff0d.,/()_:;|-]|\\[nrtbf/]|%20){0,3}' AS sep,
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

-- Diagnostic only: shows which spellings the pattern recognises. Erasure never calls it.
CREATE FUNCTION homes_privacy_redact_text(value TEXT, phone_digits TEXT) RETURNS TEXT
LANGUAGE SQL IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT regexp_replace(value, homes_privacy_phone_pattern(phone_digits), '[erased]', 'g');
$$;

-- Subject IDs are server UUIDs. One pass over the text reads the first 28 characters of every
-- UUID-shaped token, in either case. Only when one of them is the start of a subject ID is the
-- text, lowered once, searched for the subject IDs that start that way: one search per subject
-- ID whose first 28 characters appear, never one per subject (the CTEs are materialised). A
-- token consumes only those 28 characters, which leaves the last 8 of its 12-digit tail, so no
-- earlier token can swallow the start of a subject ID glued to other hex text, and a subject ID
-- glued to hex text after it is still read. Any other ID is looked for as a substring.
CREATE FUNCTION homes_privacy_uuid_pattern() RETURNS TEXT
LANGUAGE SQL IMMUTABLE PARALLEL SAFE AS $$
  SELECT '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
$$;

CREATE FUNCTION homes_privacy_uuid_head_pattern() RETURNS TEXT
LANGUAGE SQL IMMUTABLE PARALLEL SAFE AS $$
  SELECT '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}(?=[0-9a-f]{8})';
$$;

-- True when stored text names the participant: any recognised spelling of the number, or one of
-- its subject IDs. A plain match over the text, never a parse, so no stored value can make it fail.
CREATE FUNCTION homes_privacy_mentions(value TEXT, pattern TEXT, subject_ids TEXT[]) RETURNS BOOLEAN
LANGUAGE SQL IMMUTABLE PARALLEL SAFE AS $$
  SELECT value IS NOT NULL AND (value ~ pattern
    OR EXISTS (SELECT 1 FROM unnest(subject_ids) AS subject(id) WHERE strpos(lower(value), lower(subject.id)) > 0));
$$;

-- The IDs under which records written by other people name one Homes participant: the
-- participant, its inspection agent profiles, its listings, the inspection requests it made or
-- was offered, and closed-beta tester entries for its number.
CREATE FUNCTION homes_privacy_subject_ids(p_tenant TEXT, p_participant TEXT, p_digits TEXT) RETURNS TEXT[]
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
      WHERE tenant_id = p_tenant AND right(canonical_participant_phone_key(phone_number), 10) = p_digits
  ) subject;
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
    -- participant: the metadata becomes the stub. Actor, action, subject, reason and outcome stay.
    RETURN (old_row ->> 'subject_id' = ANY(homes_privacy_subject_ids(scope_tenant, scope_participant, digits))
        OR homes_privacy_mentions(old_row ->> 'metadata_json', pattern, homes_privacy_subject_ids(scope_tenant, scope_participant, digits)))
      AND (old_row - 'metadata_json') = (new_row - 'metadata_json')
      AND new_row ->> 'metadata_json' = stub
      AND old_row ->> 'metadata_json' IS DISTINCT FROM stub;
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

CREATE OR REPLACE FUNCTION reject_homes_staff_action_event_mutation() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND homes_privacy_erasure_update_allowed(TG_TABLE_NAME, to_jsonb(OLD), to_jsonb(NEW)) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'Homes staff action events are immutable.';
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
-- transaction-local and cleared before the routine returns. Every change replaces a whole
-- value with a fixed one; no stored text is parsed or edited.
CREATE FUNCTION homes_privacy_redact_participant_history(p_tenant TEXT, p_participant TEXT, p_phone TEXT, p_request_ref TEXT)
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

  -- Staff actions on the participant's subjects, or whose metadata names it: metadata becomes the stub.
  UPDATE homes_staff_action_events SET metadata_json = stub
  WHERE tenant_id = p_tenant AND metadata_json IS DISTINCT FROM stub
    AND (subject_id = ANY(subjects) OR metadata_json ~ pattern
      OR CASE WHEN EXISTS (SELECT 1 FROM regexp_matches(metadata_json, homes_privacy_uuid_head_pattern(), 'gi') AS token(parts) WHERE lower(token.parts[1]) = ANY(uuid_heads))
        THEN EXISTS (WITH matched AS MATERIALIZED (SELECT subject.id FROM unnest(uuid_subjects) AS subject(id)
              JOIN (SELECT DISTINCT lower(token.parts[1]) AS head FROM regexp_matches(metadata_json, homes_privacy_uuid_head_pattern(), 'gi') AS token(parts)) AS found ON left(subject.id, 28) = found.head),
            folded AS MATERIALIZED (SELECT lower(metadata_json) AS text)
          SELECT 1 FROM matched, folded WHERE strpos(folded.text, matched.id) > 0)
        ELSE FALSE END
      OR EXISTS (SELECT 1 FROM unnest(other_subjects) AS subject(id) WHERE strpos(metadata_json, subject.id) > 0));
  GET DIAGNOSTICS changed = ROW_COUNT; counts := counts || jsonb_build_object('staffActionEvents', changed);

  PERFORM set_config('neo.homes_erasure_scope', '', true);
  RETURN counts;
END;
$$;
REVOKE ALL ON FUNCTION homes_privacy_redact_participant_history(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;

-- Erasure finds a participant's rows through these owner columns before it looks at any text,
-- so its cost follows the participant's own rows, not the size of the tenant.
CREATE INDEX idx_homes_erasure_ratings_requester ON homes_inspection_agent_ratings(tenant_id, requester_participant_id);
CREATE INDEX idx_homes_erasure_bookings_listing ON homes_inspection_bookings(tenant_id, listing_id);
CREATE INDEX idx_homes_erasure_evidence_creator ON homes_inspection_evidence(tenant_id, created_by_participant_id);
CREATE INDEX idx_homes_erasure_evidence_listing ON homes_inspection_evidence(tenant_id, listing_id);
CREATE INDEX idx_homes_erasure_reports_agent ON homes_inspection_reports(tenant_id, agent_participant_id);
CREATE INDEX idx_homes_erasure_reports_request ON homes_inspection_reports(tenant_id, request_id);
CREATE INDEX idx_homes_erasure_reports_listing ON homes_inspection_reports(tenant_id, listing_id);
CREATE INDEX idx_homes_erasure_offers_agent ON homes_inspection_offers(tenant_id, agent_id);
CREATE INDEX idx_homes_erasure_offers_request ON homes_inspection_offers(tenant_id, request_id);
CREATE INDEX idx_homes_erasure_fees_owner ON homes_listing_fees(tenant_id, owner_participant_id);
CREATE INDEX idx_homes_erasure_media_owner ON homes_listing_media(tenant_id, owner_participant_id);
CREATE INDEX idx_homes_erasure_listing_reports_reporter ON homes_listing_reports(tenant_id, reporter_participant_id);
CREATE INDEX idx_homes_erasure_tasks_match ON homes_operations_tasks(tenant_id, match_id);
CREATE INDEX idx_homes_erasure_cost_reviews_owner ON homes_rental_cost_reviews(tenant_id, owner_participant_id);
CREATE INDEX idx_homes_erasure_self_visits_participant ON homes_self_visits(tenant_id, participant_id);
CREATE INDEX idx_homes_erasure_self_visits_match ON homes_self_visits(tenant_id, match_id);
CREATE INDEX idx_homes_erasure_shortlist_match ON homes_shortlist(tenant_id, match_id);
CREATE INDEX idx_homes_erasure_verification_report ON homes_verification_reviews(tenant_id, inspection_report_id);
CREATE INDEX idx_homes_erasure_matches_seeker ON homes_matches(tenant_id, seeker_participant_id);
CREATE INDEX idx_homes_erasure_matches_lister ON homes_matches(tenant_id, lister_participant_id);
CREATE INDEX idx_homes_erasure_listing_events_owner ON homes_listing_events(tenant_id, owner_participant_id);
CREATE INDEX idx_homes_erasure_search_events_participant ON homes_search_events(tenant_id, participant_id);
CREATE INDEX idx_homes_erasure_access_events_participant ON homes_access_events(tenant_id, participant_id);
CREATE INDEX idx_homes_erasure_journey_events_participant ON homes_journey_events(tenant_id, participant_id);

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
    'homes_privacy_subject_ids(TEXT, TEXT, TEXT)',
    'homes_privacy_erasure_update_allowed(TEXT, JSONB, JSONB)',
    'homes_privacy_redact_participant_history(TEXT, TEXT, TEXT, TEXT)',
    'reject_homes_listing_event_mutation()',
    'reject_homes_search_event_mutation()',
    'reject_homes_connection_event_mutation()',
    'reject_homes_access_event_mutation()',
    'reject_homes_journey_event_mutation()',
    'protect_homes_inspection_offer()',
    'reject_homes_inspection_event_mutation()',
    'reject_homes_staff_action_event_mutation()'
  ] LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = %I, pg_temp', routine, current_schema());
  END LOOP;
END
$pin$;

-- Cutover: run 172's backfill once through the migration runner. It converges on repeat.
SELECT backfill_canonical_participants();
-- neo:dialect=end
