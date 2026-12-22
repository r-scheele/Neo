-- Transport metadata only. The connection generation invalidates it after reauthorization.
ALTER TABLE neo_external_connections ADD COLUMN mcp_negotiation JSONB;
