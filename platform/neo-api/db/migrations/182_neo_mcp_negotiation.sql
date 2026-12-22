ALTER TABLE neo_external_connections ADD COLUMN mcp_negotiation JSONB
  CHECK (mcp_negotiation IS NULL OR (
    jsonb_typeof(mcp_negotiation) = 'object'
    AND mcp_negotiation = jsonb_build_object(
      'revision', mcp_negotiation->'revision',
      'generation', mcp_negotiation->'generation',
      'registration', mcp_negotiation->'registration')
    AND mcp_negotiation->>'revision' IN ('2025-11-25', '2026-07-28')
    AND jsonb_typeof(mcp_negotiation->'generation') = 'number'
    AND mcp_negotiation->>'generation' = generation::text
    AND jsonb_typeof(mcp_negotiation->'registration') = 'string'
    AND mcp_negotiation->>'registration' ~ '^[0-9a-f]{64}$'
  ) IS TRUE);

ALTER TABLE neo_external_webhook_keys
  ADD COLUMN receipt_generation INTEGER,
  ADD COLUMN receipt_secret_ciphertext TEXT,
  ADD CONSTRAINT neo_external_receipt_key_shape CHECK (
    (receipt_generation IS NULL AND receipt_secret_ciphertext IS NULL)
    OR (receipt_generation IS NOT NULL AND receipt_generation > 0 AND receipt_secret_ciphertext IS NOT NULL)
  );

CREATE UNIQUE INDEX neo_external_receipt_key_generation
  ON neo_external_webhook_keys (workspace_id, connection_id, receipt_generation)
  WHERE receipt_generation IS NOT NULL;
