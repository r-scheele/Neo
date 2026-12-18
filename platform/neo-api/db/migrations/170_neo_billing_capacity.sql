ALTER TABLE neo_workspace_members
  ADD COLUMN seat_revision INTEGER NOT NULL DEFAULT 0 CHECK (seat_revision >= 0);

ALTER TABLE neo_document_revisions
  ADD COLUMN capacity_reserved BOOLEAN NOT NULL DEFAULT FALSE;

-- Older staging rows may already have written their objects.
UPDATE neo_document_revisions SET capacity_reserved = TRUE WHERE status <> 'purged';

ALTER TABLE neo_billing_subscription_events
  ADD COLUMN review_digest TEXT CHECK (length(review_digest) = 64);

UPDATE neo_workspace_roles
SET permissions_json = (permissions_json::jsonb || '["workspace.manage_billing"]'::jsonb)::text
WHERE is_system = 1 AND key IN ('owner', 'administrator')
  AND NOT (permissions_json::jsonb ? 'workspace.manage_billing');

-- Adopt capacity already in use when sandbox billing starts.
CREATE FUNCTION seed_neo_billing_capacity(target_workspace TEXT, observed_at TIMESTAMPTZ)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO neo_billing_usage_events
    (workspace_id, source, operation_id, metric, delta, used_after, allowance, plan_version_id, recorded_at)
  SELECT s.workspace_id, 'neo_capacity_opening', capacity.metric, capacity.metric, capacity.units,
    capacity.units + COALESCE(prior.units, 0), 0, s.plan_version_id, observed_at
  FROM neo_workspace_subscriptions s
  CROSS JOIN LATERAL (
    SELECT 'team_seats' AS metric, COUNT(*) AS units
    FROM neo_workspace_members m WHERE m.workspace_id = s.workspace_id AND m.status = 'active'
    UNION ALL
    SELECT 'storage_bytes',
      COALESCE((SELECT SUM(d.size_bytes) FROM neo_document_revisions d
        WHERE d.workspace_id = s.workspace_id AND d.capacity_reserved AND d.status <> 'purged'), 0)
      + COALESCE((SELECT SUM(octet_length(v.html)) FROM neo_generated_document_versions v
        WHERE v.workspace_id = s.workspace_id), 0)
  ) capacity
  LEFT JOIN LATERAL (
    SELECT SUM(e.delta) AS units FROM neo_billing_usage_events e
    WHERE e.workspace_id = s.workspace_id AND e.metric = capacity.metric
  ) prior ON true
  WHERE s.workspace_id = target_workspace AND capacity.units > 0
  ON CONFLICT (workspace_id, source, operation_id) DO NOTHING;
$$;

SELECT seed_neo_billing_capacity(s.workspace_id, CURRENT_TIMESTAMP)
FROM neo_workspace_subscriptions s
JOIN neo_workspaces w ON w.id = s.workspace_id AND w.environment IN ('local', 'test');
