import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { auditLogsForEntity } from "../src/shared/audit";
import { createUser } from "../src/commerce/commerce";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { createNeoWorkspace, type NeoWorkspaceRecord } from "../src/neo-core/workspaces";
import { createNeoWorkspaceBilling, NeoBillingEntitlementError } from "../src/neo-core/workspace-billing";
import { confirmTestBillingChange } from "./helpers/neo-billing";
import {
  acceptNeoWorkspaceInvitation,
  authorizeNeoWorkspacePermission,
  changeNeoWorkspaceMemberRole,
  createNeoWorkspaceInvitation,
  createNeoWorkspaceRole,
  listNeoWorkspaceInvitations,
  listNeoWorkspaceMembers,
  listNeoWorkspaceRoles,
  NEO_MEMBERSHIP_ACTIONS,
  NEO_WORKSPACE_INVITATION_ENTITY_TYPE,
  NEO_WORKSPACE_MEMBER_ENTITY_TYPE,
  NEO_WORKSPACE_PERMISSIONS,
  NeoMembershipError,
  reactivateNeoWorkspaceMember,
  revokeNeoWorkspaceInvitation,
  revokeNeoWorkspaceMember,
  suspendNeoWorkspaceMember,
  updateNeoWorkspaceRole,
} from "../src/neo-core/membership";

const NOW = "2026-12-15T10:00:00.000Z";
const EXPIRES = "2026-12-16T10:00:00.000Z";

async function createWorkspaceOwner(db: AppDatabase, phoneNumber: string, name = "Owner") {
  const user = await createUser(db, { phoneNumber, name, roles: ["merchant_owner"] });
  const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name: `${name} Workspace`, environment: "test", now: NOW });
  return { user, workspace };
}

async function addMember(
  db: AppDatabase,
  input: {
    workspace: NeoWorkspaceRecord;
    ownerUserId: string;
    phoneNumber: string;
    roleKey: string;
    scopes?: Array<{ type: "workspace" | "branch" | "application"; ref: string }>;
    name?: string;
  },
) {
  const user = await createUser(db, { phoneNumber: input.phoneNumber, name: input.name ?? "Member", roles: ["buyer"] });
  const { invitation, token } = await createNeoWorkspaceInvitation(db, {
    actorUserId: input.ownerUserId,
    workspaceId: input.workspace.id,
    invitedPhoneNumber: input.phoneNumber,
    roleKey: input.roleKey,
    scopes: input.scopes,
    expiresAt: EXPIRES,
    now: NOW,
  });
  const accepted = await acceptNeoWorkspaceInvitation(db, { actorUserId: user.id, token, now: "2026-12-15T10:05:00.000Z" });
  return { user, invitation, member: accepted.member };
}

function expectsCode(code: string, pattern?: RegExp) {
  return (error: unknown) => error instanceof NeoMembershipError && error.code === code && (!pattern || pattern.test(error.message));
}

