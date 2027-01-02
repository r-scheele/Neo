-- neo:dialect=postgres
CREATE FUNCTION neo_match_key(value text) RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT trim(regexp_replace(replace(lower(normalize(value, NFKC)), '+', ' + '), '[^[:alnum:]+]+', ' ', 'g'))
$$;

CREATE INDEX neo_demand_product_key ON neo_demand_requests (neo_match_key(requirements->>'product'), id)
  WHERE state = 'active';
CREATE INDEX neo_item_name_key ON neo_personal_items (neo_match_key(web_facts->>'name'), reference)
  WHERE state = 'published';
CREATE INDEX neo_item_model_key ON neo_personal_items (neo_match_key(web_facts->>'model'), reference)
  WHERE state = 'published';

CREATE TABLE neo_item_matches (
  id text PRIMARY KEY,
  participant_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_id text NOT NULL REFERENCES neo_demand_requests(id) ON DELETE CASCADE,
  reference text NOT NULL REFERENCES neo_personal_items(reference) ON DELETE CASCADE,
  request_version integer NOT NULL,
  item_version integer NOT NULL,
  rule_version integer NOT NULL,
  reasons jsonb NOT NULL,
  declined_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (request_id, reference)
);
CREATE INDEX neo_item_matches_buyer ON neo_item_matches(participant_id, reference);
CREATE INDEX neo_item_matches_item ON neo_item_matches(reference);
-- neo:dialect=end
