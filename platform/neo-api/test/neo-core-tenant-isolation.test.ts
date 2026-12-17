import assert from "node:assert/strict";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { archiveNeoWorkspace, createNeoWorkspace, type NeoWorkspaceRecord } from "../src/neo-core/workspaces";
import {
  acceptNeoWorkspaceInvitation,
  createNeoWorkspaceInvitation,
  type NeoWorkspaceMemberRecord,
  type NeoWorkspaceRoleRecord,
} from "../src/neo-core/membership";
import {
  assertNeoCoreTenantPayload,
  assertNeoCoreTenantStorageKey,
  assertTenantScopedOutboxCommand,
  enqueueTenantScopedOutboxCommand,
  exportNeoCoreWorkspaceSnapshot,
  NeoTenantIsolationError,
  resolveNeoCoreTenantContext,
  tenantScopedNotificationTarget,
  tenantScopedPaymentMetadata,
  tenantScopedStorageKey,
  type NeoCoreTenantContext,
} from "../src/neo-core/tenant-isolation";

const NOW = "2026-12-15T10:00:00.000Z";
const EXPIRES = "2026-12-16T10:00:00.000Z";

async function createWorkspaceOwner(db: AppDatabase, phoneNumber: string, name: string) {
  const user = await createUser(db, { phoneNumber, name, roles: ["merchant_owner"] });
  const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name, environment: "test", now: NOW });
  return { user, workspace };
}

function expectsCode(code: string) {
  return (error: unknown) => error instanceof NeoTenantIsolationError && error.code === code;
}

test("tenant context requires an active workspace and the required permission", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await createWorkspaceOwner(db, "+2348013600001", "Tenant Owner");
    const other = await createWorkspaceOwner(db, "+2348013600002", "Other Owner");
    const context = await resolveNeoCoreTenantContext(db, { actorUserId: owner.id, workspaceId: workspace.id, permission: "workspace.read" });
    assert.equal(context.tenantId, workspace.id);
    assert.equal(context.workspaceId, workspace.id);
    assert.equal(context.actorUserId, owner.id);
    assert.equal(context.environment, "test");
    assert.equal(context.authorization.roleKey, "owner");

    await assert.rejects(
      () => resolveNeoCoreTenantContext(db, { actorUserId: other.user.id, workspaceId: workspace.id, permission: "workspace.read" }),
      expectsCode("forbidden"),
    );
    await assert.rejects(
      () => resolveNeoCoreTenantContext(db, { actorUserId: owner.id, workspaceId: other.workspace.id, permission: "workspace.read" }),
      expectsCode("forbidden"),
    );
    await assert.rejects(
      () => resolveNeoCoreTenantContext(db, { actorUserId: owner.id, workspaceId: "missing-workspace", permission: "workspace.read" }),
      expectsCode("forbidden"),
    );
    await archiveNeoWorkspace(db, { actorUserId: owner.id, workspaceId: workspace.id, now: "2026-12-15T11:00:00.000Z" });
    await assert.rejects(
      () => resolveNeoCoreTenantContext(db, { actorUserId: owner.id, workspaceId: workspace.id, permission: "workspace.read" }),
      expectsCode("workspace_inactive"),
    );
  } finally {
    await db.close();
  }
});

