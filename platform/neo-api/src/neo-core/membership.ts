import { createHash, randomBytes, randomUUID } from "node:crypto";

import { insertNeoCoreAuditLog } from "./workspace-audit";
import { meterNeoSandboxOperation, NeoBillingEntitlementError } from "./workspace-billing";
import type { AppDatabase } from "../shared/db";

export const NEO_WORKSPACE_PERMISSIONS = [
  "workspace.read",
  "workspace.manage_members",
  "workspace.manage_roles",
  "workspace.manage_billing",
  "workspace.view_audit",
  "programme.read",
  "programme.manage",
  "submission.read",
  "submission.review",
  "submission.approve",
  "payment.read",
  "payment.manage",
  "payment.refund_approve",
  "document.read",
  "document.review",
  "customer.read",
  "customer.message",
  "verification.request",
  "verification.read",
  "verification.review",
  "verification.erase",
] as const;
export type NeoWorkspacePermission = (typeof NEO_WORKSPACE_PERMISSIONS)[number];

export const NEO_WORKSPACE_SCOPE_TYPES = ["workspace", "branch", "application"] as const;
export type NeoWorkspaceScopeType = (typeof NEO_WORKSPACE_SCOPE_TYPES)[number];
export type NeoWorkspaceScope = { type: NeoWorkspaceScopeType; ref: string };

export const NEO_WORKSPACE_ROLE_TEMPLATES: ReadonlyArray<{
  key: string;
  name: string;
  permissions: readonly NeoWorkspacePermission[];
}> = [
  { key: "owner", name: "Owner", permissions: NEO_WORKSPACE_PERMISSIONS },
  {
    key: "administrator",
    name: "Administrator",
    permissions: [
      "workspace.read", "workspace.manage_members", "workspace.manage_roles", "workspace.manage_billing", "workspace.view_audit",
      "programme.read", "programme.manage", "submission.read", "submission.review", "submission.approve",
      "payment.read", "document.read", "document.review", "customer.read", "customer.message",
    ],
  },
  {
    key: "finance",
    name: "Finance officer",
    permissions: ["workspace.read", "programme.read", "submission.read", "payment.read", "payment.manage", "payment.refund_approve"],
  },
  {
    key: "branch_manager",
    name: "Branch manager",
    permissions: [
      "workspace.read", "programme.read", "programme.manage", "submission.read", "submission.review", "submission.approve",
      "payment.read", "document.read", "document.review", "customer.read", "customer.message",
    ],
  },
  {
    key: "reviewer",
    name: "Reviewer",
    permissions: ["workspace.read", "programme.read", "submission.read", "submission.review", "submission.approve", "document.read", "document.review"],
  },
  {
    key: "coordinator",
    name: "Coordinator",
    permissions: ["workspace.read", "programme.read", "submission.read", "document.read", "payment.read", "customer.read", "customer.message"],
  },
  { key: "customer", name: "Customer or participant", permissions: [] },
];
const SYSTEM_ROLE_KEYS = new Set(NEO_WORKSPACE_ROLE_TEMPLATES.map((template) => template.key));

export const NEO_WORKSPACE_ROLE_ENTITY_TYPE = "neo_workspace_role";
export const NEO_WORKSPACE_MEMBER_ENTITY_TYPE = "neo_workspace_member";
export const NEO_WORKSPACE_INVITATION_ENTITY_TYPE = "neo_workspace_invitation";
export const NEO_MEMBERSHIP_ACTIONS = {
  roleCreated: "neo.workspace_role.created",
  roleUpdated: "neo.workspace_role.updated",
  invitationCreated: "neo.workspace_invitation.created",
  invitationAccepted: "neo.workspace_invitation.accepted",
  invitationRevoked: "neo.workspace_invitation.revoked",
  memberAdded: "neo.workspace_member.added",
  memberRoleChanged: "neo.workspace_member.role_changed",
  memberSuspended: "neo.workspace_member.suspended",
  memberReactivated: "neo.workspace_member.reactivated",
  memberRevoked: "neo.workspace_member.revoked",
} as const;

export type NeoWorkspaceMemberStatus = "active" | "suspended" | "revoked";
export type NeoWorkspaceInvitationStatus = "pending" | "accepted" | "revoked" | "expired";

export type NeoWorkspaceRoleRecord = {
  id: string;
  workspaceId: string;
  key: string;
  name: string;
  permissions: NeoWorkspacePermission[];
  isSystem: boolean;
  createdByUserId?: string;
  createdAt: string;
  updatedAt: string;
};

export type NeoWorkspaceMemberRecord = {
  id: string;
  workspaceId: string;
  userId: string;
  roleId: string;
  roleKey: string;
  status: NeoWorkspaceMemberStatus;
  invitedByUserId?: string;
  joinedAt: string;
  updatedAt: string;
  scopes: NeoWorkspaceScope[];
};

export type NeoWorkspaceInvitationRecord = {
  id: string;
  workspaceId: string;
  invitedPhoneNumber: string;
  invitedByUserId: string;
  roleId: string;
  roleKey: string;
  scopes: NeoWorkspaceScope[];
  status: NeoWorkspaceInvitationStatus;
  expiresAt: string;
  acceptedByUserId?: string;
  acceptedAt?: string;
  revokedAt?: string;
  createdAt: string;
  updatedAt: string;
};

type RoleRow = {
  id: string; workspace_id: string; key: string; name: string; permissions_json: string;
  is_system: number; created_by_user_id: string | null; created_at: string; updated_at: string;
};
type MemberRow = {
  id: string; workspace_id: string; user_id: string; role_id: string; status: NeoWorkspaceMemberStatus;
  invited_by_user_id: string | null; joined_at: string; updated_at: string;
  seat_revision: number;
};
type MemberJoinRow = MemberRow & { role_key: string; permissions_json: string };
type InvitationRow = {
  id: string; workspace_id: string; invited_phone_number: string; invited_by_user_id: string; role_id: string;
  scopes_json: string; token_hash: string; status: NeoWorkspaceInvitationStatus; expires_at: string;
  accepted_by_user_id: string | null; accepted_at: string | null; revoked_at: string | null;
  created_at: string; updated_at: string;
};
type InvitationJoinRow = InvitationRow & { role_key: string };

