import type { AppDatabase } from "../shared/db";

/**
 * Fixture-owned synthetic ledger access for the reviewed #501 reminder.
 *
 * The table `neo_provider_fixture_attempts` is owned by test support (it only exists on the isolated fixture database).
 * These functions are the fixture adapter's start and read-only receipt lookup: the committed start row is the durable
 * synthetic usage record and the recovery source of truth. A live credential-backed adapter would never touch this module.
 */

export type FixtureAttemptStart = {
  attemptId: string;
  workspaceId: string;
  targetId: string;
  revisionId: string;
  operationKey: string;
  revocationFence: number;
  originalAttempt: string;
};

export async function insertFixtureAttemptStart(db: AppDatabase, input: FixtureAttemptStart): Promise<void> {
  await db.execute(
    `INSERT INTO neo_provider_fixture_attempts
       (attempt_id, workspace_id, target_id, revision_id, operation_key, revocation_fence, original_attempt)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [input.attemptId, input.workspaceId, input.targetId, input.revisionId, input.operationKey,
      input.revocationFence, input.originalAttempt],
  );
}

export async function readFixtureAttemptReceipt(
  db: AppDatabase,
  input: { workspaceId: string; targetId: string; revisionId: string; operationKey: string; originalAttempt: string; revocationFence: number },
): Promise<{ attemptId: string } | undefined> {
  return await db.queryOne<{ attemptId: string }>(
    `SELECT attempt_id AS "attemptId" FROM neo_provider_fixture_attempts
     WHERE workspace_id = $1 AND target_id = $2 AND revision_id = $3 AND operation_key = $4
       AND original_attempt = $5 AND revocation_fence = $6`,
    [input.workspaceId, input.targetId, input.revisionId, input.operationKey, input.originalAttempt, input.revocationFence],
  );
}

/** Workspace erasure: drop the synthetic fixture usage and receipt data for a workspace. */
export async function deleteFixtureAttemptsForWorkspace(db: AppDatabase, workspaceId: string): Promise<number> {
  return Number((await db.execute("DELETE FROM neo_provider_fixture_attempts WHERE workspace_id = $1", [workspaceId])).changes);
}