test("payload and storage guards reject spoofed tenants, cycles, deep payloads and traversal keys", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await createWorkspaceOwner(db, "+2348013600003", "Payload Owner");
    const context = await resolveNeoCoreTenantContext(db, { actorUserId: owner.id, workspaceId: workspace.id, permission: "workspace.read" });

    assert.doesNotThrow(() => assertNeoCoreTenantPayload({ note: "ok", tenantId: workspace.id, nested: [{ workspaceId: workspace.id }] }, context));
    assert.throws(() => assertNeoCoreTenantPayload({ nested: { tenantId: "other-workspace" } }, context), expectsCode("tenant_mismatch"));
    assert.throws(() => assertNeoCoreTenantPayload([{ workspace_id: "other-workspace" }], context), expectsCode("tenant_mismatch"));
    assert.throws(() => assertNeoCoreTenantPayload({ ownerUserId: owner.id, roleKey: "owner" }, context), expectsCode("tenant_mismatch"));
    assert.throws(() => assertNeoCoreTenantPayload({ callback: () => true }, context), expectsCode("invalid_payload"));
    assert.throws(() => assertNeoCoreTenantPayload({ note: "x".repeat(70_000) }, context), expectsCode("invalid_payload"));
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    assert.throws(() => assertNeoCoreTenantPayload(cyclic, context), expectsCode("invalid_payload"));
    let deep: unknown = "leaf";
    for (let index = 0; index < 10; index += 1) deep = { nested: deep };
    assert.throws(() => assertNeoCoreTenantPayload(deep, context), expectsCode("invalid_payload"));

    const key = tenantScopedStorageKey(context, "submissions/team-1/roster.pdf");
    assert.equal(key, `neo-core/${workspace.id}/submissions/team-1/roster.pdf`);
    assert.equal(assertNeoCoreTenantStorageKey(context, key), key);
    assert.throws(() => assertNeoCoreTenantStorageKey(context, `neo-core/other-workspace/submissions/file.pdf`), expectsCode("tenant_mismatch"));
    assert.throws(() => assertNeoCoreTenantStorageKey(context, `neo-core/${workspace.id}/../other/file.pdf`), expectsCode("invalid_storage_key"));
    assert.throws(() => tenantScopedStorageKey(context, "../other/file.pdf"), expectsCode("invalid_storage_key"));
    assert.throws(() => tenantScopedStorageKey(context, "/absolute/file.pdf"), expectsCode("invalid_storage_key"));
  } finally {
    await db.close();
  }
});