export type NeoWorkspaceAuthorization = {
  actorUserId: string;
  workspaceId: string;
  memberId: string | null;
  roleId: string | null;
  roleKey: string;
  permissions: NeoWorkspacePermission[];
  scopes: NeoWorkspaceScope[];
  owner: boolean;
};

export type NeoMembershipErrorCode =
  | "invalid_input"
  | "actor_not_found"
  | "not_found"
  | "forbidden"
  | "conflict"
  | "invalid_token"
  | "owner_protected"
  | "sod_violation";

export class NeoMembershipError extends Error {
  constructor(public readonly code: NeoMembershipErrorCode, message: string) {
    super(message);
    this.name = "NeoMembershipError";
  }
}

export async function seedNeoWorkspaceMembership(db: AppDatabase, input: { workspaceId: string; ownerUserId: string; now?: string }): Promise<void> {
  const workspaceId = requiredText(input.workspaceId, "Workspace id", 200);
  const ownerUserId = requiredText(input.ownerUserId, "Owner user id", 200);
  const now = validateNow(input.now);
  for (const template of NEO_WORKSPACE_ROLE_TEMPLATES) {
    await db.execute(
      `INSERT INTO neo_workspace_roles (
        id, workspace_id, key, name, permissions_json, is_system, created_by_user_id, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, 1, NULL, $6, $6)
      ON CONFLICT (workspace_id, key) DO NOTHING`,
      [randomUUID(), workspaceId, template.key, template.name, JSON.stringify(template.permissions), now],
    );
  }
  const ownerRole = await db.queryOne<{ id: string }>(
    "SELECT id FROM neo_workspace_roles WHERE workspace_id = $1 AND key = 'owner'",
    [workspaceId],
  );
  if (!ownerRole) throw new NeoMembershipError("not_found", "Owner role not found.");
  const existing = await db.queryOne<{ id: string }>(
    "SELECT id FROM neo_workspace_members WHERE workspace_id = $1 AND user_id = $2",
    [workspaceId, ownerUserId],
  );
  const memberId = existing?.id ?? randomUUID();
  if (!existing) {
    await db.execute(
      `INSERT INTO neo_workspace_members (
        id, workspace_id, user_id, role_id, status, invited_by_user_id, joined_at, updated_at
      ) VALUES ($1, $2, $3, $4, 'active', NULL, $5, $5)`,
      [memberId, workspaceId, ownerUserId, ownerRole.id, now],
    );
  }
  await db.execute(
    "INSERT INTO neo_workspace_member_scopes (member_id, scope_type, scope_ref) VALUES ($1, 'workspace', $2) ON CONFLICT DO NOTHING",
    [memberId, workspaceId],
  );
}

export async function authorizeNeoWorkspacePermission(db: AppDatabase, input: {
  actorUserId: string;
  workspaceId: string;
  permission: NeoWorkspacePermission;
  scope?: NeoWorkspaceScope;
  initiatedByUserId?: string;
}): Promise<NeoWorkspaceAuthorization> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "permission", "scope", "initiatedByUserId"]), "Workspace authorization");
  const actorUserId = requiredText(input.actorUserId, "Actor user id", 200);
  const workspaceId = requiredText(input.workspaceId, "Workspace id", 200);
  if (!NEO_WORKSPACE_PERMISSIONS.includes(input.permission)) {
    throw new NeoMembershipError("invalid_input", "Unknown workspace permission.");
  }
  const scope = input.scope === undefined ? undefined : validateScope(input.scope, workspaceId);
  const workspace = await db.queryOne<{ id: string; owner_user_id: string }>(
    "SELECT id, owner_user_id FROM neo_workspaces WHERE id = $1",
    [workspaceId],
  );
  if (!workspace) throw new NeoMembershipError("forbidden", "Access denied.");
  const isOwner = workspace.owner_user_id === actorUserId;
  if (input.permission === "payment.refund_approve") {
    if (!input.initiatedByUserId) {
      throw new NeoMembershipError("invalid_input", "Refund approval requires the initiating actor for separation of duties.");
    }
    if (input.initiatedByUserId === actorUserId) {
      throw new NeoMembershipError("sod_violation", "The initiator cannot approve their own refund.");
    }
  }
  if (isOwner) {
    return {
      actorUserId, workspaceId,
      memberId: (await db.queryOne<{ id: string }>("SELECT id FROM neo_workspace_members WHERE workspace_id = $1 AND user_id = $2", [workspaceId, actorUserId]))?.id ?? null,
      roleId: (await db.queryOne<{ id: string }>("SELECT id FROM neo_workspace_roles WHERE workspace_id = $1 AND key = 'owner'", [workspaceId]))?.id ?? null,
      roleKey: "owner",
      permissions: [...NEO_WORKSPACE_PERMISSIONS],
      scopes: [{ type: "workspace", ref: workspaceId }],
      owner: true,
    };
  }
  // Read the role and scopes from one snapshot so a concurrent membership
  // change cannot combine the previous role with newly granted scopes.
  const member = await db.queryOne<MemberJoinRow & { scopes: NeoWorkspaceScope[] }>(
    `SELECT m.*, r.key AS role_key, r.permissions_json,
            COALESCE((
              SELECT jsonb_agg(jsonb_build_object('type', scope_type, 'ref', scope_ref)
                               ORDER BY scope_type, scope_ref)
              FROM neo_workspace_member_scopes WHERE member_id = m.id
            ), '[]'::jsonb) AS scopes
     FROM neo_workspace_members m
     JOIN neo_workspace_roles r ON r.id = m.role_id AND r.workspace_id = m.workspace_id
     WHERE m.workspace_id = $1 AND m.user_id = $2`,
    [workspaceId, actorUserId],
  );
  if (!member || member.status !== "active") throw new NeoMembershipError("forbidden", "Access denied.");
  if (member.role_key === "owner") throw new NeoMembershipError("forbidden", "Access denied.");
  const permissions = parsePermissions(member.permissions_json);
  if (!permissions.includes(input.permission)) throw new NeoMembershipError("forbidden", "Access denied.");
  const scopes = member.scopes;
  const workspaceScope: NeoWorkspaceScope = { type: "workspace", ref: workspaceId };
  if (scope) {
    const allowed = scopes.some((candidate) => candidate.type === "workspace" && candidate.ref === workspaceId)
      || scopes.some((candidate) => candidate.type === scope.type && candidate.ref === scope.ref);
    if (!allowed) throw new NeoMembershipError("forbidden", "Access denied.");
  } else if (!scopes.some((candidate) => candidate.type === "workspace" && candidate.ref === workspaceId)) {
    throw new NeoMembershipError("forbidden", "Workspace-wide scope is required.");
  }
  return {
    actorUserId, workspaceId,
    memberId: member.id, roleId: member.role_id, roleKey: member.role_key,
    permissions, scopes, owner: false,
  };
}

