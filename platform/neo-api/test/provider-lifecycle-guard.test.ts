import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import {
  acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation, createNeoWorkspaceRole, revokeNeoWorkspaceMember,
} from "../src/neo-core/membership";
import { grantFixtureAuthority, revokeFixtureAuthority } from "./support/provider-lifecycle-fixture";
import { createScenario, type Scenario } from "./support/provider-lifecycle-scenario";

/** Acceptance: the final start guard re-reads current consent, membership and the claimed command. */

let scenario: Scenario;
before(async () => { scenario = await createScenario("guard"); });
after(async () => { await scenario?.close(); });

type Change = (ids: { workspaceId: string; commandId: string }) => Promise<void>;

/** Queue a reminder in a fresh workspace and apply `change` after the marker commits, before the final guard. */
async function markedThen(change: Change) {
  const workspaceId = await scenario.workspace();
  await scenario.settleLeftovers();
  let commandId = "";
  const run = scenario.runtime({ pause: async (point) => { if (point === "after_mark") await change({ workspaceId, commandId }); } });
  ({ commandId } = await scenario.queue(run, scenario.scope({ workspaceId })));
  const pass = await scenario.workOnce(run);
  assert.equal(pass.outbox?.id, commandId, "the worker must claim this case's own command");
  return { workspaceId, commandId };
}

async function assertZeroStarts(change: Change) {
  const { workspaceId } = await markedThen(change);
  assert.equal(await scenario.attempts({ workspaceId }), 0, "no fake start may commit");
}

test("an untouched marked reminder starts once (control)", async () => {
  const { workspaceId, commandId } = await markedThen(async () => undefined);
  assert.equal((await scenario.command(commandId)).status, "completed");
  assert.equal(await scenario.attempts({ workspaceId }), 1);
});

test("consent withdrawn after the marker stops the start", async () => {
  await assertZeroStarts(async ({ workspaceId }) => {
    await revokeFixtureAuthority(scenario.db, { workspaceId, actorUserId: scenario.admin.userId, authority: "execute" });
  });
});

test("a consent generation that moved on stops the pinned start", async () => {
  await assertZeroStarts(async ({ workspaceId }) => {
    await scenario.db.execute(
      "UPDATE neo_provider_fixture_grants SET generation = generation + 1 WHERE workspace_id = $1 AND authority = 'execute'",
      [workspaceId]);
  });
});

test("an archived workspace stops the start", async () => {
  await assertZeroStarts(async ({ workspaceId }) => {
    await scenario.db.execute("UPDATE neo_workspaces SET status = 'archived', archived_at = $2 WHERE id = $1",
      [workspaceId, scenario.clock()]);
  });
});

test("a revoked workspace member cannot start an approved reminder", async () => {
  const owner = await scenario.operator();
  const member = await scenario.operator();
  const workspaceId = await scenario.workspace(owner);
  await createNeoWorkspaceRole(scenario.db, {
    actorUserId: owner.userId, workspaceId, key: "reader", name: "Reader", permissions: ["workspace.read"],
  });
  const invited = await createNeoWorkspaceInvitation(scenario.db, {
    actorUserId: owner.userId, workspaceId, invitedPhoneNumber: member.phone, roleKey: "reader", expiresAt: scenario.at(3_600_000),
  });
  const accepted = await acceptNeoWorkspaceInvitation(scenario.db, { actorUserId: member.userId, token: invited.token });
  await grantFixtureAuthority(scenario.db, { workspaceId, actorUserId: member.userId, authority: "execute" });

  const run = scenario.runtime({ pause: async (point) => {
    if (point === "after_mark") {
      await revokeNeoWorkspaceMember(scenario.db, { actorUserId: owner.userId, workspaceId, memberId: accepted.member.id });
    }
  } });
  await scenario.settleLeftovers();
  const { commandId } = await scenario.queue(run, scenario.scope({ workspaceId, actorUserId: member.userId }));
  assert.equal((await scenario.workOnce(run)).outbox?.id, commandId);
  assert.equal(await scenario.attempts({ workspaceId }), 0);
});

test("an erased command cannot start", async () => {
  await assertZeroStarts(async ({ commandId }) => {
    await scenario.db.execute(
      "UPDATE outbox_commands SET privacy_erased_at = $2, canonical_payload_json = '{}' WHERE id = $1",
      [commandId, scenario.clock()]);
  });
});

test("a reclaimed lease cannot start", async () => {
  await assertZeroStarts(async ({ commandId }) => {
    await scenario.db.execute("UPDATE outbox_commands SET lease_owner = 'other-worker:reclaimed' WHERE id = $1", [commandId]);
  });
});

test("a command settled to reconciliation cannot start", async () => {
  await assertZeroStarts(async ({ commandId }) => {
    await scenario.db.execute(
      "UPDATE outbox_commands SET status = 'reconciling', lease_owner = NULL, lease_expires_at = NULL WHERE id = $1", [commandId]);
  });
});

test("an expired lease cannot start", async () => {
  await assertZeroStarts(async () => { scenario.advance(31_000); });
});

test("a command whose pin was cleared cannot start", async () => {
  await assertZeroStarts(async ({ commandId }) => {
    await scenario.db.execute(
      `UPDATE outbox_commands SET registry_revision_id = NULL, registry_operation_key = NULL, registry_revocation_fence = NULL
       WHERE id = $1`, [commandId]);
  });
});