test("sandbox seat limits count existing members and reserve, release and retry in the membership transaction", async () => {
  const db = openTestDatabase();
  let peer: AppDatabase | undefined;
  try {
    await runMigrations(db);
    const { user, workspace } = await createWorkspaceOwner(db, "+2348016600100");
    const actor = { workspaceId: workspace.id, actorUserId: user.id };
    const existing = await addMember(db, { workspace, ownerUserId: user.id, phoneNumber: "+2348016600101", roleKey: "reviewer" });
    const guest = await createUser(db, { phoneNumber: "+2348016600102", name: "Invitee", roles: ["buyer"] });
    const { token } = await createNeoWorkspaceInvitation(db, {
      ...actor, invitedPhoneNumber: guest.phoneNumber, roleKey: "reviewer", now: NOW, expiresAt: EXPIRES,
    });
    const accept = (actorUserId = guest.id) => acceptNeoWorkspaceInvitation(db, { actorUserId, token, now: NOW });
    const billing = createNeoWorkspaceBilling(db, { clock: () => new Date(NOW) });
    await db.execute(`INSERT INTO neo_billing_plan_versions (id, plan_key, version, display_name, limits)
      VALUES ('seats-v1', 'seats', 1, 'Seat fixture', '{"team_seats":2}')`);
    await confirmTestBillingChange(billing, { ...actor, operationId: "initial-plan", transition: {
      kind: "activate", planVersionId: "seats-v1", period: { startsAt: NOW, endsAt: EXPIRES },
    } });
    assert.deepEqual(await billing.check(workspace.id, "team_seats"),
      { allowed: false, reason: "limit_reached", used: 2, limit: 2 });
    await assert.rejects(accept(user.id), expectsCode("invalid_token"));
    await assert.rejects(accept(), NeoBillingEntitlementError);

    const member = { ...actor, memberId: existing.member.id, now: NOW };
    await assert.rejects(db.transaction(async (tx) => {
      await suspendNeoWorkspaceMember(tx, member);
      throw new Error("rollback");
    }), /rollback/);
    await assert.rejects(accept(), NeoBillingEntitlementError);
    await suspendNeoWorkspaceMember(db, member);
    await suspendNeoWorkspaceMember(db, member);
    const rival = await createUser(db, { phoneNumber: "+2348016600103", name: "Second invitee", roles: ["buyer"] });
    const rivalInvitation = await createNeoWorkspaceInvitation(db, {
      ...actor, invitedPhoneNumber: rival.phoneNumber, roleKey: "reviewer", now: NOW, expiresAt: EXPIRES,
    });
    const schema = (await db.queryOne<{ name: string }>("SELECT current_schema() AS name"))!.name;
    peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    const acceptRival = () => acceptNeoWorkspaceInvitation(peer!, { actorUserId: rival.id, token: rivalInvitation.token, now: NOW });
    const results = await Promise.allSettled([accept(), acceptRival()]);
    const accepted = results.find((result) => result.status === "fulfilled");
    assert.ok(accepted);
    const rejected = results.find((result) => result.status === "rejected");
    assert.ok(rejected?.reason instanceof NeoBillingEntitlementError);
    assert.equal(rejected.reason.reason, "limit_reached");
    const replay = results[0].status === "fulfilled" ? accept : acceptRival;
    await assert.rejects(replay(), expectsCode("invalid_token"));
    await assert.rejects(reactivateNeoWorkspaceMember(db, member), NeoBillingEntitlementError);
    await revokeNeoWorkspaceMember(db, { ...actor, memberId: accepted.value.member.id, now: NOW });
    await reactivateNeoWorkspaceMember(db, member);
    await suspendNeoWorkspaceMember(db, member);
    await reactivateNeoWorkspaceMember(db, member);
    assert.deepEqual((await billing.readStatement(workspace.id, user.id))?.usage, [
      { metric: "team_seats", units: "2", evidenceCount: 7 },
    ]);
  } finally {
    await peer?.close();
    await db.close();
  }
});

test("workspace creation seeds default role templates and an explicit owner membership with workspace scope", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user, workspace } = await createWorkspaceOwner(db, "+2348013500001", "Ada");
    const roles = await listNeoWorkspaceRoles(db, { actorUserId: user.id, workspaceId: workspace.id });
    assert.deepEqual(roles.map((role) => role.key), ["administrator", "branch_manager", "coordinator", "customer", "finance", "owner", "reviewer"]);
    assert.ok(roles.every((role) => role.isSystem));
    assert.deepEqual(roles.find((role) => role.key === "owner")?.permissions, [...NEO_WORKSPACE_PERMISSIONS]);
    assert.deepEqual(roles.find((role) => role.key === "finance")?.permissions, ["workspace.read", "programme.read", "submission.read", "payment.read", "payment.manage", "payment.refund_approve"]);

    const members = await listNeoWorkspaceMembers(db, { actorUserId: user.id, workspaceId: workspace.id });
    assert.equal(members.length, 1);
    assert.equal(members[0]?.userId, user.id);
    assert.equal(members[0]?.roleKey, "owner");
    assert.equal(members[0]?.status, "active");
    assert.deepEqual(members[0]?.scopes, [{ type: "workspace", ref: workspace.id }]);

    const ownerAuth = await authorizeNeoWorkspacePermission(db, { actorUserId: user.id, workspaceId: workspace.id, permission: "payment.refund_approve", initiatedByUserId: "initiator-owner-test" });
    assert.equal(ownerAuth.owner, true);
    assert.equal(ownerAuth.roleKey, "owner");
    assert.deepEqual(ownerAuth.permissions, [...NEO_WORKSPACE_PERMISSIONS]);
  } finally {
    await db.close();
  }
});

