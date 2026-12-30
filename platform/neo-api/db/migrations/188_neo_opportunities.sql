-- Shared public opportunity discovery (#523, #524). Everything up to neo_opportunity_listing_versions
-- holds public source data only. The last two tables are private to one participant.
CREATE TABLE neo_opportunity_sources (
  id TEXT PRIMARY KEY,
  source_key TEXT NOT NULL UNIQUE CHECK (source_key ~ '^[a-z0-9][a-z0-9-]{1,79}$'),
  kind TEXT NOT NULL CHECK (kind IN ('greenhouse', 'lever', 'ashby', 'feed')),
  endpoint_url TEXT NOT NULL UNIQUE CHECK (endpoint_url ~ '^https://'),
  link_hosts TEXT[] NOT NULL CHECK (cardinality(link_hosts) BETWEEN 1 AND 20),
  issuer_key TEXT NOT NULL CHECK (issuer_key ~ '^[a-z0-9][a-z0-9.-]{1,79}$'),
  issuer_name TEXT NOT NULL CHECK (length(issuer_name) BETWEEN 1 AND 200),
  -- The issuer's own source. Only these sources may name the employer and match on requisition ID.
  authoritative BOOLEAN NOT NULL,
  -- Every open listing is present in one complete read. A windowed feed is not exhaustive.
  exhaustive BOOLEAN NOT NULL,
  max_requests_per_day INTEGER NOT NULL CHECK (max_requests_per_day BETWEEN 1 AND 1000),
  min_interval_seconds INTEGER NOT NULL CHECK (min_interval_seconds BETWEEN 60 AND 604800),
  stale_after_seconds INTEGER NOT NULL CHECK (stale_after_seconds >= min_interval_seconds),
  -- Advances when a refresh settles. It keys the one queued refresh every customer shares.
  refresh_sequence INTEGER NOT NULL DEFAULT 0 CHECK (refresh_sequence >= 0),
  next_fetch_at TIMESTAMPTZ,
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  -- Contract version, run, body hash and HTTP validators of the last complete read. NULL forces a full read.
  checkpoint JSONB
);

-- Append-only decisions. The latest row per source and scope decides; no row means denied.
CREATE TABLE neo_opportunity_source_permissions (
  sequence BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES neo_opportunity_sources(id) ON DELETE RESTRICT,
  scope TEXT NOT NULL CHECK (scope IN ('discovery', 'submission')),
  decision TEXT NOT NULL CHECK (decision IN ('granted', 'denied')),
  reason TEXT NOT NULL CHECK (reason IN ('operator', 'source_refused')),
  evidence_url TEXT CHECK (evidence_url ~ '^https://'),
  effective_from TIMESTAMPTZ NOT NULL,
  effective_until TIMESTAMPTZ,
  review_at TIMESTAMPTZ,
  decided_at TIMESTAMPTZ NOT NULL,
  CHECK (decision = 'denied' OR (reason = 'operator' AND evidence_url IS NOT NULL AND review_at IS NOT NULL
    AND review_at > effective_from AND (effective_until IS NULL OR effective_until > effective_from)))
);
CREATE INDEX neo_opportunity_source_permissions_latest
  ON neo_opportunity_source_permissions (source_id, scope, sequence DESC);
CREATE FUNCTION neo_opportunity_permission_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Source permission decisions are immutable' USING ERRCODE = '55000';
END;
$$;
CREATE TRIGGER neo_opportunity_permission_no_change BEFORE UPDATE OR DELETE ON neo_opportunity_source_permissions
  FOR EACH ROW EXECUTE FUNCTION neo_opportunity_permission_immutable();

-- One row per refresh. It is also the request quota ledger, so requests are counted before they are sent.
CREATE TABLE neo_opportunity_runs (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES neo_opportunity_sources(id) ON DELETE RESTRICT,
  started_at TIMESTAMPTZ NOT NULL,
  finished_at TIMESTAMPTZ,
  outcome TEXT NOT NULL CHECK (outcome IN
    ('running', 'complete', 'unchanged', 'partial', 'failed', 'denied', 'rate_limited', 'not_permitted', 'quota', 'interrupted')),
  reason TEXT,
  requests INTEGER NOT NULL DEFAULT 0 CHECK (requests >= 0),
  bytes BIGINT NOT NULL DEFAULT 0 CHECK (bytes >= 0),
  parsed INTEGER NOT NULL DEFAULT 0 CHECK (parsed >= 0),
  rejected INTEGER NOT NULL DEFAULT 0 CHECK (rejected >= 0),
  changed INTEGER NOT NULL DEFAULT 0 CHECK (changed >= 0),
  withdrawn INTEGER NOT NULL DEFAULT 0 CHECK (withdrawn >= 0),
  CHECK ((outcome = 'running') = (finished_at IS NULL))
);
CREATE INDEX neo_opportunity_runs_source ON neo_opportunity_runs (source_id, started_at DESC);

-- The canonical public record, projected from its permitted open listings.
CREATE TABLE neo_opportunities (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('open', 'closed', 'suppressed')),
  facts JSONB NOT NULL CHECK (jsonb_typeof(facts) = 'object'),
  -- Field name to the listing that supplied it.
  provenance JSONB NOT NULL CHECK (jsonb_typeof(provenance) = 'object'),
  conflicts TEXT[] NOT NULL DEFAULT '{}',
  deadline_at TIMESTAMPTZ,
  last_verified_at TIMESTAMPTZ,
  fresh_until TIMESTAMPTZ,
  permitted_until TIMESTAMPTZ,
  search TSVECTOR NOT NULL DEFAULT ''::tsvector,
  -- A probable duplicate is flagged and never merged.
  possible_duplicate_of TEXT REFERENCES neo_opportunities(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX neo_opportunities_open ON neo_opportunities (permitted_until) WHERE status = 'open';
-- A pending list left by a large ingest would make the planner prefer reading every stored document.
CREATE INDEX neo_opportunities_search ON neo_opportunities USING gin (search) WITH (fastupdate = off) WHERE status = 'open';
CREATE INDEX neo_opportunities_duplicate ON neo_opportunities (possible_duplicate_of) WHERE possible_duplicate_of IS NOT NULL;

-- One source's current record of an opportunity.
CREATE TABLE neo_opportunity_listings (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES neo_opportunity_sources(id) ON DELETE RESTRICT,
  external_id TEXT NOT NULL,
  opportunity_id TEXT NOT NULL REFERENCES neo_opportunities(id) ON DELETE RESTRICT,
  requisition_key TEXT,
  canonical_url TEXT,
  duplicate_key TEXT,
  original_url TEXT,
  record JSONB NOT NULL CHECK (jsonb_typeof(record) = 'object'),
  content_hash TEXT NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  version INTEGER NOT NULL CHECK (version > 0),
  state TEXT NOT NULL CHECK (state IN ('open', 'withdrawn')),
  -- First complete read that no longer held this listing. A second one withdraws it.
  missing_since TIMESTAMPTZ,
  first_seen_at TIMESTAMPTZ NOT NULL,
  last_verified_at TIMESTAMPTZ NOT NULL,
  last_run_id TEXT NOT NULL REFERENCES neo_opportunity_runs(id) ON DELETE RESTRICT,
  UNIQUE (source_id, external_id)
);
CREATE INDEX neo_opportunity_listings_opportunity ON neo_opportunity_listings (opportunity_id);
CREATE INDEX neo_opportunity_listings_requisition ON neo_opportunity_listings (requisition_key) WHERE requisition_key IS NOT NULL;
CREATE INDEX neo_opportunity_listings_url ON neo_opportunity_listings (canonical_url) WHERE canonical_url IS NOT NULL;
CREATE INDEX neo_opportunity_listings_duplicate ON neo_opportunity_listings (duplicate_key) WHERE duplicate_key IS NOT NULL;

CREATE TABLE neo_opportunity_listing_versions (
  listing_id TEXT NOT NULL REFERENCES neo_opportunity_listings(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version > 0),
  change TEXT NOT NULL CHECK (change IN ('published', 'changed', 'withdrawn', 'reopened')),
  content_hash TEXT NOT NULL,
  record JSONB NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (listing_id, version)
);

CREATE TABLE neo_opportunity_preferences (
  participant_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  preferences JSONB NOT NULL CHECK (jsonb_typeof(preferences) = 'object'),
  confirmed_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE neo_opportunity_marks (
  participant_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  opportunity_id TEXT NOT NULL REFERENCES neo_opportunities(id) ON DELETE CASCADE,
  mark TEXT NOT NULL CHECK (mark IN ('applied', 'dismissed')),
  marked_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (participant_id, opportunity_id)
);

CREATE FUNCTION neo_opportunity_erase_participant() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM neo_opportunity_preferences WHERE participant_id = NEW.id;
  DELETE FROM neo_opportunity_marks WHERE participant_id = NEW.id;
  RETURN NEW;
END;
$$;
CREATE TRIGGER neo_opportunity_erase_participant AFTER UPDATE OF identity_state ON users
  FOR EACH ROW WHEN (OLD.identity_state IS DISTINCT FROM NEW.identity_state AND NEW.identity_state = 'erased')
  EXECUTE FUNCTION neo_opportunity_erase_participant();