export async function listNeoWorkspaceRoles(db: AppDatabase, input: { actorUserId: string; workspaceId: string }): Promise<NeoWorkspaceRoleRecord[]> {
  const actor = await authorizeNeoWorkspacePermission(db, { actorUserId: input.actorUserId, workspaceId: input.workspaceId, permission: "workspace.read" });
  return await loadNeoWorkspaceRoles(db, actor.workspaceId);
}

export async function listNeoProgrammeRoles(db: AppDatabase, input: { actorUserId: string; workspaceId: string }): Promise<NeoWorkspaceRoleRecord[]> {
  const actor = await authorizeNeoWorkspacePermission(db, { ...input, permission: "programme.manage" });
  return await loadNeoWorkspaceRoles(db, actor.workspaceId);
}

async function loadNeoWorkspaceRoles(db: AppDatabase, workspaceId: string): Promise<NeoWorkspaceRoleRecord[]> {
  const rows = await db.query<RoleRow>(
    "SELECT * FROM neo_workspace_roles WHERE workspace_id = $1 ORDER BY is_system DESC, key ASC",
    [workspaceId],
  );
  return rows.map(mapRoleRow);
}

export async function createNeoWorkspaceRole(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; key: string; name: string;
  permissions: readonly NeoWorkspacePermission[]; now?: string;
}): Promise<NeoWorkspaceRoleRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "key", "name", "permissions", "now"]), "Workspace role creation");
  const actor = await authorizeNeoWorkspacePermission(db, { actorUserId: input.actorUserId, workspaceId: input.workspaceId, permission: "workspace.manage_roles" });
  const key = validateCustomRoleKey(input.key);
  const name = requiredText(input.name, "Role name", 80);
  const permissions = validatePermissions(input.permissions);
  if (!permissions.every((permission) => actor.permissions.includes(permission))) {
    throw new NeoMembershipError("forbidden", "Cannot grant permissions you do not hold.");
  }
  const now = validateNow(input.now);
  const id = randomUUID();
  try {
    return await db.transaction(async (transaction) => {
      const existing = await transaction.queryOne<{ id: string }>("SELECT id FROM neo_workspace_roles WHERE workspace_id = $1 AND key = $2", [actor.workspaceId, key]);
      if (existing) throw new NeoMembershipError("conflict", "A role with this key already exists.");
      await transaction.execute(
        `INSERT INTO neo_workspace_roles (id, workspace_id, key, name, permissions_json, is_system, created_by_user_id, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 0, $6, $7, $7)`,
        [id, actor.workspaceId, key, name, JSON.stringify(permissions), actor.actorUserId, now],
      );
      const record = mapRoleRow(await loadRoleRow(transaction, actor.workspaceId, id));
      await insertNeoCoreAuditLog(transaction, actor.workspaceId, {
        actor: { actorType: "user", actorId: actor.actorUserId },
        action: NEO_MEMBERSHIP_ACTIONS.roleCreated,
        entityType: NEO_WORKSPACE_ROLE_ENTITY_TYPE,
        entityId: id,
        before: null,
        after: roleAuditSnapshot(record),
      });
      return record;
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new NeoMembershipError("conflict", "A role with this key already exists.");
    throw error;
  }
}

export async function updateNeoWorkspaceRole(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; roleId: string; name?: string;
  permissions?: readonly NeoWorkspacePermission[]; now?: string;
}): Promise<NeoWorkspaceRoleRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "roleId", "name", "permissions", "now"]), "Workspace role update");
  const actor = await authorizeNeoWorkspacePermission(db, { actorUserId: input.actorUserId, workspaceId: input.workspaceId, permission: "workspace.manage_roles" });
  const roleId = requiredText(input.roleId, "Role id", 200);
  const now = validateNow(input.now);
  return await db.transaction(async (transaction) => {
    const row = await transaction.queryOne<RoleRow>("SELECT * FROM neo_workspace_roles WHERE workspace_id = $1 AND id = $2 FOR UPDATE", [actor.workspaceId, roleId]);
    if (!row) throw new NeoMembershipError("not_found", "Role not found.");
    if (row.key === "owner") throw new NeoMembershipError("owner_protected", "The owner role cannot be changed.");
    const before = mapRoleRow(row);
    const name = input.name === undefined ? before.name : requiredText(input.name, "Role name", 80);
    const permissions = input.permissions === undefined ? before.permissions : validatePermissions(input.permissions);
    if (!permissions.every((permission) => actor.permissions.includes(permission))) {
      throw new NeoMembershipError("forbidden", "Cannot grant permissions you do not hold.");
    }
    await transaction.execute(
      "UPDATE neo_workspace_roles SET name = $1, permissions_json = $2, updated_at = $3 WHERE workspace_id = $4 AND id = $5",
      [name, JSON.stringify(permissions), now, actor.workspaceId, roleId],
    );
    const updated = mapRoleRow(await loadRoleRow(transaction, actor.workspaceId, roleId));
    await insertNeoCoreAuditLog(transaction, actor.workspaceId, {
      actor: { actorType: "user", actorId: actor.actorUserId },
      action: NEO_MEMBERSHIP_ACTIONS.roleUpdated,
      entityType: NEO_WORKSPACE_ROLE_ENTITY_TYPE,
      entityId: roleId,
      before: roleAuditSnapshot(before),
      after: roleAuditSnapshot(updated),
    });
    return updated;
  });
}

