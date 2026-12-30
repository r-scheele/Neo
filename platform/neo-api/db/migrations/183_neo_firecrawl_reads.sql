CREATE TABLE neo_firecrawl_reads (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  participant_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  task_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  provider_id TEXT NOT NULL REFERENCES neo_provider_definitions(id),
  revision_id TEXT NOT NULL REFERENCES neo_provider_revisions(id),
  policy_digest TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('search', 'map', 'scrape', 'extract', 'crawl', 'batch')),
  request_json JSONB,
  state TEXT NOT NULL CHECK (state IN ('queued', 'starting', 'polling', 'unknown', 'complete', 'partial', 'failed')),
  reason TEXT,
  reserved_credits INTEGER NOT NULL CHECK (reserved_credits >= 0),
  used_credits INTEGER CHECK (used_credits >= 0),
  reserved_pages INTEGER NOT NULL CHECK (reserved_pages >= 0),
  provider_job_id TEXT,
  cached_read_id TEXT REFERENCES neo_firecrawl_reads(id) ON DELETE CASCADE,
  cursor TEXT,
  polls INTEGER NOT NULL DEFAULT 0,
  crawl_errors_checked BOOLEAN NOT NULL DEFAULT FALSE,
  received_results INTEGER NOT NULL DEFAULT 0,
  result_json JSONB,
  fetched_at TIMESTAMPTZ,
  submitted_at TIMESTAMPTZ NOT NULL,
  booked_at TIMESTAMPTZ,
  settlement_version INTEGER NOT NULL DEFAULT 0 CHECK (settlement_version >= 0),
  cost_basis TEXT CHECK (cost_basis IN ('estimated','measured','operator','waived','cache')),
  source_addresses JSONB,
  source_erased BOOLEAN NOT NULL DEFAULT FALSE,
  CHECK ((used_credits IS NULL) = (cost_basis IS NULL)),
  CHECK ((used_credits IS NULL) = (booked_at IS NULL)),
  deadline TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  UNIQUE (workspace_id, task_id, request_id)
);
CREATE INDEX idx_neo_firecrawl_reads_active ON neo_firecrawl_reads (provider_id, deadline)
  WHERE state IN ('queued','starting','polling','unknown');
CREATE INDEX idx_neo_firecrawl_reads_cache_ref ON neo_firecrawl_reads (cached_read_id) WHERE cached_read_id IS NOT NULL;
CREATE INDEX idx_neo_firecrawl_reads_participant ON neo_firecrawl_reads (participant_user_id) WHERE participant_user_id IS NOT NULL;
CREATE INDEX idx_neo_firecrawl_reads_open_holds ON neo_firecrawl_reads (id) WHERE state='unknown' AND used_credits IS NULL;
CREATE INDEX idx_neo_firecrawl_reads_cache ON neo_firecrawl_reads (workspace_id, task_id, revision_id, policy_digest, request_digest, fetched_at DESC)
  WHERE state = 'complete' AND result_json IS NOT NULL;
CREATE TABLE neo_firecrawl_credit_buckets (
  provider_id TEXT NOT NULL REFERENCES neo_provider_definitions(id),
  workspace_id TEXT REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  scope_key TEXT NOT NULL,
  month DATE NOT NULL,
  credits BIGINT NOT NULL CHECK (credits >= 0),
  pages BIGINT NOT NULL CHECK (pages >= 0),
  cache_hits BIGINT NOT NULL DEFAULT 0 CHECK (cache_hits >= 0),
  detached_credits BIGINT NOT NULL DEFAULT 0 CHECK (detached_credits BETWEEN 0 AND credits),
  UNIQUE NULLS NOT DISTINCT (provider_id, workspace_id, scope_key, month)
);
CREATE INDEX idx_neo_firecrawl_credit_workspace ON neo_firecrawl_credit_buckets (workspace_id);

