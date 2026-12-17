CREATE TABLE neo_workspaces (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  slug TEXT NOT NULL CHECK (slug <> '' AND slug = lower(slug)),
  status TEXT NOT NULL CHECK (status IN ('active', 'archived')),
  business_type TEXT,
  address TEXT,
  country_code TEXT NOT NULL CHECK (length(country_code) = 2 AND country_code = upper(country_code)),
  city TEXT,
  region TEXT,
  timezone TEXT NOT NULL CHECK (length(btrim(timezone)) BETWEEN 1 AND 64),
  locale TEXT NOT NULL CHECK (length(btrim(locale)) BETWEEN 2 AND 16),
  currency TEXT NOT NULL CHECK (length(currency) = 3 AND currency = upper(currency)),
  environment TEXT NOT NULL CHECK (environment IN ('local', 'test', 'staging', 'production')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  UNIQUE (owner_user_id, slug),
  CHECK ((status = 'archived') = (archived_at IS NOT NULL))
);

CREATE INDEX idx_neo_workspaces_owner
  ON neo_workspaces (owner_user_id, status, created_at, id);