export async function createNeoWorkspaceInvitation(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; invitedPhoneNumber: string; roleKey: string;
  scopes?: readonly NeoWorkspaceScope[]; expiresAt: string; now?: string;
}): Promise<{ invitation: NeoWorkspaceInvitationRecord; token: string }> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "invitedPhoneNumber", "roleKey", "scopes", "expiresAt", "now"]), "Workspace invitation creation");
  const actor = await authorizeNeoWorkspacePermission(db, { actorUserId: input.actorUserId, workspaceId: input.workspaceId, permission: "workspace.manage_members" });
  const invitedPhoneNumber = validatePhoneNumber(input.invitedPhoneNumber);
  const roleKey = validateRoleKey(input.roleKey);
  if (roleKey === "owner") throw new NeoMembershipError("owner_protected", "The owner role cannot be invited.");
  const scopes = input.scopes === undefined
    ? [{ type: "workspace" as const, ref: actor.workspaceId }]
    : validateScopes(input.scopes, actor.workspaceId);
  const now = validateNow(input.now);
  const expiresAt = validateInvitationExpiry(input.expiresAt, now);
  const token = randomBytes(32).toString("base64url");
  const tokenHash = hashInvitationToken(token);
  const id = randomUUID();
  return await db.transaction(async (transaction) => {
    const role = await transaction.queryOne<RoleRow>("SELECT * FROM neo_workspace_roles WHERE workspace_id = $1 AND key = $2", [actor.workspaceId, roleKey]);
    if (!role) throw new NeoMembershipError("not_found", "Role not found.");
    if (!parsePermissions(role.permissions_json).every((permission) => actor.permissions.includes(permission))) {
      throw new NeoMembershipError("forbidden", "Cannot invite a role with permissions you do not hold.");
    }
    const existingMember = await transaction.queryOne<{ id: string }>(
      `SELECT m.id FROM neo_workspace_members m JOIN users u ON u.id = m.user_id
       WHERE m.workspace_id = $1 AND u.phone_number = $2 AND m.status = 'active'`,
      [actor.workspaceId, invitedPhoneNumber],
    );
    if (existingMember) throw new NeoMembershipError("conflict", "This phone is already an active workspace member.");
    await transaction.execute(
      `INSERT INTO neo_workspace_invitations (
        id, workspace_id, invited_phone_number, invited_by_user_id, role_id, scopes_json, token_hash,
        status, expires_at, accepted_by_user_id, accepted_at, revoked_at, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, NULL, NULL, NULL, $9, $9)`,
      [id, actor.workspaceId, invitedPhoneNumber, actor.actorUserId, role.id, JSON.stringify(scopes), tokenHash, expiresAt, now],
    );
    const record = mapInvitationRow(await loadInvitationRow(transaction, actor.workspaceId, id));
    await insertNeoCoreAuditLog(transaction, actor.workspaceId, {
      actor: { actorType: "user", actorId: actor.actorUserId },
      action: NEO_MEMBERSHIP_ACTIONS.invitationCreated,
      entityType: NEO_WORKSPACE_INVITATION_ENTITY_TYPE,
      entityId: id,
      before: null,
      after: invitationAuditSnapshot(record),
    });
    return { invitation: record, token };
  });
}

export async function acceptNeoWorkspaceInvitation(db: AppDatabase, input: {
  actorUserId: string; token: string; now?: string;
}): Promise<{ member: NeoWorkspaceMemberRecord; invitation: NeoWorkspaceInvitationRecord }> {
  assertKnownKeys(input, new Set(["actorUserId", "token", "now"]), "Workspace invitation acceptance");
  const actorUserId = requiredText(input.actorUserId, "Actor user id", 200);
  if (typeof input.token !== "string" || input.token.trim().length < 20 || input.token.length > 200) {
    throw new NeoMembershipError("invalid_token", "Invitation is invalid or expired.");
  }
  const now = validateNow(input.now);
  const tokenHash = hashInvitationToken(input.token.trim());
  return await db.transaction(async (transaction) => {
    const actor = await transaction.queryOne<{ id: string; phone_number: string }>("SELECT id, phone_number FROM users WHERE id = $1", [actorUserId]);
    if (!actor) throw new NeoMembershipError("actor_not_found", "Actor user not found.");
    const invitation = await transaction.queryOne<InvitationJoinRow>(
      `SELECT i.*, r.key AS role_key FROM neo_workspace_invitations i
       JOIN neo_workspace_roles r ON r.id = i.role_id AND r.workspace_id = i.workspace_id
       WHERE i.token_hash = $1 FOR UPDATE OF i`,
      [tokenHash],
    );
    if (!invitation || invitation.status !== "pending" || invitation.expires_at <= now || invitation.invited_phone_number !== actor.phone_number || invitation.role_key === "owner") {
      throw new NeoMembershipError("invalid_token", "Invitation is invalid or expired.");
    }
    const existing = await transaction.queryOne<{ id: string }>(
      "SELECT id FROM neo_workspace_members WHERE workspace_id = $1 AND user_id = $2",
      [invitation.workspace_id, actorUserId],
    );
    if (existing) throw new NeoMembershipError("conflict", "User is already a workspace member.");
    const scopes = parseStoredScopes(invitation.scopes_json, invitation.workspace_id);
    const quota = await meterNeoSandboxOperation(transaction, {
      workspaceId: invitation.workspace_id, source: "neo_member_invitation", operationId: invitation.id,
      metric: "team_seats", delta: 1,
    }, () => new Date(now));
    if (quota && !quota.allowed) throw new NeoBillingEntitlementError(quota.reason);
    const memberId = randomUUID();
    await transaction.execute(
      `INSERT INTO neo_workspace_members (
        id, workspace_id, user_id, role_id, status, invited_by_user_id, joined_at, updated_at
      ) VALUES ($1, $2, $3, $4, 'active', $5, $6, $6)`,
      [memberId, invitation.workspace_id, actorUserId, invitation.role_id, invitation.invited_by_user_id, now],
    );
    await replaceMemberScopes(transaction, memberId, scopes);
    await transaction.execute(
      `UPDATE neo_workspace_invitations SET status = 'accepted', accepted_by_user_id = $1, accepted_at = $2, updated_at = $2
       WHERE id = $3 AND status = 'pending'`,
      [actorUserId, now, invitation.id],
    );
    const member = await loadMemberRecord(transaction, invitation.workspace_id, memberId);
    const acceptedInvitation = mapInvitationRow(await loadInvitationRow(transaction, invitation.workspace_id, invitation.id));
    await insertNeoCoreAuditLog(transaction, invitation.workspace_id, {
      actor: { actorType: "user", actorId: actorUserId },
      action: NEO_MEMBERSHIP_ACTIONS.invitationAccepted,
      entityType: NEO_WORKSPACE_INVITATION_ENTITY_TYPE,
      entityId: invitation.id,
      before: invitationAuditSnapshot(mapInvitationRow(invitation)),
      after: invitationAuditSnapshot(acceptedInvitation),
    });
    await insertNeoCoreAuditLog(transaction, invitation.workspace_id, {
      actor: { actorType: "user", actorId: actorUserId },
      action: NEO_MEMBERSHIP_ACTIONS.memberAdded,
      entityType: NEO_WORKSPACE_MEMBER_ENTITY_TYPE,
      entityId: member.id,
      before: null,
      after: memberAuditSnapshot(member),
    });
    return { member, invitation: acceptedInvitation };
  });
}

