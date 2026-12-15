CREATE TABLE neo_workspace_roles (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  key TEXT NOT NULL CHECK (length(btrim(key)) BETWEEN 1 AND 32 AND key = lower(key)),
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  permissions_json TEXT NOT NULL,
  is_system INTEGER NOT NULL CHECK (is_system IN (0, 1)),
  created_by_user_id TEXT REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, key),
  UNIQUE (workspace_id, id)
);

CREATE TABLE neo_workspace_members (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  role_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'suspended', 'revoked')),
  invited_by_user_id TEXT REFERENCES users(id),
  joined_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, user_id),
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, role_id) REFERENCES neo_workspace_roles (workspace_id, id)
);
CREATE INDEX idx_neo_workspace_members_user
  ON neo_workspace_members (user_id, status, workspace_id);

CREATE TABLE neo_workspace_member_scopes (
  member_id TEXT NOT NULL REFERENCES neo_workspace_members(id) ON DELETE CASCADE,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('workspace', 'branch', 'application')),
  scope_ref TEXT NOT NULL CHECK (length(btrim(scope_ref)) BETWEEN 1 AND 200),
  PRIMARY KEY (member_id, scope_type, scope_ref)
);

CREATE TABLE neo_workspace_invitations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE CASCADE,
  invited_phone_number TEXT NOT NULL CHECK (length(btrim(invited_phone_number)) BETWEEN 8 AND 20),
  invited_by_user_id TEXT NOT NULL REFERENCES users(id),
  role_id TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  expires_at TEXT NOT NULL,
  accepted_by_user_id TEXT REFERENCES users(id),
  accepted_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((status = 'accepted') = (accepted_at IS NOT NULL)),
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL)),
  FOREIGN KEY (workspace_id, role_id) REFERENCES neo_workspace_roles (workspace_id, id)
);
CREATE INDEX idx_neo_workspace_invitations_workspace
  ON neo_workspace_invitations (workspace_id, status, created_at, id);
CREATE INDEX idx_neo_workspace_invitations_phone
  ON neo_workspace_invitations (invited_phone_number, status);

INSERT INTO neo_workspace_roles (
  id, workspace_id, key, name, permissions_json, is_system, created_by_user_id, created_at, updated_at
)
SELECT
  w.id || ':role:' || t.key,
  w.id,
  t.key,
  t.name,
  t.permissions_json,
  1,
  NULL,
  w.created_at,
  w.updated_at
FROM neo_workspaces w
CROSS JOIN (VALUES
  ('owner', 'Owner', '["workspace.read","workspace.manage_members","workspace.manage_roles","workspace.view_audit","programme.read","programme.manage","submission.read","submission.review","submission.approve","payment.read","payment.manage","payment.refund_approve","document.read","document.review","customer.read","customer.message"]'),
  ('administrator', 'Administrator', '["workspace.read","workspace.manage_members","workspace.manage_roles","workspace.view_audit","programme.read","programme.manage","submission.read","submission.review","submission.approve","payment.read","document.read","document.review","customer.read","customer.message"]'),
  ('finance', 'Finance officer', '["workspace.read","programme.read","submission.read","payment.read","payment.manage","payment.refund_approve"]'),
  ('branch_manager', 'Branch manager', '["workspace.read","programme.read","programme.manage","submission.read","submission.review","submission.approve","payment.read","document.read","document.review","customer.read","customer.message"]'),
  ('reviewer', 'Reviewer', '["workspace.read","programme.read","submission.read","submission.review","submission.approve","document.read","document.review"]'),
  ('coordinator', 'Coordinator', '["workspace.read","programme.read","submission.read","document.read","payment.read","customer.read","customer.message"]'),
  ('customer', 'Customer or participant', '[]')
) AS t(key, name, permissions_json)
ON CONFLICT (workspace_id, key) DO NOTHING;

INSERT INTO neo_workspace_members (
  id, workspace_id, user_id, role_id, status, invited_by_user_id, joined_at, updated_at
)
SELECT
  w.id || ':member:' || w.owner_user_id,
  w.id,
  w.owner_user_id,
  w.id || ':role:owner',
  'active',
  NULL,
  w.created_at,
  w.updated_at
FROM neo_workspaces w
ON CONFLICT (workspace_id, user_id) DO NOTHING;

INSERT INTO neo_workspace_member_scopes (member_id, scope_type, scope_ref)
SELECT
  m.id,
  'workspace',
  m.workspace_id
FROM neo_workspace_members m
WHERE m.user_id = (SELECT w.owner_user_id FROM neo_workspaces w WHERE w.id = m.workspace_id)
ON CONFLICT (member_id, scope_type, scope_ref) DO NOTHING;
