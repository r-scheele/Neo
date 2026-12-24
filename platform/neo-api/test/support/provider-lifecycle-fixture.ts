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
      workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE CASCADE,
      actor_user_id TEXT,
      subject_user_id TEXT,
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
  await ensureProviderLifecycleFixtureGrants(db);
  // The fixture owns its synthetic rows, so participant erasure removes their usage, receipts and grants with them.
  await db.execute(`
    CREATE OR REPLACE FUNCTION neo_provider_fixture_erase_participant() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      DELETE FROM neo_provider_fixture_attempts WHERE actor_user_id = NEW.id OR subject_user_id = NEW.id;
      DELETE FROM neo_provider_fixture_grants WHERE actor_user_id = NEW.id;
      RETURN NEW;
    END $$`);
  await db.execute(`
    CREATE OR REPLACE TRIGGER neo_provider_fixture_erase_participant AFTER UPDATE OF identity_state ON users
    FOR EACH ROW WHEN (OLD.identity_state IS DISTINCT FROM NEW.identity_state AND NEW.identity_state = 'erased')
    EXECUTE FUNCTION neo_provider_fixture_erase_participant()`);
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

/** Synthetic, revocable consent and recovery grants for the fixture. Only isolated fixture databases create them. */
export async function ensureProviderLifecycleFixtureGrants(db: AppDatabase): Promise<void> {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS neo_provider_fixture_grants (
      workspace_id TEXT NOT NULL REFERENCES neo_workspaces(id) ON DELETE CASCADE,
      actor_user_id TEXT NOT NULL,
      authority TEXT NOT NULL CHECK (authority IN ('execute', 'recover')),
      generation INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1),
      revoked_at TIMESTAMPTZ,
      PRIMARY KEY (workspace_id, actor_user_id, authority)
    )`);
}

type FixtureGrant = { workspaceId: string; actorUserId: string; authority: "execute" | "recover" };

export async function grantFixtureAuthority(db: AppDatabase, input: FixtureGrant): Promise<void> {
  await db.execute(`
    INSERT INTO neo_provider_fixture_grants (workspace_id, actor_user_id, authority) VALUES ($1, $2, $3)
    ON CONFLICT (workspace_id, actor_user_id, authority) DO UPDATE SET revoked_at = NULL`,
    [input.workspaceId, input.actorUserId, input.authority]);
}

export async function revokeFixtureAuthority(db: AppDatabase, input: FixtureGrant): Promise<void> {
  await db.execute(`
    UPDATE neo_provider_fixture_grants SET revoked_at = clock_timestamp()
    WHERE workspace_id = $1 AND actor_user_id = $2 AND authority = $3`,
    [input.workspaceId, input.actorUserId, input.authority]);
}
