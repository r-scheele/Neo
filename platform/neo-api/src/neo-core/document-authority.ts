import type { AppDatabase } from "../shared/db";
import { NeoTenantIsolationError, resolveNeoCoreTenantContext } from "./tenant-isolation";

export async function lockDocumentStaff(db: AppDatabase, workspaceId: string, actorUserId: string): Promise<void> {
  const member = await db.queryOne<{ role_id: string }>(
    "SELECT role_id FROM neo_workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR SHARE",
    [workspaceId, actorUserId],
  );
  if (member) {
    await db.queryOne("SELECT id FROM neo_workspace_roles WHERE workspace_id = $1 AND id = $2 FOR SHARE", [workspaceId, member.role_id]);
  }
  const workspace = await db.queryOne<{ owner_user_id: string }>(
    "SELECT owner_user_id FROM neo_workspaces WHERE id = $1 AND status = 'active' FOR SHARE",
    [workspaceId],
  );
  if (!workspace || (!member && workspace.owner_user_id !== actorUserId)) {
    throw new NeoTenantIsolationError("not_found", "The document request is unavailable.");
  }
}

export async function authorizeDocumentReviewer(
  db: AppDatabase, actorUserId: string, workspaceId: string, definitionId: string, permission: "document.read" | "document.review",
) {
  await lockDocumentStaff(db, workspaceId, actorUserId);
  try {
    return await resolveNeoCoreTenantContext(db, { actorUserId, workspaceId, permission });
  } catch (error) {
    if (!(error instanceof NeoTenantIsolationError) || error.code !== "forbidden") throw error;
    return await resolveNeoCoreTenantContext(db, { actorUserId, workspaceId, permission, scope: { type: "application", ref: definitionId } });
  }
}