-- Year 0001 is the standing hold bucket. Calendar buckets contain booked usage only.
CREATE FUNCTION neo_firecrawl_adjust(
  attempt neo_firecrawl_reads, bucket_month DATE, credits_delta BIGINT, pages_delta BIGINT
) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO neo_firecrawl_credit_buckets (provider_id, workspace_id, scope_key, month, credits, pages)
  SELECT attempt.provider_id, scope.workspace_id, scope.key, bucket_month, 0, 0
  FROM (VALUES (NULL::TEXT, 'provider'), (attempt.workspace_id, 'workspace'),
    (attempt.workspace_id, 'operation:' || attempt.operation), (attempt.workspace_id, 'task:' || attempt.task_id)) scope(workspace_id, key)
  ORDER BY scope.workspace_id NULLS FIRST, scope.key
  ON CONFLICT (provider_id, workspace_id, scope_key, month) DO NOTHING;
  PERFORM 1 FROM neo_firecrawl_credit_buckets b
  WHERE b.provider_id=attempt.provider_id AND b.month=bucket_month AND (
    (b.workspace_id IS NULL AND b.scope_key='provider') OR
    (b.workspace_id=attempt.workspace_id AND b.scope_key IN ('workspace','operation:' || attempt.operation,'task:' || attempt.task_id))
  ) ORDER BY b.workspace_id NULLS FIRST, b.scope_key FOR NO KEY UPDATE;
  UPDATE neo_firecrawl_credit_buckets b SET credits=b.credits+credits_delta, pages=b.pages+pages_delta
  WHERE b.provider_id=attempt.provider_id AND b.month=bucket_month AND (
    (b.workspace_id IS NULL AND b.scope_key='provider') OR
    (b.workspace_id=attempt.workspace_id AND b.scope_key IN ('workspace','operation:' || attempt.operation,'task:' || attempt.task_id))
  );
END;
$$;

CREATE FUNCTION neo_firecrawl_account() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.used_credits IS NULL THEN
      PERFORM neo_firecrawl_adjust(NEW, DATE '0001-01-01', NEW.reserved_credits, NEW.reserved_pages);
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.used_credits IS NULL AND NEW.used_credits IS NOT NULL THEN
      PERFORM neo_firecrawl_adjust(NEW, DATE '0001-01-01', -NEW.reserved_credits, -NEW.reserved_pages);
      PERFORM neo_firecrawl_adjust(NEW, date_trunc('month', NEW.booked_at AT TIME ZONE 'UTC')::DATE,
        NEW.used_credits, CASE WHEN OLD.state='queued' THEN 0 ELSE NEW.received_results END);
    ELSIF OLD.cost_basis='operator' AND NEW.cost_basis='operator' AND OLD.used_credits <> NEW.used_credits THEN
      PERFORM neo_firecrawl_adjust(NEW, date_trunc('month', OLD.booked_at AT TIME ZONE 'UTC')::DATE,
        NEW.used_credits::BIGINT - OLD.used_credits, 0);
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.used_credits IS NULL THEN
    IF OLD.state='queued' THEN
      UPDATE neo_firecrawl_credit_buckets SET credits=credits-OLD.reserved_credits, pages=pages-OLD.reserved_pages
        WHERE provider_id=OLD.provider_id AND workspace_id IS NULL AND scope_key='provider' AND month=DATE '0001-01-01';
    ELSE
      UPDATE neo_firecrawl_credit_buckets SET detached_credits=detached_credits+OLD.reserved_credits, pages=pages-OLD.reserved_pages
        WHERE provider_id=OLD.provider_id AND workspace_id IS NULL AND scope_key='provider' AND month=DATE '0001-01-01';
    END IF;
  END IF;
  RETURN OLD;
END;
$$;
CREATE TRIGGER neo_firecrawl_account AFTER INSERT OR UPDATE OF used_credits OR DELETE ON neo_firecrawl_reads
  FOR EACH ROW EXECUTE FUNCTION neo_firecrawl_account();

CREATE FUNCTION neo_firecrawl_erase_participant() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  PERFORM id FROM neo_workspaces
    WHERE id IN (SELECT workspace_id FROM neo_firecrawl_reads WHERE participant_user_id=OLD.id)
    ORDER BY id FOR KEY SHARE;
  UPDATE neo_firecrawl_reads SET participant_user_id=NULL, source_addresses=NULL, request_json=NULL, result_json=NULL,
    cursor=NULL, source_erased=TRUE,
    state=CASE WHEN state='queued' THEN 'failed' WHEN state IN ('starting','polling') THEN 'unknown' ELSE state END,
    reason=CASE WHEN state IN ('queued','starting','polling') THEN 'erased' ELSE reason END,
    used_credits=CASE WHEN state='queued' THEN 0 ELSE used_credits END,
    cost_basis=CASE WHEN state='queued' THEN 'waived' ELSE cost_basis END,
    booked_at=CASE WHEN state='queued' THEN now() ELSE booked_at END
    WHERE participant_user_id=OLD.id;
  RETURN OLD;
END;
$$;
CREATE TRIGGER neo_firecrawl_erase_participant_update AFTER UPDATE OF identity_state ON users
  FOR EACH ROW WHEN (OLD.identity_state IS DISTINCT FROM NEW.identity_state AND NEW.identity_state='erased')
  EXECUTE FUNCTION neo_firecrawl_erase_participant();
CREATE TRIGGER neo_firecrawl_erase_participant_delete BEFORE DELETE ON users
  FOR EACH ROW EXECUTE FUNCTION neo_firecrawl_erase_participant();