test("invitations are hashed, single-use, expiring, revocable and audited without leaking tokens", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await createWorkspaceOwner(db, "+2348013500002", "Alice");
    const invitedUser = await createUser(db, { phoneNumber: "+2348013500003", name: "Reviewer", roles: ["buyer"] });
    const wrongUser = await createUser(db, { phoneNumber: "+2348013500004", name: "Wrong", roles: ["buyer"] });
    const { invitation, token } = await createNeoWorkspaceInvitation(db, {
      actorUserId: owner.id, workspaceId: workspace.id, invitedPhoneNumber: "+2348013500003",
      roleKey: "reviewer", expiresAt: EXPIRES, now: NOW,
    });
    assert.equal(invitation.status, "pending");
    assert.ok(token.length >= 32);
    const row = await db.queryOne<{ token_hash: string; scopes_json: string }>("SELECT token_hash, scopes_json FROM neo_workspace_invitations WHERE id = $1", [invitation.id]);
    assert.equal(row?.token_hash.length, 64);
    assert.notEqual(row?.token_hash, token);
    assert.equal(row?.scopes_json, JSON.stringify([{ type: "workspace", ref: workspace.id }]));

    const invitationLogs = await auditLogsForEntity(db, NEO_WORKSPACE_INVITATION_ENTITY_TYPE, invitation.id);
    assert.deepEqual(invitationLogs.map((log) => log.action), [NEO_MEMBERSHIP_ACTIONS.invitationCreated]);
    assert.equal(JSON.stringify(invitationLogs).includes(token), false);
    assert.equal(JSON.stringify(invitationLogs).includes("+2348013500003"), false);

    await assert.rejects(
      () => acceptNeoWorkspaceInvitation(db, { actorUserId: wrongUser.id, token, now: "2026-12-15T10:05:00.000Z" }),
      expectsCode("invalid_token"),
    );
    assert.equal((await listNeoWorkspaceMembers(db, { actorUserId: owner.id, workspaceId: workspace.id })).length, 1);

    const accepted = await acceptNeoWorkspaceInvitation(db, { actorUserId: invitedUser.id, token, now: "2026-12-15T10:05:00.000Z" });
    assert.equal(accepted.member.roleKey, "reviewer");
    assert.equal(accepted.member.status, "active");
    assert.equal(accepted.invitation.status, "accepted");
    assert.equal(accepted.invitation.acceptedByUserId, invitedUser.id);
    assert.equal((await listNeoWorkspaceMembers(db, { actorUserId: owner.id, workspaceId: workspace.id })).length, 2);
    await assert.rejects(
      () => acceptNeoWorkspaceInvitation(db, { actorUserId: invitedUser.id, token, now: "2026-12-15T10:06:00.000Z" }),
      expectsCode("invalid_token"),
    );
    await assert.rejects(
      () => revokeNeoWorkspaceInvitation(db, { actorUserId: owner.id, workspaceId: workspace.id, invitationId: invitation.id }),
      expectsCode("conflict"),
    );
    assert.deepEqual(
      (await auditLogsForEntity(db, NEO_WORKSPACE_INVITATION_ENTITY_TYPE, invitation.id)).map((log) => log.action),
      [NEO_MEMBERSHIP_ACTIONS.invitationCreated, NEO_MEMBERSHIP_ACTIONS.invitationAccepted],
    );
    assert.deepEqual(
      (await auditLogsForEntity(db, NEO_WORKSPACE_MEMBER_ENTITY_TYPE, accepted.member.id)).map((log) => log.action),
      [NEO_MEMBERSHIP_ACTIONS.memberAdded],
    );

    const pending = await createNeoWorkspaceInvitation(db, {
      actorUserId: owner.id, workspaceId: workspace.id, invitedPhoneNumber: "+2348013500005",
      roleKey: "coordinator", expiresAt: EXPIRES, now: NOW,
    });
    const revoked = await revokeNeoWorkspaceInvitation(db, { actorUserId: owner.id, workspaceId: workspace.id, invitationId: pending.invitation.id, now: "2026-12-15T10:07:00.000Z" });
    assert.equal(revoked.status, "revoked");
    assert.deepEqual(await revokeNeoWorkspaceInvitation(db, { actorUserId: owner.id, workspaceId: workspace.id, invitationId: pending.invitation.id }), revoked);
    assert.deepEqual(
      (await auditLogsForEntity(db, NEO_WORKSPACE_INVITATION_ENTITY_TYPE, pending.invitation.id)).map((log) => log.action),
      [NEO_MEMBERSHIP_ACTIONS.invitationCreated, NEO_MEMBERSHIP_ACTIONS.invitationRevoked],
    );
    assert.equal((await listNeoWorkspaceInvitations(db, { actorUserId: owner.id, workspaceId: workspace.id })).length, 2);

    const expiringUser = await createUser(db, { phoneNumber: "+2348013500006", name: "Late", roles: ["buyer"] });
    const expiring = await createNeoWorkspaceInvitation(db, {
      actorUserId: owner.id, workspaceId: workspace.id, invitedPhoneNumber: "+2348013500006",
      roleKey: "coordinator", expiresAt: EXPIRES, now: NOW,
    });
    await assert.rejects(
      () => acceptNeoWorkspaceInvitation(db, { actorUserId: expiringUser.id, token: expiring.token, now: EXPIRES }),
      expectsCode("invalid_token"),
    );
    await assert.rejects(
      () => createNeoWorkspaceInvitation(db, {
        actorUserId: owner.id, workspaceId: workspace.id, invitedPhoneNumber: "+2348013500007",
        roleKey: "coordinator", expiresAt: "2026-12-14T10:00:00.000Z", now: NOW,
      }),
      expectsCode("invalid_input"),
    );
    await assert.rejects(
      () => createNeoWorkspaceInvitation(db, {
        actorUserId: owner.id, workspaceId: workspace.id, invitedPhoneNumber: "+2348013500007",
        roleKey: "owner", expiresAt: EXPIRES, now: NOW,
      }),
      expectsCode("owner_protected"),
    );
  } finally {
    await db.close();
  }
});