export async function revokeNeoWorkspaceInvitation(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; invitationId: string; now?: string;
}): Promise<NeoWorkspaceInvitationRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "invitationId", "now"]), "Workspace invitation revocation");
  const actor = await authorizeNeoWorkspacePermission(db, { actorUserId: input.actorUserId, workspaceId: input.workspaceId, permission: "workspace.manage_members" });
  const invitationId = requiredText(input.invitationId, "Invitation id", 200);
  const now = validateNow(input.now);
  return await db.transaction(async (transaction) => {
    const row = await transaction.queryOne<InvitationJoinRow>(
      `SELECT i.*, r.key AS role_key FROM neo_workspace_invitations i
       JOIN neo_workspace_roles r ON r.id = i.role_id AND r.workspace_id = i.workspace_id
       WHERE i.workspace_id = $1 AND i.id = $2 FOR UPDATE OF i`,
      [actor.workspaceId, invitationId],
    );
    if (!row) throw new NeoMembershipError("not_found", "Invitation not found.");
    const before = mapInvitationRow(row);
    if (before.status === "accepted") throw new NeoMembershipError("conflict", "Accepted invitations cannot be revoked.");
    if (before.status === "revoked") return before;
    await transaction.execute(
      "UPDATE neo_workspace_invitations SET status = 'revoked', revoked_at = $1, updated_at = $1 WHERE workspace_id = $2 AND id = $3",
      [now, actor.workspaceId, invitationId],
    );
    const updated = mapInvitationRow(await loadInvitationRow(transaction, actor.workspaceId, invitationId));
    await insertNeoCoreAuditLog(transaction, actor.workspaceId, {
      actor: { actorType: "user", actorId: actor.actorUserId },
      action: NEO_MEMBERSHIP_ACTIONS.invitationRevoked,
      entityType: NEO_WORKSPACE_INVITATION_ENTITY_TYPE,
      entityId: invitationId,
      before: invitationAuditSnapshot(before),
      after: invitationAuditSnapshot(updated),
    });
    return updated;
  });
}

export async function listNeoWorkspaceInvitations(db: AppDatabase, input: { actorUserId: string; workspaceId: string }): Promise<NeoWorkspaceInvitationRecord[]> {
  const actor = await authorizeNeoWorkspacePermission(db, { actorUserId: input.actorUserId, workspaceId: input.workspaceId, permission: "workspace.manage_members" });
  const rows = await db.query<InvitationJoinRow>(
    `SELECT i.*, r.key AS role_key FROM neo_workspace_invitations i
     JOIN neo_workspace_roles r ON r.id = i.role_id AND r.workspace_id = i.workspace_id
     WHERE i.workspace_id = $1 ORDER BY i.created_at DESC, i.id ASC`,
    [actor.workspaceId],
  );
  return rows.map(mapInvitationRow);
}

export async function listNeoWorkspaceMembers(db: AppDatabase, input: { actorUserId: string; workspaceId: string }): Promise<NeoWorkspaceMemberRecord[]> {
  const actor = await authorizeNeoWorkspacePermission(db, { actorUserId: input.actorUserId, workspaceId: input.workspaceId, permission: "workspace.read" });
  const members = await db.query<MemberJoinRow>(
    `SELECT m.*, r.key AS role_key, r.permissions_json
     FROM neo_workspace_members m
     JOIN neo_workspace_roles r ON r.id = m.role_id AND r.workspace_id = m.workspace_id
     WHERE m.workspace_id = $1 ORDER BY m.joined_at ASC, m.id ASC`,
    [actor.workspaceId],
  );
  const result: NeoWorkspaceMemberRecord[] = [];
  for (const member of members) result.push(await mapMemberJoinRow(db, member));
  return result;
}

