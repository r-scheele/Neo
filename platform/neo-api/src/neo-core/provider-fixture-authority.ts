import type { AppDatabase } from "../shared/db";
import type { AppEnv } from "../shared/env";
import { authorizeNeoWorkspacePermission, NeoMembershipError } from "./membership";

/**
 * Current authority for the reviewed #501 fixture: real workspace membership plus the synthetic, revocable grant
 * that stands for consent and the account generation. Only isolated fixture databases hold the grant table.
 *
 * With `lock`, each owning row is read FOR SHARE in one order (workspace, user, membership, role, grant), so the
 * writer of any of them serializes against a fake start.
 */

export type FixtureAuthorityScope = {
  environment: AppEnv;
  workspaceId: string;
  actorUserId: string;
  lock?: boolean;
};

async function fixtureGrantGeneration(
  db: AppDatabase, input: FixtureAuthorityScope, authority: "execute" | "recover",
): Promise<number | undefined> {
  const grant = await db.queryOne<{ generation: number }>(
    `SELECT generation FROM neo_provider_fixture_grants
     WHERE workspace_id = $1 AND actor_user_id = $2 AND authority = $3 AND revoked_at IS NULL${input.lock ? " FOR SHARE" : ""}`,
    [input.workspaceId, input.actorUserId, authority]);
  return grant?.generation;
}

/** The actor is a current member of an active workspace in this environment with `workspace.read`. */
export async function fixtureMembershipPermits(db: AppDatabase, input: FixtureAuthorityScope): Promise<boolean> {
  const lock = input.lock ? " FOR SHARE" : "";
  const workspace = await db.queryOne<{ owner_user_id: string }>(
    `SELECT owner_user_id FROM neo_workspaces WHERE id = $1 AND status = 'active' AND environment = $2${lock}`,
    [input.workspaceId, input.environment]);
  if (!workspace) return false;
  if (!await db.queryOne(`SELECT id FROM users WHERE id = $1 AND identity_state = 'active'${lock}`, [input.actorUserId])) return false;
  if (input.lock && workspace.owner_user_id !== input.actorUserId) {
    const member = await db.queryOne<{ role_id: string }>(
      "SELECT role_id FROM neo_workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR SHARE",
      [input.workspaceId, input.actorUserId]);
    if (member) await db.queryOne("SELECT id FROM neo_workspace_roles WHERE id = $1 FOR SHARE", [member.role_id]);
  }
  try {
    await authorizeNeoWorkspacePermission(db, {
      actorUserId: input.actorUserId, workspaceId: input.workspaceId, permission: "workspace.read",
    });
    return true;
  } catch (error) {
    if (error instanceof NeoMembershipError) return false;
    throw error;
  }
}

/** The consent generation the actor may execute under now, or undefined when any authority is missing. */
export async function fixtureExecutionGeneration(db: AppDatabase, input: FixtureAuthorityScope): Promise<number | undefined> {
  if (!await fixtureMembershipPermits(db, input)) return undefined;
  return await fixtureGrantGeneration(db, input, "execute");
}

/**
 * A subject who is an erased participant gets no new approval or start. A subject with no user row is not a
 * participant. With `lock`, the user row is read FOR SHARE so a concurrent erasure serializes against the start.
 */
export async function fixtureSubjectPermits(db: AppDatabase, subjectId: string, lock = false): Promise<boolean> {
  const user = await db.queryOne<{ identity_state: string }>(
    `SELECT identity_state FROM users WHERE id = $1${lock ? " FOR SHARE" : ""}`, [subjectId]);
  return user?.identity_state !== "erased";
}

/** Recovery is its own authority: withdrawing execution consent or stopping dispatch does not grant or remove it. */
export async function fixtureRecoveryPermits(db: AppDatabase, input: FixtureAuthorityScope): Promise<boolean> {
  if (!await db.queryOne(
    `SELECT id FROM neo_workspaces WHERE id = $1 AND environment = $2${input.lock ? " FOR SHARE" : ""}`,
    [input.workspaceId, input.environment])) return false;
  return await fixtureGrantGeneration(db, input, "recover") !== undefined;
}

/** An operator recovers with current membership and their own recovery grant. */
export async function fixtureOperatorRecoveryPermits(db: AppDatabase, input: FixtureAuthorityScope): Promise<boolean> {
  return await fixtureMembershipPermits(db, input) && await fixtureRecoveryPermits(db, input);
}