test("role permissions, scopes, owner protection, escalation and separation of duties are enforced", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await createWorkspaceOwner(db, "+2348013500010", "Owner");
    const finance = await addMember(db, { workspace, ownerUserId: owner.id, phoneNumber: "+2348013500011", roleKey: "finance", name: "Finance" });
    const branchManager = await addMember(db, { workspace, ownerUserId: owner.id, phoneNumber: "+2348013500012", roleKey: "branch_manager", scopes: [{ type: "branch", ref: "abuja" }], name: "Branch" });
    const customer = await addMember(db, { workspace, ownerUserId: owner.id, phoneNumber: "+2348013500013", roleKey: "customer", name: "Customer" });
    const admin = await addMember(db, { workspace, ownerUserId: owner.id, phoneNumber: "+2348013500014", roleKey: "administrator", name: "Admin" });

    const financeAuth = await authorizeNeoWorkspacePermission(db, { actorUserId: finance.user.id, workspaceId: workspace.id, permission: "payment.refund_approve", initiatedByUserId: owner.id });
    assert.equal(financeAuth.roleKey, "finance");
    assert.equal(financeAuth.owner, false);
    await assert.rejects(
      () => authorizeNeoWorkspacePermission(db, { actorUserId: finance.user.id, workspaceId: workspace.id, permission: "workspace.manage_members" }),
      expectsCode("forbidden"),
    );
    await assert.rejects(
      () => authorizeNeoWorkspacePermission(db, { actorUserId: finance.user.id, workspaceId: workspace.id, permission: "payment.refund_approve", initiatedByUserId: finance.user.id }),
      expectsCode("sod_violation"),
    );
    await assert.rejects(
      () => authorizeNeoWorkspacePermission(db, { actorUserId: finance.user.id, workspaceId: workspace.id, permission: "payment.refund_approve" }),
      expectsCode("invalid_input"),
    );

    await authorizeNeoWorkspacePermission(db, { actorUserId: branchManager.user.id, workspaceId: workspace.id, permission: "submission.approve", scope: { type: "branch", ref: "abuja" } });
    await assert.rejects(
      () => authorizeNeoWorkspacePermission(db, { actorUserId: branchManager.user.id, workspaceId: workspace.id, permission: "submission.approve", scope: { type: "branch", ref: "lagos" } }),
      expectsCode("forbidden"),
    );
    await assert.rejects(
      () => authorizeNeoWorkspacePermission(db, { actorUserId: branchManager.user.id, workspaceId: workspace.id, permission: "submission.approve" }),
      expectsCode("forbidden"),
    );
    await assert.rejects(
      () => authorizeNeoWorkspacePermission(db, { actorUserId: customer.user.id, workspaceId: workspace.id, permission: "workspace.read" }),
      expectsCode("forbidden"),
    );

    const other = await createWorkspaceOwner(db, "+2348013500015", "Other");
    await assert.rejects(
      () => authorizeNeoWorkspacePermission(db, { actorUserId: owner.id, workspaceId: other.workspace.id, permission: "workspace.read" }),
      expectsCode("forbidden"),
    );
    await assert.rejects(
      () => authorizeNeoWorkspacePermission(db, { actorUserId: branchManager.user.id, workspaceId: other.workspace.id, permission: "submission.read", scope: { type: "branch", ref: "abuja" } }),
      expectsCode("forbidden"),
    );

    const custom = await createNeoWorkspaceRole(db, { actorUserId: owner.id, workspaceId: workspace.id, key: "events_helper", name: "Events helper", permissions: ["workspace.read", "programme.read"], now: NOW });
    assert.equal(custom.isSystem, false);
    assert.deepEqual(custom.permissions, ["workspace.read", "programme.read"]);
    await assert.rejects(
      () => createNeoWorkspaceRole(db, { actorUserId: admin.user.id, workspaceId: workspace.id, key: "finance_helper", name: "Finance helper", permissions: ["payment.refund_approve"] }),
      expectsCode("forbidden"),
    );
    await assert.rejects(
      () => createNeoWorkspaceRole(db, { actorUserId: owner.id, workspaceId: workspace.id, key: "owner", name: "Duplicate owner", permissions: ["workspace.read"] }),
      expectsCode("invalid_input"),
    );
    await assert.rejects(
      () => createNeoWorkspaceInvitation(db, {
        actorUserId: admin.user.id, workspaceId: workspace.id, invitedPhoneNumber: "+2348013500019",
        roleKey: "finance", expiresAt: EXPIRES, now: NOW,
      }),
      expectsCode("forbidden"),
    );

    const customerMember = (await listNeoWorkspaceMembers(db, { actorUserId: owner.id, workspaceId: workspace.id })).find((member) => member.userId === customer.user.id);
    assert.ok(customerMember);
    await assert.rejects(
      () => changeNeoWorkspaceMemberRole(db, { actorUserId: admin.user.id, workspaceId: workspace.id, memberId: customerMember!.id, roleKey: "finance" }),
      expectsCode("forbidden"),
    );
    await assert.rejects(
      () => changeNeoWorkspaceMemberRole(db, { actorUserId: admin.user.id, workspaceId: workspace.id, memberId: admin.member.id, roleKey: "reviewer" }),
      expectsCode("forbidden"),
    );
    const updatedCustom = await updateNeoWorkspaceRole(db, { actorUserId: owner.id, workspaceId: workspace.id, roleId: custom.id, permissions: ["workspace.read", "programme.read", "submission.read"], now: NOW });
    assert.deepEqual(updatedCustom.permissions, ["workspace.read", "programme.read", "submission.read"]);
    const rolesBeforeOwnerUpdate = await listNeoWorkspaceRoles(db, { actorUserId: owner.id, workspaceId: workspace.id });
    const ownerRole = rolesBeforeOwnerUpdate.find((role) => role.key === "owner");
    assert.ok(ownerRole);
    await assert.rejects(
      () => updateNeoWorkspaceRole(db, { actorUserId: owner.id, workspaceId: workspace.id, roleId: ownerRole!.id, permissions: ["workspace.read"] }),
      expectsCode("owner_protected"),
    );

    const ownerMember = (await listNeoWorkspaceMembers(db, { actorUserId: owner.id, workspaceId: workspace.id })).find((member) => member.userId === owner.id);
    assert.ok(ownerMember);
    await assert.rejects(
      () => suspendNeoWorkspaceMember(db, { actorUserId: owner.id, workspaceId: workspace.id, memberId: ownerMember!.id }),
      expectsCode("owner_protected"),
    );
    await assert.rejects(
      () => revokeNeoWorkspaceMember(db, { actorUserId: owner.id, workspaceId: workspace.id, memberId: ownerMember!.id }),
      expectsCode("owner_protected"),
    );
    await assert.rejects(
      () => changeNeoWorkspaceMemberRole(db, { actorUserId: owner.id, workspaceId: workspace.id, memberId: ownerMember!.id, roleKey: "administrator" }),
      expectsCode("owner_protected"),
    );
  } finally {
    await db.close();
  }
});