test("tenant-scoped outbox, notification and payment guards stamp context and reject spoofing before writes", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: owner, workspace } = await createWorkspaceOwner(db, "+2348013600004", "Boundary Owner");
    const context = await resolveNeoCoreTenantContext(db, { actorUserId: owner.id, workspaceId: workspace.id, permission: "workspace.read" });
    const baseInput = {
      commandType: "domain_notification" as const,
      aggregateType: "neo_core_test",
      aggregateId: `aggregate-${workspace.id}`,
      payload: { message: "ready", tenantId: workspace.id },
      idempotencyKey: `test-${workspace.id}`,
      orderingSequence: 1,
      provider: "test",
      now: NOW,
    };

    await assert.rejects(
      () => enqueueTenantScopedOutboxCommand(db, context, { ...baseInput, tenantId: "other-workspace" }),
      expectsCode("tenant_mismatch"),
    );
    await assert.rejects(
      () => enqueueTenantScopedOutboxCommand(db, context, { ...baseInput, payload: { nested: { workspaceId: "other-workspace" } } }),
      expectsCode("tenant_mismatch"),
    );
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands WHERE tenant_id = $1", [workspace.id]))?.count, 0);

    const queued = await enqueueTenantScopedOutboxCommand(db, context, baseInput);
    assert.equal(queued.command.tenantId, workspace.id);
    assert.equal(queued.duplicate, false);
    assert.equal((await db.queryOne<{ tenant_id: string }>("SELECT tenant_id FROM outbox_commands WHERE id = $1", [queued.command.id]))?.tenant_id, workspace.id);
    assert.doesNotThrow(() => assertTenantScopedOutboxCommand(queued.command, context));
    assert.throws(() => assertTenantScopedOutboxCommand({ ...queued.command, tenantId: "other-workspace" }, context), expectsCode("tenant_mismatch"));
    const duplicateOwn = await enqueueTenantScopedOutboxCommand(db, context, baseInput);
    assert.equal(duplicateOwn.duplicate, true);
    assert.equal(duplicateOwn.command.id, queued.command.id);
    assert.equal(duplicateOwn.command.tenantId, workspace.id);

    const other = await createWorkspaceOwner(db, "+2348013600005", "Other Outbox Owner");
    const otherContext = await resolveNeoCoreTenantContext(db, { actorUserId: other.user.id, workspaceId: other.workspace.id, permission: "workspace.read" });
    const sharedKey = "shared-idempotency-key";
    const queuedOther = await enqueueTenantScopedOutboxCommand(db, otherContext, {
      ...baseInput,
      aggregateType: "neo_core_test",
      aggregateId: `aggregate-${other.workspace.id}`,
      payload: { message: "other tenant payload", tenantId: other.workspace.id },
      idempotencyKey: sharedKey,
    });
    assert.equal(queuedOther.duplicate, false);
    assert.equal(queuedOther.command.tenantId, other.workspace.id);
    assert.notEqual(queuedOther.command.id, queued.command.id);
    assert.deepEqual(queuedOther.command.payload, { message: "other tenant payload", tenantId: other.workspace.id });
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands WHERE tenant_id = $1 AND idempotency_key = $2", [other.workspace.id, `neo-core:${other.workspace.id}:${sharedKey}`]))?.count, 1);
    const ownSameKey = await enqueueTenantScopedOutboxCommand(db, context, { ...baseInput, idempotencyKey: sharedKey });
    assert.equal(ownSameKey.duplicate, false);
    assert.equal(ownSameKey.command.tenantId, workspace.id);
    assert.notEqual(ownSameKey.command.id, queuedOther.command.id);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands WHERE idempotency_key = $1", [`neo-core:${workspace.id}:${sharedKey}`]))?.count, 1);

    assert.deepEqual(
      tenantScopedNotificationTarget(context, { recipientKey: "team-1", tenantId: workspace.id }),
      { tenantId: workspace.id, workspaceId: workspace.id, recipientKey: "team-1" },
    );
    assert.throws(() => tenantScopedNotificationTarget(context, { recipientKey: "team-1", tenantId: "other-workspace" }), expectsCode("tenant_mismatch"));
    assert.throws(() => tenantScopedNotificationTarget(context, { recipientKey: "   " }), expectsCode("invalid_input"));

    const payment = tenantScopedPaymentMetadata(context, {
      reference: "REG-001", amountMinorUnits: 10000000, currency: "NGN", metadata: { tenantId: workspace.id, team: "A" },
    });
    assert.equal(payment.tenantId, workspace.id);
    assert.equal(payment.workspaceId, workspace.id);
    assert.equal(payment.amountMinorUnits, 10000000);
    assert.throws(() => tenantScopedPaymentMetadata(context, {
      reference: "REG-001", amountMinorUnits: 10000000, currency: "NGN", workspaceId: "other-workspace",
    }), expectsCode("tenant_mismatch"));
    assert.throws(() => tenantScopedPaymentMetadata(context, {
      reference: "REG-001", amountMinorUnits: 10000000, currency: "NGN", metadata: { nested: { tenant_id: "other-workspace" } },
    }), expectsCode("tenant_mismatch"));
    assert.throws(() => tenantScopedPaymentMetadata(context, { reference: "REG-001", amountMinorUnits: 0, currency: "NGN" }), expectsCode("invalid_input"));
    assert.throws(() => tenantScopedPaymentMetadata(context, { reference: "REG-001", amountMinorUnits: 100, currency: "ngn" }), expectsCode("invalid_input"));
    assert.throws(() => tenantScopedPaymentMetadata(context, { reference: "REG-001", amountMinorUnits: 100, currency: "NGN", metadata: { callback: () => true } }), expectsCode("invalid_payload"));
  } finally {
    await db.close();
  }
});

