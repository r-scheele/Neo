import type { AppDatabase } from "../../src/shared/db";

/**
 * Test-support-owned synthetic ledger for the reviewed #501 fixture.
 *
 * The committed start row is the durable synthetic usage record (one unit, explicit unknown cost); completion,
 * recovery and duplicate delivery read the same row. Only isolated fixture databases create and use it.
 */
export async function ensureProviderLifecycleFixtureAttempts(db: AppDatabase): Promise<void> {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS neo_provider_fixture_attempts (
      attempt_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      revision_id TEXT NOT NULL,
      operation_key TEXT NOT NULL,
      revocation_fence INTEGER NOT NULL CHECK (revocation_fence >= 0),
      original_attempt TEXT NOT NULL,
      receipt_reference TEXT,
      outcome TEXT,
      units INTEGER NOT NULL DEFAULT 1 CHECK (units = 1),
      cost_status TEXT NOT NULL DEFAULT 'unknown' CHECK (cost_status = 'unknown'),
      created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
      UNIQUE (workspace_id, target_id, operation_key, original_attempt, revision_id)
    )`);
}

export async function recordFixtureAttemptStart(db: AppDatabase, input: {
  attemptId: string; workspaceId: string; targetId: string; revisionId: string;
  operationKey: string; revocationFence: number; originalAttempt: string;
}): Promise<void> {
  await db.execute(`
    INSERT INTO neo_provider_fixture_attempts
      (attempt_id, workspace_id, target_id, revision_id, operation_key, revocation_fence, original_attempt)
    VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [input.attemptId, input.workspaceId, input.targetId, input.revisionId, input.operationKey,
      input.revocationFence, input.originalAttempt]);
}

export async function countFixtureAttempts(db: AppDatabase): Promise<number> {
  const row = await db.queryOne<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM neo_provider_fixture_attempts");
  return Number(row?.count ?? "0");
}