export async function changeNeoWorkspaceMemberRole(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; memberId: string; roleKey: string;
  scopes?: readonly NeoWorkspaceScope[]; now?: string;
}): Promise<NeoWorkspaceMemberRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "memberId", "roleKey", "scopes", "now"]), "Workspace member role change");
  const actor = await authorizeNeoWorkspacePermission(db, { actorUserId: input.actorUserId, workspaceId: input.workspaceId, permission: "workspace.manage_members" });
  const memberId = requiredText(input.memberId, "Member id", 200);
  const roleKey = validateRoleKey(input.roleKey);
  if (roleKey === "owner") throw new NeoMembershipError("owner_protected", "The owner role cannot be assigned.");
  const now = validateNow(input.now);
  return await db.transaction(async (transaction) => {
    const target = await transaction.queryOne<MemberJoinRow & { owner_user_id: string }>(
      `SELECT m.*, r.key AS role_key, r.permissions_json, w.owner_user_id
       FROM neo_workspace_members m
       JOIN neo_workspace_roles r ON r.id = m.role_id AND r.workspace_id = m.workspace_id
       JOIN neo_workspaces w ON w.id = m.workspace_id
       WHERE m.workspace_id = $1 AND m.id = $2 FOR UPDATE OF m`,
      [actor.workspaceId, memberId],
    );
    if (!target) throw new NeoMembershipError("not_found", "Member not found.");
    if (target.user_id === target.owner_user_id || target.role_key === "owner") {
      throw new NeoMembershipError("owner_protected", "The workspace owner role is protected.");
    }
    if (target.user_id === actor.actorUserId) throw new NeoMembershipError("forbidden", "You cannot change your own role.");
    const role = await transaction.queryOne<RoleRow>(
      "SELECT * FROM neo_workspace_roles WHERE workspace_id = $1 AND key = $2",
      [actor.workspaceId, roleKey],
    );
    if (!role) throw new NeoMembershipError("not_found", "Role not found.");
    const permissions = parsePermissions(role.permissions_json);
    if (!permissions.every((permission) => actor.permissions.includes(permission))) {
      throw new NeoMembershipError("forbidden", "Cannot assign a role with permissions you do not hold.");
    }
    const scopes = input.scopes === undefined ? await loadMemberScopes(transaction, memberId) : validateScopes(input.scopes, actor.workspaceId);
    const before = await mapMemberJoinRow(transaction, target);
    await transaction.execute(
      "UPDATE neo_workspace_members SET role_id = $1, updated_at = $2 WHERE workspace_id = $3 AND id = $4",
      [role.id, now, actor.workspaceId, memberId],
    );
    if (input.scopes !== undefined) {
      await transaction.execute("DELETE FROM neo_workspace_member_scopes WHERE member_id = $1", [memberId]);
      await replaceMemberScopes(transaction, memberId, scopes);
    }
    const updatedRow = await transaction.queryOne<MemberJoinRow>(
      `SELECT m.*, r.key AS role_key, r.permissions_json
       FROM neo_workspace_members m
       JOIN neo_workspace_roles r ON r.id = m.role_id AND r.workspace_id = m.workspace_id
       WHERE m.workspace_id = $1 AND m.id = $2`,
      [actor.workspaceId, memberId],
    );
    if (!updatedRow) throw new NeoMembershipError("not_found", "Member not found.");
    const updated = await mapMemberJoinRow(transaction, updatedRow);
    await insertNeoCoreAuditLog(transaction, actor.workspaceId, {
      actor: { actorType: "user", actorId: actor.actorUserId },
      action: NEO_MEMBERSHIP_ACTIONS.memberRoleChanged,
      entityType: NEO_WORKSPACE_MEMBER_ENTITY_TYPE,
      entityId: memberId,
      before: memberAuditSnapshot(before),
      after: memberAuditSnapshot(updated),
    });
    return updated;
  });
}

export async function suspendNeoWorkspaceMember(db: AppDatabase, input: { actorUserId: string; workspaceId: string; memberId: string; now?: string }): Promise<NeoWorkspaceMemberRecord> {
  return await setMemberStatus(db, input, "suspended");
}

export async function reactivateNeoWorkspaceMember(db: AppDatabase, input: { actorUserId: string; workspaceId: string; memberId: string; now?: string }): Promise<NeoWorkspaceMemberRecord> {
  return await setMemberStatus(db, input, "active");
}

export async function revokeNeoWorkspaceMember(db: AppDatabase, input: { actorUserId: string; workspaceId: string; memberId: string; now?: string }): Promise<NeoWorkspaceMemberRecord> {
  return await setMemberStatus(db, input, "revoked");
}

async function setMemberStatus(db: AppDatabase, input: { actorUserId: string; workspaceId: string; memberId: string; now?: string }, status: NeoWorkspaceMemberStatus): Promise<NeoWorkspaceMemberRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "memberId", "now"]), "Workspace member status change");
  const actor = await authorizeNeoWorkspacePermission(db, { actorUserId: input.actorUserId, workspaceId: input.workspaceId, permission: "workspace.manage_members" });
  const memberId = requiredText(input.memberId, "Member id", 200);
  const now = validateNow(input.now);
  return await db.transaction(async (transaction) => {
    const target = await transaction.queryOne<MemberJoinRow & { owner_user_id: string }>(
      `SELECT m.*, r.key AS role_key, r.permissions_json, w.owner_user_id
       FROM neo_workspace_members m
       JOIN neo_workspace_roles r ON r.id = m.role_id AND r.workspace_id = m.workspace_id
       JOIN neo_workspaces w ON w.id = m.workspace_id
       WHERE m.workspace_id = $1 AND m.id = $2 FOR UPDATE OF m`,
      [actor.workspaceId, memberId],
    );
    if (!target) throw new NeoMembershipError("not_found", "Member not found.");
    if (target.user_id === target.owner_user_id || target.role_key === "owner") {
      throw new NeoMembershipError("owner_protected", "The workspace owner status is protected.");
    }
    if (target.user_id === actor.actorUserId) throw new NeoMembershipError("forbidden", "You cannot change your own membership status.");
    const before = await mapMemberJoinRow(transaction, target);
    if (target.status === status) return before;
    if (target.status === "revoked") {
      throw new NeoMembershipError("conflict", "Revoked memberships cannot be reactivated or changed; invite the user again with a fresh membership.");
    }
    const delta = Number(status === "active") - Number(target.status === "active");
    const seatRevision = target.seat_revision + Math.abs(delta);
    if (delta) {
      const quota = await meterNeoSandboxOperation(transaction, {
        workspaceId: actor.workspaceId, source: "neo_member_status", operationId: `${memberId}_${seatRevision}`,
        metric: "team_seats", delta,
      }, () => new Date(now));
      if (quota && !quota.allowed) throw new NeoBillingEntitlementError(quota.reason);
    }
    await transaction.execute(
      "UPDATE neo_workspace_members SET status = $1, updated_at = $2, seat_revision = $3 WHERE workspace_id = $4 AND id = $5",
      [status, now, seatRevision, actor.workspaceId, memberId],
    );
    const updatedRow = await transaction.queryOne<MemberJoinRow>(
      `SELECT m.*, r.key AS role_key, r.permissions_json
       FROM neo_workspace_members m
       JOIN neo_workspace_roles r ON r.id = m.role_id AND r.workspace_id = m.workspace_id
       WHERE m.workspace_id = $1 AND m.id = $2`,
      [actor.workspaceId, memberId],
    );
    if (!updatedRow) throw new NeoMembershipError("not_found", "Member not found.");
    const updated = await mapMemberJoinRow(transaction, updatedRow);
    const action = status === "suspended"
      ? NEO_MEMBERSHIP_ACTIONS.memberSuspended
      : status === "active"
        ? NEO_MEMBERSHIP_ACTIONS.memberReactivated
        : NEO_MEMBERSHIP_ACTIONS.memberRevoked;
    await insertNeoCoreAuditLog(transaction, actor.workspaceId, {
      actor: { actorType: "user", actorId: actor.actorUserId },
      action,
      entityType: NEO_WORKSPACE_MEMBER_ENTITY_TYPE,
      entityId: memberId,
      before: memberAuditSnapshot(before),
      after: memberAuditSnapshot(updated),
    });
    return updated;
  });
}

