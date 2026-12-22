CREATE TABLE neo_firecrawl_reads (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE CASCADE,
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
  received_results INTEGER NOT NULL DEFAULT 0,
  received_bytes INTEGER NOT NULL DEFAULT 0,
  result_json JSONB,
  fetched_at TIMESTAMPTZ,
  deadline TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  UNIQUE (workspace_id, task_id, request_id)
);
CREATE INDEX idx_neo_firecrawl_reads_provider_budget ON neo_firecrawl_reads (provider_id, workspace_id, task_id, operation);
CREATE INDEX idx_neo_firecrawl_reads_cache ON neo_firecrawl_reads (workspace_id, revision_id, policy_digest, request_digest, fetched_at DESC)
  WHERE state = 'complete';
CREATE INDEX idx_neo_firecrawl_reads_expiry ON neo_firecrawl_reads (expires_at);
