import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import {
  acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation, createNeoWorkspaceRole, revokeNeoWorkspaceMember,
} from "../src/neo-core/membership";
import { fixtureExecutionGeneration } from "../src/neo-core/provider-fixture-authority";
import { createManagedReminderRuntime } from "../src/neo-core/provider-lifecycle-reminder";
import { runManagedStartGuard } from "../src/neo-core/provider-registry";
import type { AppDatabase } from "../src/shared/db";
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

async function guardAfterCommandLockWait(expire: () => Promise<void>) {
  await expire();
  const workspaceId = await scenario.workspace();
  const target = await scenario.db.queryOne<{ revision: string; fence: number }>(
    "SELECT selected_revision_id AS revision, revocation_fence AS fence FROM neo_provider_targets WHERE id = $1",
    [scenario.targetId]);
  let starts = 0;
  const now = scenario.clock();
  const result = await runManagedStartGuard(scenario.db, "test", {
    processEnabled: true, now, deadline: scenario.at(scenario.offset + 30_000), clock: scenario.clock,
    authority: { targetId: scenario.targetId, revisionId: target!.revision, operation: "reminder_create", fence: target!.fence },
    lockAuthority: async (tx) => await fixtureExecutionGeneration(tx, {
      environment: "test", workspaceId, actorUserId: scenario.admin.userId, lock: true,
    }) !== undefined,
    // The evidence expires while the guard waits for the approval and command locks.
    verifyCommand: async () => { scenario.advance(6_000); return scenario.at(scenario.offset + 30_000); },
    start: async () => { starts += 1; },
  });
  assert.deepEqual([result, starts], [{ started: false, denial: "operation_not_eligible" }, 0]);
}

test("health that expires during the command lock wait refuses the start", async () => {
  await guardAfterCommandLockWait(async () => {
    await scenario.evidence.health(scenario.targetId,
      { ready: true, observedAt: scenario.clock(), expiresAt: scenario.at(scenario.offset + 5_000) });
  });
});

test("certification that expires during the command lock wait refuses the start", async () => {
  await scenario.evidence.health(scenario.targetId,
    { ready: true, observedAt: scenario.clock(), expiresAt: scenario.at(scenario.offset + 3_600_000) });
  await guardAfterCommandLockWait(async () => {
    const revisionId = (await scenario.db.queryOne<{ id: string }>(
      "SELECT selected_revision_id AS id FROM neo_provider_targets WHERE id = $1", [scenario.targetId]))!.id;
    await scenario.evidence.record({
      targetId: scenario.targetId, revisionId, operation: "reminder_create",
      checks: scenario.checks.map((check) => ({ ...check, observedAt: scenario.clock() })),
      observedAt: scenario.clock(), expiresAt: scenario.at(scenario.offset + 5_000),
    });
  });
});

/**
 * Run the real dispatch with time passing while the guard re-reads health and certification after it locked the
 * approval and command, so only what was read before that can expire.
 */
async function assertExpiryDuringLastEvidenceRead(input: {
  approvalMs?: number; afterMark?: (commandId: string) => Promise<void>;
}) {
  const observedAt = scenario.clock();
  await scenario.evidence.health(scenario.targetId,
    { ready: true, observedAt, expiresAt: scenario.at(scenario.offset + 3_600_000) });
  const revisionId = (await scenario.db.queryOne<{ id: string }>(
    "SELECT selected_revision_id AS id FROM neo_provider_targets WHERE id = $1", [scenario.targetId]))!.id;
  await scenario.evidence.record({
    targetId: scenario.targetId, revisionId, operation: "reminder_create",
    checks: scenario.checks.map((check) => ({ ...check, observedAt })), observedAt,
    expiresAt: scenario.at(scenario.offset + 3_600_000),
  });
  const workspaceId = await scenario.workspace();
  await scenario.settleLeftovers();
  let commandLocked = false;
  let elapsed = false;
  const watched = (tx: AppDatabase): AppDatabase => new Proxy(tx, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (property !== "queryOne" && property !== "query") return value.bind(target);
      return async (sql: string, params?: unknown[]) => {
        if (/FROM outbox_commands WHERE id = \$1 FOR UPDATE/.test(sql)) commandLocked = true;
        const result = await value.call(target, sql, params);
        if (commandLocked && !elapsed && sql.includes("neo_provider_operation_certifications")) {
          elapsed = true;
          scenario.advance(6_000);
        }
        return result;
      };
    },
  });
  const wrapped: AppDatabase = new Proxy(scenario.db, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== "transaction") return typeof value === "function" ? value.bind(target) : value;
      return async (work: (tx: AppDatabase) => Promise<unknown>, options?: Parameters<AppDatabase["transaction"]>[1]) =>
        await target.transaction(async (tx) => await work(watched(tx)), options);
    },
  });
  let commandId = "";
  const run = createManagedReminderRuntime(wrapped, {
    environment: "test", fixture: { ...scenario.fixture, isolatedDatabase: wrapped }, clock: scenario.clock,
    pause: async (point) => { if (point === "after_mark") await input.afterMark?.(commandId); },
  });
  const reminderScope = scenario.scope({ workspaceId });
  const details = scenario.reminder();
  const reviewed = await run.reviewReminder(reminderScope, details, {
    summary: "Synthetic reminder review", expiresAt: scenario.at(scenario.offset + (input.approvalMs ?? 600_000)),
  }) as { id: string; token: string };
  const queued = await run.confirmReminder(reminderScope, details,
    { id: reviewed.id, token: reviewed.token, eventId: `event-${reminderScope.idempotencyKey}` }) as { commandId?: string };
  commandId = queued.commandId!;
  assert.equal((await scenario.workOnce(run)).outbox?.id, commandId);
  assert.equal(elapsed, true, "time must pass during the last evidence read");
  assert.equal(await scenario.attempts({ workspaceId }), 0, "no fake start may commit");
}

test("an approval that expires during the last evidence read cannot start", async () => {
  await assertExpiryDuringLastEvidenceRead({ approvalMs: 5_000 });
});

test("a lease that expires during the last evidence read cannot start", async () => {
  await assertExpiryDuringLastEvidenceRead({
    afterMark: async (commandId) => {
      await scenario.db.execute("UPDATE outbox_commands SET lease_expires_at = $2 WHERE id = $1",
        [commandId, scenario.at(scenario.offset + 5_000)]);
    },
  });
});

test("the longest accepted calendar id reads once and returns a valid result", async () => {
  await scenario.publishRevision("9");
  const revisionId = (await scenario.db.queryOne<{ id: string }>(
    "SELECT id FROM neo_provider_revisions WHERE target_id = $1 ORDER BY revision DESC LIMIT 1", [scenario.targetId]))!.id;
  await scenario.transition({ action: "activate", reason: "reviewed_release", revisionId });
  const workspaceId = await scenario.workspace();
  const result = await scenario.runtime().readCalendar({ ...scenario.scope({ workspaceId }), calendarId: "c".repeat(128) });
  assert.equal(result.status, "read");
  assert.equal(await scenario.attempts({ workspaceId }), 1);
});