async function loadRoleRow(db: AppDatabase, workspaceId: string, roleId: string): Promise<RoleRow> {
  const row = await db.queryOne<RoleRow>("SELECT * FROM neo_workspace_roles WHERE workspace_id = $1 AND id = $2", [workspaceId, roleId]);
  if (!row) throw new NeoMembershipError("not_found", "Role not found.");
  return row;
}

async function loadInvitationRow(db: AppDatabase, workspaceId: string, invitationId: string): Promise<InvitationJoinRow> {
  const row = await db.queryOne<InvitationJoinRow>(
    `SELECT i.*, r.key AS role_key FROM neo_workspace_invitations i
     JOIN neo_workspace_roles r ON r.id = i.role_id AND r.workspace_id = i.workspace_id
     WHERE i.workspace_id = $1 AND i.id = $2`,
    [workspaceId, invitationId],
  );
  if (!row) throw new NeoMembershipError("not_found", "Invitation not found.");
  return row;
}

async function loadMemberRecord(db: AppDatabase, workspaceId: string, memberId: string): Promise<NeoWorkspaceMemberRecord> {
  const row = await db.queryOne<MemberJoinRow>(
    `SELECT m.*, r.key AS role_key, r.permissions_json
     FROM neo_workspace_members m
     JOIN neo_workspace_roles r ON r.id = m.role_id AND r.workspace_id = m.workspace_id
     WHERE m.workspace_id = $1 AND m.id = $2`,
    [workspaceId, memberId],
  );
  if (!row) throw new NeoMembershipError("not_found", "Member not found.");
  return await mapMemberJoinRow(db, row);
}

async function mapMemberJoinRow(db: AppDatabase, row: MemberJoinRow): Promise<NeoWorkspaceMemberRecord> {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    userId: row.user_id,
    roleId: row.role_id,
    roleKey: row.role_key,
    status: row.status,
    ...(row.invited_by_user_id ? { invitedByUserId: row.invited_by_user_id } : {}),
    joinedAt: row.joined_at,
    updatedAt: row.updated_at,
    scopes: await loadMemberScopes(db, row.id),
  };
}

async function loadMemberScopes(db: AppDatabase, memberId: string): Promise<NeoWorkspaceScope[]> {
  const rows = await db.query<{ scope_type: NeoWorkspaceScopeType; scope_ref: string }>(
    "SELECT scope_type, scope_ref FROM neo_workspace_member_scopes WHERE member_id = $1 ORDER BY scope_type ASC, scope_ref ASC",
    [memberId],
  );
  return rows.map((row) => ({ type: row.scope_type, ref: row.scope_ref }));
}

async function replaceMemberScopes(db: AppDatabase, memberId: string, scopes: NeoWorkspaceScope[]): Promise<void> {
  for (const scope of scopes) {
    await db.execute(
      `INSERT INTO neo_workspace_member_scopes (member_id, scope_type, scope_ref)
       VALUES ($1, $2, $3) ON CONFLICT (member_id, scope_type, scope_ref) DO NOTHING`,
      [memberId, scope.type, scope.ref],
    );
  }
}