test("workspace exports include only own-tenant roles, members, invitations and audit evidence", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { user: ownerA, workspace: workspaceA } = await createWorkspaceOwner(db, "+2348013600010", "Alpha");
    const { user: ownerB, workspace: workspaceB } = await createWorkspaceOwner(db, "+2348013600011", "Alpha");
    const invitedA = await createUser(db, { phoneNumber: "+2348013600012", name: "Invited A", roles: ["buyer"] });
    const invitedB = await createUser(db, { phoneNumber: "+2348013600013", name: "Invited B", roles: ["buyer"] });
    const invitationA = await createNeoWorkspaceInvitation(db, {
      actorUserId: ownerA.id, workspaceId: workspaceA.id, invitedPhoneNumber: "+2348013600012",
      roleKey: "reviewer", expiresAt: EXPIRES, now: NOW,
    });
    const pendingA = await createNeoWorkspaceInvitation(db, {
      actorUserId: ownerA.id, workspaceId: workspaceA.id, invitedPhoneNumber: "+2348013600014",
      roleKey: "coordinator", expiresAt: EXPIRES, now: NOW,
    });
    const invitationB = await createNeoWorkspaceInvitation(db, {
      actorUserId: ownerB.id, workspaceId: workspaceB.id, invitedPhoneNumber: "+2348013600013",
      roleKey: "reviewer", expiresAt: EXPIRES, now: NOW,
    });
    const acceptedA = await acceptNeoWorkspaceInvitation(db, { actorUserId: invitedA.id, token: invitationA.token, now: "2026-12-15T10:05:00.000Z" });
    await acceptNeoWorkspaceInvitation(db, { actorUserId: invitedB.id, token: invitationB.token, now: "2026-12-15T10:05:00.000Z" });

    const snapshot = await exportNeoCoreWorkspaceSnapshot(db, { actorUserId: ownerA.id, workspaceId: workspaceA.id });
    assert.equal(snapshot.workspace.id, workspaceA.id);
    assert.equal(snapshot.workspace.ownerUserId, ownerA.id);

    const roleIdsA = (await db.query<{ id: string }>("SELECT id FROM neo_workspace_roles WHERE workspace_id = $1", [workspaceA.id])).map((row) => row.id);
    const roleIdsB = (await db.query<{ id: string }>("SELECT id FROM neo_workspace_roles WHERE workspace_id = $1", [workspaceB.id])).map((row) => row.id);
    assert.deepEqual(snapshot.roles.map((role) => role.id).sort(), roleIdsA.sort());
    assert.equal(snapshot.roles.some((role) => roleIdsB.includes(role.id)), false);

    const memberIdsA = (await db.query<{ id: string }>("SELECT id FROM neo_workspace_members WHERE workspace_id = $1", [workspaceA.id])).map((row) => row.id);
    const memberIdsB = (await db.query<{ id: string }>("SELECT id FROM neo_workspace_members WHERE workspace_id = $1", [workspaceB.id])).map((row) => row.id);
    assert.deepEqual(snapshot.members.map((member) => member.id).sort(), memberIdsA.sort());
    assert.equal(snapshot.members.some((member) => memberIdsB.includes(member.id)), false);
    assert.equal(snapshot.members.find((member) => member.id === acceptedA.member.id)?.roleKey, "reviewer");

    assert.deepEqual(snapshot.invitations.map((invitation) => invitation.id).sort(), [invitationA.invitation.id, pendingA.invitation.id].sort());
    assert.equal(snapshot.invitations.some((invitation) => invitation.id === invitationB.invitation.id), false);
    assert.equal(JSON.stringify(snapshot).includes("token_hash"), false);

    const ownEntityIds = new Set([
      workspaceA.id,
      ...roleIdsA,
      ...memberIdsA,
      invitationA.invitation.id,
      pendingA.invitation.id,
      acceptedA.member.id,
    ]);
    assert.ok(snapshot.auditEvents.length > 0);
    assert.ok(snapshot.auditEvents.every((event) => ownEntityIds.has(event.entityId)));
    assert.equal(snapshot.auditEvents.some((event) => event.entityId === workspaceB.id || roleIdsB.includes(event.entityId) || memberIdsB.includes(event.entityId) || event.entityId === invitationB.invitation.id), false);

    await assert.rejects(
      () => exportNeoCoreWorkspaceSnapshot(db, { actorUserId: ownerB.id, workspaceId: workspaceA.id }),
      expectsCode("forbidden"),
    );
    await assert.rejects(
      () => exportNeoCoreWorkspaceSnapshot(db, { actorUserId: ownerA.id, workspaceId: workspaceB.id }),
      expectsCode("forbidden"),
    );
    await assert.rejects(
      () => exportNeoCoreWorkspaceSnapshot(db, { actorUserId: invitedA.id, workspaceId: workspaceA.id }),
      expectsCode("forbidden"),
    );
  } finally {
    await db.close();
  }
});
