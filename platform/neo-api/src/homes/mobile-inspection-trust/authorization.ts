import type { AppDatabase } from "../../shared/db";
import type { InspectionActor, InspectionActorRole, ResolvedInspectionActor } from "./types";

/** A failure a caller can act on. The code drives the HTTP status. */
export class InspectionTrustError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "InspectionTrustError";
    this.code = code;
    this.status = status;
  }
}

export const inspectionNotSignedIn = (): InspectionTrustError =>
  new InspectionTrustError("not_signed_in", "Sign in to use inspection and listing trust.", 401);
export const inspectionForbidden = (message = "You cannot act on this inspection record."): InspectionTrustError =>
  new InspectionTrustError("forbidden", message, 403);
export const inspectionNotFound = (message = "That inspection record was not found."): InspectionTrustError =>
  new InspectionTrustError("not_found", message, 404);
export const inspectionConflict = (message: string, code = "conflict"): InspectionTrustError =>
  new InspectionTrustError(code, message, 409);
export const inspectionBadRequest = (message: string): InspectionTrustError =>
  new InspectionTrustError("bad_request", message, 400);

/**
 * Resolves the caller's real roles from the records, never from a claim.
 *
 * A Homes participant becomes an inspection agent only when an active agent
 * record points at them. Staff comes from the shared staff session.
 */
export async function resolveInspectionActor(db: AppDatabase, actor: InspectionActor): Promise<ResolvedInspectionActor> {
  if (!actor.tenantId) throw inspectionNotSignedIn();
  const roles: InspectionActorRole[] = [];
  let agentId: string | undefined;

  if (actor.participantId) {
    const participant = await db.queryOne<{ id: string }>(
      "SELECT id FROM homes_participants WHERE tenant_id = $1 AND id = $2",
      [actor.tenantId, actor.participantId],
    );
    if (!participant) throw inspectionNotSignedIn();
    roles.push("homes_user");
    const agent = await db.queryOne<{ id: string }>(
      "SELECT id FROM homes_inspection_agents WHERE tenant_id = $1 AND participant_id = $2 AND status = 'active' AND approved_at <= $3 AND approval_expires_at > $3",
      [actor.tenantId, actor.participantId, new Date().toISOString()],
    );
    if (agent) {
      agentId = agent.id;
      roles.push("inspection_agent");
    }
  }

  if (actor.staffRole) roles.push("staff_operations");

  return { tenantId: actor.tenantId, participantId: actor.participantId, ...(actor.staffRole ? { staffRole: actor.staffRole, staffUserId: actor.staffUserId } : {}), roles, agentId };
}

export function hasRole(actor: ResolvedInspectionActor, role: InspectionActorRole): boolean {
  return actor.roles.includes(role);
}

export function requireRole(actor: ResolvedInspectionActor, role: InspectionActorRole): void {
  if (!hasRole(actor, role)) {
    if (role === "staff_operations") throw inspectionForbidden("This action is limited to Homes staff.");
    if (role === "inspection_agent") throw inspectionForbidden("Only an inspection agent can do this.");
    throw inspectionForbidden();
  }
}

/** Staff may act for a tenant, but never for a tenant they do not own. */
export function requireStaff(actor: ResolvedInspectionActor): void {
  requireRole(actor, "staff_operations");
  if (!actor.staffRole) throw inspectionForbidden("This action is limited to Homes staff.");
}

export async function requireActiveInspector(db: AppDatabase, actor: ResolvedInspectionActor, now = new Date().toISOString()): Promise<void> {
  requireRole(actor, "inspection_agent");
  const agent = await db.queryOne<{ id: string }>("SELECT id FROM homes_inspection_agents WHERE tenant_id = $1 AND id = $2 AND participant_id = $3 AND status = 'active' AND approved_at <= $4 AND approval_expires_at > $4 FOR SHARE", [actor.tenantId, actor.agentId ?? "", actor.participantId ?? "", now]);
  if (!agent) throw inspectionForbidden("This inspection agent's approval is not active.");
}
