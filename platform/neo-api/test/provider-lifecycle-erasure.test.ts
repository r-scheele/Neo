import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { createUser } from "../src/commerce/commerce";
import { adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../src/commerce/admin-auth";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation, createNeoWorkspaceRole } from "../src/neo-core/membership";
import { createPrivacyDeletionRequest, privacyFulfilmentTasksForRequest, reviewPrivacyRequest } from "../src/shared/privacy";
import { grantFixtureAuthority } from "./support/provider-lifecycle-fixture";
import { createScenario, SCENARIO_SECRET, type Scenario } from "./support/provider-lifecycle-scenario";

/** Acceptance: real workspace deletion and participant erasure across approval, pin, receipt and usage. */

let scenario: Scenario;
before(async () => { scenario = await createScenario("erasure"); });
after(async () => { await scenario?.close(); });

type Stored = { commandId: string; approvalId: string; workspaceId: string };

/** One completed, one marked-unknown and one still-queued reminder for the same actor in a workspace. */
async function threeReminders(workspaceId: string, actorUserId = scenario.admin.userId) {
  await scenario.settleLeftovers();
  const completed = await scenario.queue(scenario.runtime(), scenario.scope({ workspaceId, actorUserId }));
  await scenario.workOnce();
  const lost = scenario.runtime({ pause: async (point) => { if (point === "after_start") throw new Error("lost"); } });
  const unknown = await scenario.queue(lost, scenario.scope({ workspaceId, actorUserId }));
  await scenario.workOnce(lost);
  const queued = await scenario.queue(scenario.runtime(), scenario.scope({ workspaceId, actorUserId }));
  const stored = (item: typeof completed): Stored => ({ commandId: item.commandId, approvalId: item.reviewed.id, workspaceId });
  return { completed: stored(completed), unknown: stored(unknown), queued: stored(queued) };
}

async function row(table: "outbox_commands" | "platform_pending_confirmations", id: string) {
  return (await scenario.db.queryOne<Record<string, string | number | null>>(`SELECT * FROM ${table} WHERE id = $1`, [id]))!;
}

async function assertErased(reminders: Awaited<ReturnType<typeof threeReminders>>, personal: string[]) {
  const expected = { completed: "completed", unknown: "reconciling", queued: "cancelled" } as const;
  for (const [name, stored] of Object.entries(reminders) as [keyof typeof expected, Stored][]) {
    const command = await row("outbox_commands", stored.commandId);
    assert.equal(command.status, expected[name], name);
    assert.ok(command.privacy_erased_at, `${name} must be marked erased`);
    for (const column of ["registry_revision_id", "registry_operation_key", "registry_revocation_fence", "provider_reference", "action_id"]) {
      assert.equal(command[column], null, `${name}.${column}`);
    }
    assert.equal(command.canonical_payload_json, "{}");
    assert.equal(command.idempotency_key, `erased:${stored.commandId}`);
    const approval = await row("platform_pending_confirmations", stored.approvalId);
    assert.equal(approval.canonical_payload_json, "{}");
    assert.equal(approval.result_json, null);
    const retained = JSON.stringify([command, approval]);
    for (const value of personal) assert.equal(retained.includes(value), false, `${name} retains ${value}`);
  }
  // The only fact kept about the unsettled attempt is that its outcome is unknown.
  assert.equal((await row("outbox_commands", reminders.unknown.commandId)).response_json,
    '{"dispatchState":"started","outcome":"unknown"}');
}

test("deleting a workspace erases its approvals, pins, receipts, usage and grants", async () => {
  const workspaceId = await scenario.deletableWorkspace();
  const reminders = await threeReminders(workspaceId);
  const other = await scenario.workspace();
  const untouched = await scenario.queue(scenario.runtime(), scenario.scope({ workspaceId: other }));
  assert.equal(await scenario.attempts({ workspaceId }), 2);
  const signed = scenario.signer.sign(await scenario.receiptFor(reminders.unknown.commandId), scenario.clock());

  await scenario.db.execute("DELETE FROM neo_workspaces WHERE id = $1", [workspaceId]);

  await assertErased(reminders, ["Synthetic reminder", "subject-erasure"]);
  assert.equal(await scenario.attempts({ workspaceId }), 0);
  assert.equal((await scenario.db.queryOne<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM neo_provider_fixture_grants WHERE workspace_id = $1", [workspaceId]))!.count, "0");
  const late = await scenario.runtime().ingestReceipt(signed.body, signed.signature, signed.timestamp);
  assert.equal(late.outcome, "unknown");
  assert.equal((await row("outbox_commands", reminders.unknown.commandId)).status, "reconciling");
  assert.equal((await scenario.command(untouched.commandId)).registryRevisionId, scenario.revisionId);
  assert.match(String((await row("platform_pending_confirmations", untouched.reviewed.id)).displayed_summary), /Synthetic/);
});

test("participant erasure clears the erased actor's approvals, pins, receipts and usage", async () => {
  const phone = "+2348050039901";
  const person = await createUser(scenario.db, { phoneNumber: phone, roles: ["buyer"], name: "Erasable Person" });
  const workspaceId = await scenario.workspace();
  await createNeoWorkspaceRole(scenario.db, {
    actorUserId: scenario.admin.userId, workspaceId, key: "reader", name: "Reader", permissions: ["workspace.read"],
  });
  const invited = await createNeoWorkspaceInvitation(scenario.db, {
    actorUserId: scenario.admin.userId, workspaceId, invitedPhoneNumber: phone, roleKey: "reader", expiresAt: scenario.at(3_600_000),
  });
  await acceptNeoWorkspaceInvitation(scenario.db, { actorUserId: person.id, token: invited.token });
  await grantFixtureAuthority(scenario.db, { workspaceId, actorUserId: person.id, authority: "execute" });
  const reminders = await threeReminders(workspaceId, person.id);
  const colleague = await scenario.queue(scenario.runtime(), scenario.scope({ workspaceId }));

  const reviewer = await createUser(scenario.db, { phoneNumber: "+2348050039902", roles: ["super_admin"] });
  const session = await verifyAdminAuthChallenge(scenario.db,
    (await createAdminAuthChallenge(scenario.db, "+2348050039902")).token);
  assert.ok(adminSessionCookie(session, SCENARIO_SECRET));
  const opened = await createPrivacyDeletionRequest(scenario.db, { userId: person.id, phoneNumber: phone });
  const completed = await reviewPrivacyRequest(scenario.db, {
    actor: { actorType: "admin", actorId: reviewer.id }, requestId: opened.request.id, status: "completed",
    notes: "Synthetic participant erasure.", executionEnabled: true,
    uploadStorage: { get: async () => Buffer.alloc(0), put: async () => undefined, remove: async () => undefined },
  });
  assert.equal(completed.status, "completed",
    JSON.stringify(await privacyFulfilmentTasksForRequest(scenario.db, opened.request.id)));

  await assertErased(reminders, ["Synthetic reminder", person.id]);
  assert.equal(await scenario.attempts({ workspaceId }), 0);
  assert.equal((await scenario.command(colleague.commandId)).registryRevisionId, scenario.revisionId);
});

test("erasing a reminder's subject removes its fixture usage when someone else was the actor", async () => {
  const subject = await createUser(scenario.db, { phoneNumber: "+2348050039903", roles: ["buyer"], name: "Erasable Subject" });
  const workspaceId = await scenario.workspace();
  await scenario.settleLeftovers();
  const { commandId } = await scenario.queue(scenario.runtime(), { ...scenario.scope({ workspaceId }), subjectId: subject.id });
  await scenario.workOnce();
  assert.equal(await scenario.attempts({ workspaceId }), 1);

  await scenario.db.execute("UPDATE users SET identity_state = 'erased' WHERE id = $1", [subject.id]);

  assert.ok((await row("outbox_commands", commandId)).privacy_erased_at);
  assert.equal(await scenario.attempts({ workspaceId }), 0);
});