function mapRoleRow(row: RoleRow): NeoWorkspaceRoleRecord {
  return {
    id: row.id, workspaceId: row.workspace_id, key: row.key, name: row.name,
    permissions: parsePermissions(row.permissions_json), isSystem: row.is_system === 1,
    ...(row.created_by_user_id ? { createdByUserId: row.created_by_user_id } : {}),
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function mapInvitationRow(row: InvitationJoinRow): NeoWorkspaceInvitationRecord {
  return {
    id: row.id, workspaceId: row.workspace_id, invitedPhoneNumber: row.invited_phone_number,
    invitedByUserId: row.invited_by_user_id, roleId: row.role_id, roleKey: row.role_key,
    scopes: parseStoredScopes(row.scopes_json, row.workspace_id), status: row.status, expiresAt: row.expires_at,
    ...(row.accepted_by_user_id ? { acceptedByUserId: row.accepted_by_user_id } : {}),
    ...(row.accepted_at ? { acceptedAt: row.accepted_at } : {}),
    ...(row.revoked_at ? { revokedAt: row.revoked_at } : {}),
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function roleAuditSnapshot(role: NeoWorkspaceRoleRecord) {
  return { id: role.id, workspaceId: role.workspaceId, key: role.key, name: role.name, permissions: role.permissions, isSystem: role.isSystem, updatedAt: role.updatedAt };
}
function memberAuditSnapshot(member: NeoWorkspaceMemberRecord) {
  return { id: member.id, workspaceId: member.workspaceId, userId: member.userId, roleId: member.roleId, roleKey: member.roleKey, status: member.status, scopes: member.scopes, updatedAt: member.updatedAt };
}
function invitationAuditSnapshot(invitation: NeoWorkspaceInvitationRecord) {
  return {
    id: invitation.id, workspaceId: invitation.workspaceId, roleId: invitation.roleId, roleKey: invitation.roleKey,
    scopes: invitation.scopes, status: invitation.status, expiresAt: invitation.expiresAt,
    ...(invitation.acceptedByUserId ? { acceptedByUserId: invitation.acceptedByUserId } : {}),
    ...(invitation.acceptedAt ? { acceptedAt: invitation.acceptedAt } : {}),
    ...(invitation.revokedAt ? { revokedAt: invitation.revokedAt } : {}),
    createdAt: invitation.createdAt, updatedAt: invitation.updatedAt,
  };
}

function assertKnownKeys(input: object, allowed: Set<string>, label: string): void {
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new NeoMembershipError("invalid_input", `${label} cannot set unknown or server-owned field: ${key}.`);
  }
}

function requiredText(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string") throw new NeoMembershipError("invalid_input", `${label} is required.`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new NeoMembershipError("invalid_input", `${label} must be 1-${maxLength} printable characters.`);
  }
  return trimmed;
}

function validatePhoneNumber(value: unknown): string {
  if (typeof value !== "string") throw new NeoMembershipError("invalid_input", "Invited phone number is required.");
  const trimmed = value.trim();
  if (!/^\+[1-9][0-9]{7,14}$/.test(trimmed)) throw new NeoMembershipError("invalid_input", "Invited phone number must be E.164.");
  return trimmed;
}

function validateRoleKey(value: unknown): string {
  if (typeof value !== "string") throw new NeoMembershipError("invalid_input", "Role key is required.");
  const trimmed = value.trim();
  if (!/^[a-z][a-z0-9_-]{1,31}$/.test(trimmed)) throw new NeoMembershipError("invalid_input", "Role key must be lowercase letters, digits, underscores or hyphens (2-32 characters).");
  return trimmed;
}

function validateCustomRoleKey(value: unknown): string {
  const key = validateRoleKey(value);
  if (SYSTEM_ROLE_KEYS.has(key)) throw new NeoMembershipError("invalid_input", "A system role key cannot be recreated.");
  return key;
}

function validatePermissions(value: unknown): NeoWorkspacePermission[] {
  if (!Array.isArray(value)) throw new NeoMembershipError("invalid_input", "Role permissions must be an array.");
  const seen = new Set<NeoWorkspacePermission>();
  for (const item of value) {
    if (typeof item !== "string" || !NEO_WORKSPACE_PERMISSIONS.includes(item as NeoWorkspacePermission)) {
      throw new NeoMembershipError("invalid_input", "Role permission is invalid.");
    }
    if (seen.has(item as NeoWorkspacePermission)) throw new NeoMembershipError("invalid_input", "Role permissions must be unique.");
    seen.add(item as NeoWorkspacePermission);
  }
  return NEO_WORKSPACE_PERMISSIONS.filter((permission) => seen.has(permission));
}

function parsePermissions(json: string): NeoWorkspacePermission[] {
  try {
    return validatePermissions(JSON.parse(json));
  } catch {
    return [];
  }
}

function validateScope(value: unknown, workspaceId: string): NeoWorkspaceScope {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new NeoMembershipError("invalid_input", "Scope is invalid.");
  assertKnownKeys(value, new Set(["type", "ref"]), "Scope");
  const type = (value as { type?: unknown }).type;
  const ref = (value as { ref?: unknown }).ref;
  if (typeof type !== "string" || !NEO_WORKSPACE_SCOPE_TYPES.includes(type as NeoWorkspaceScopeType)) {
    throw new NeoMembershipError("invalid_input", "Scope type is invalid.");
  }
  if (typeof ref !== "string") throw new NeoMembershipError("invalid_input", "Scope reference is required.");
  const trimmed = requiredText(ref, "Scope reference", 200);
  if (type === "workspace" && trimmed !== workspaceId) throw new NeoMembershipError("invalid_input", "Workspace scope must reference this workspace.");
  return { type: type as NeoWorkspaceScopeType, ref: trimmed };
}

function validateScopes(value: unknown, workspaceId: string): NeoWorkspaceScope[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 20) {
    throw new NeoMembershipError("invalid_input", "Scopes must contain 1-20 entries.");
  }
  const scopes = value.map((item) => validateScope(item, workspaceId));
  const keys = new Set(scopes.map((scope) => `${scope.type}:${scope.ref}`));
  if (keys.size !== scopes.length) throw new NeoMembershipError("invalid_input", "Scopes must be unique.");
  return scopes.sort((a, b) => `${a.type}:${a.ref}`.localeCompare(`${b.type}:${b.ref}`));
}

function parseStoredScopes(json: string, workspaceId: string): NeoWorkspaceScope[] {
  try {
    return validateScopes(JSON.parse(json), workspaceId);
  } catch {
    return [];
  }
}

function validateNow(value: unknown): string {
  if (value === undefined) return new Date().toISOString();
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw new NeoMembershipError("invalid_input", "Timestamp must be an ISO date string.");
  return new Date(value).toISOString();
}

function validateInvitationExpiry(value: unknown, now: string): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw new NeoMembershipError("invalid_input", "Invitation expiry must be an ISO date string.");
  const expiresAt = new Date(value).toISOString();
  const difference = Date.parse(expiresAt) - Date.parse(now);
  if (difference <= 0 || difference > 30 * 24 * 60 * 60 * 1000) {
    throw new NeoMembershipError("invalid_input", "Invitation expiry must be in the future and within 30 days.");
  }
  return expiresAt;
}

function hashInvitationToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: string }).code === "23505";
}