test("suspension, reactivation, revocation and role changes take effect on the next authorization", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await createWorkspaceOwner(db, "+2348013500020", "Owner");
    const coordinator = await addMember(db, { workspace, ownerUserId: owner.id, phoneNumber: "+2348013500021", roleKey: "coordinator", name: "Coordinator" });
    await authorizeNeoWorkspacePermission(db, { actorUserId: coordinator.user.id, workspaceId: workspace.id, permission: "workspace.read" });

    const changed = await changeNeoWorkspaceMemberRole(db, {
      actorUserId: owner.id, workspaceId: workspace.id, memberId: coordinator.member.id,
      roleKey: "reviewer", scopes: [{ type: "branch", ref: "abuja" }], now: "2026-12-15T11:00:00.000Z",
    });
    assert.equal(changed.roleKey, "reviewer");
    assert.deepEqual(changed.scopes, [{ type: "branch", ref: "abuja" }]);
    await authorizeNeoWorkspacePermission(db, { actorUserId: coordinator.user.id, workspaceId: workspace.id, permission: "submission.review", scope: { type: "branch", ref: "abuja" } });
    await assert.rejects(
      () => authorizeNeoWorkspacePermission(db, { actorUserId: coordinator.user.id, workspaceId: workspace.id, permission: "workspace.read" }),
      expectsCode("forbidden"),
    );

    const suspended = await suspendNeoWorkspaceMember(db, { actorUserId: owner.id, workspaceId: workspace.id, memberId: coordinator.member.id, now: "2026-12-15T11:01:00.000Z" });
    assert.equal(suspended.status, "suspended");
    assert.deepEqual(await suspendNeoWorkspaceMember(db, { actorUserId: owner.id, workspaceId: workspace.id, memberId: coordinator.member.id, now: "2026-12-15T11:02:00.000Z" }), suspended);
    await assert.rejects(
      () => authorizeNeoWorkspacePermission(db, { actorUserId: coordinator.user.id, workspaceId: workspace.id, permission: "submission.review", scope: { type: "branch", ref: "abuja" } }),
      expectsCode("forbidden"),
    );

    const reactivated = await reactivateNeoWorkspaceMember(db, { actorUserId: owner.id, workspaceId: workspace.id, memberId: coordinator.member.id, now: "2026-12-15T11:03:00.000Z" });
    assert.equal(reactivated.status, "active");
    await authorizeNeoWorkspacePermission(db, { actorUserId: coordinator.user.id, workspaceId: workspace.id, permission: "submission.review", scope: { type: "branch", ref: "abuja" } });

    const revoked = await revokeNeoWorkspaceMember(db, { actorUserId: owner.id, workspaceId: workspace.id, memberId: coordinator.member.id, now: "2026-12-15T11:04:00.000Z" });
    assert.equal(revoked.status, "revoked");
    assert.deepEqual(await revokeNeoWorkspaceMember(db, { actorUserId: owner.id, workspaceId: workspace.id, memberId: coordinator.member.id }), revoked);
    await assert.rejects(
      () => authorizeNeoWorkspacePermission(db, { actorUserId: coordinator.user.id, workspaceId: workspace.id, permission: "submission.review", scope: { type: "branch", ref: "abuja" } }),
      expectsCode("forbidden"),
    );
    await assert.rejects(
      () => reactivateNeoWorkspaceMember(db, { actorUserId: owner.id, workspaceId: workspace.id, memberId: coordinator.member.id, now: "2026-12-15T11:05:00.000Z" }),
      expectsCode("conflict"),
    );
    assert.deepEqual(
      (await auditLogsForEntity(db, NEO_WORKSPACE_MEMBER_ENTITY_TYPE, coordinator.member.id)).map((log) => log.action),
      [NEO_MEMBERSHIP_ACTIONS.memberAdded, NEO_MEMBERSHIP_ACTIONS.memberRoleChanged, NEO_MEMBERSHIP_ACTIONS.memberSuspended, NEO_MEMBERSHIP_ACTIONS.memberReactivated, NEO_MEMBERSHIP_ACTIONS.memberRevoked],
    );
  } finally {
    await db.close();
  }
});

test("migration 118 backfills roles, owner membership and workspace scope idempotently for existing workspaces", async () => {
  const migrationsDir = resolve(import.meta.dirname, "../db/migrations");
  const tempDir = mkdtempSync(join(tmpdir(), "neo-migration-118-"));
  const db = openTestDatabase();
  try {
    for (const file of readdirSync(migrationsDir).filter((name) => name.endsWith(".sql") && name < "118")) {
      copyFileSync(join(migrationsDir, file), join(tempDir, file));
    }
    await runMigrations(db, tempDir);
    const user = await createUser(db, { phoneNumber: "+2348013500040", name: "Legacy Owner", roles: ["merchant_owner"] });
    await db.execute(
      `INSERT INTO neo_workspaces (
        id, owner_user_id, name, slug, status, business_type, address, country_code, city, region,
        timezone, locale, currency, environment, created_at, updated_at, archived_at
      ) VALUES ('legacy-workspace', $1, 'Legacy Workspace', 'legacy-workspace', 'active', NULL, NULL, 'NG', NULL, NULL,
        'Africa/Lagos', 'en-NG', 'NGN', 'test', $2, $2, NULL)`,
      [user.id, NOW],
    );
    copyFileSync(join(migrationsDir, "118_neo_workspace_membership.sql"), join(tempDir, "118_neo_workspace_membership.sql"));
    await runMigrations(db, tempDir);
    await runMigrations(db, tempDir);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM neo_workspace_roles WHERE workspace_id = 'legacy-workspace'"))?.count, 7);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM neo_workspace_members WHERE workspace_id = 'legacy-workspace' AND user_id = $1 AND role_id = 'legacy-workspace:role:owner' AND status = 'active'", [user.id]))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM neo_workspace_member_scopes WHERE member_id = 'legacy-workspace:member:' || $1 AND scope_type = 'workspace' AND scope_ref = 'legacy-workspace'", [user.id]))?.count, 1);
  } finally {
    await db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("membership and invitation audit failures roll back the entire mutation", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await createWorkspaceOwner(db, "+2348013500030", "Audit Owner");
    const invited = await createUser(db, { phoneNumber: "+2348013500031", name: "Invited", roles: ["buyer"] });
    let failingDb: AppDatabase;
    failingDb = new Proxy(db, {
      get(target, property, receiver) {
        if (property === "execute") {
          return async (sql: string, params?: unknown[]) => {
            if (sql.includes("INSERT INTO audit_logs")) throw new Error("injected membership audit failure");
            return await target.execute(sql, params);
          };
        }
        if (property === "transaction") {
          return <T>(action: (transaction: AppDatabase) => Promise<T> | T) => target.transaction(() => action(failingDb));
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    await assert.rejects(
      () => createNeoWorkspaceInvitation(failingDb, {
        actorUserId: owner.id, workspaceId: workspace.id, invitedPhoneNumber: "+2348013500031",
        roleKey: "reviewer", expiresAt: EXPIRES, now: NOW,
      }),
      /injected membership audit failure/,
    );
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM neo_workspace_invitations"))?.count, 0);

    const pending = await createNeoWorkspaceInvitation(db, {
      actorUserId: owner.id, workspaceId: workspace.id, invitedPhoneNumber: "+2348013500031",
      roleKey: "reviewer", expiresAt: EXPIRES, now: NOW,
    });
    await assert.rejects(
      () => acceptNeoWorkspaceInvitation(failingDb, { actorUserId: invited.id, token: pending.token, now: "2026-12-15T10:05:00.000Z" }),
      /injected membership audit failure/,
    );
    const invitationRow = await db.queryOne<{ status: string }>("SELECT status FROM neo_workspace_invitations WHERE id = $1", [pending.invitation.id]);
    assert.equal(invitationRow?.status, "pending");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM neo_workspace_members WHERE workspace_id = $1", [workspace.id]))?.count, 1);

    const member = await addMember(db, { workspace, ownerUserId: owner.id, phoneNumber: "+2348013500032", roleKey: "coordinator", name: "Coord" });
    await assert.rejects(
      () => suspendNeoWorkspaceMember(failingDb, { actorUserId: owner.id, workspaceId: workspace.id, memberId: member.member.id, now: "2026-12-15T11:00:00.000Z" }),
      /injected membership audit failure/,
    );
    const statusRow = await db.queryOne<{ status: string }>("SELECT status FROM neo_workspace_members WHERE id = $1", [member.member.id]);
    assert.equal(statusRow?.status, "active");
  } finally {
    await db.close();
  }
});
