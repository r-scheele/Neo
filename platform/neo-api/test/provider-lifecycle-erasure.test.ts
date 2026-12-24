import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createUser } from "../src/commerce/commerce";
import { adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../src/commerce/admin-auth";
import { createManagedReminderRuntime } from "../src/neo-core/provider-lifecycle-reminder";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation, createNeoWorkspaceRole } from "../src/neo-core/membership";
import { createPrivacyDeletionRequest, privacyFulfilmentTasksForRequest, reviewPrivacyRequest } from "../src/shared/privacy";
import type { AppDatabase } from "../src/shared/db";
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

async function erasedSubject(phone: string) {
  const subject = await createUser(scenario.db, { phoneNumber: phone, roles: ["buyer"], name: "Erasable Subject" });
  return { id: subject.id, erase: async () => {
    await scenario.db.execute("UPDATE users SET identity_state = 'erased' WHERE id = $1", [subject.id]);
  } };
}

async function subjectUsage(subjectId: string) {
  const row = await scenario.db.queryOne<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM neo_provider_fixture_attempts WHERE subject_user_id = $1", [subjectId]);
  return Number(row!.count);
}

test("an already erased subject cannot be approved for a reminder", async () => {
  const subject = await erasedSubject("+2348050039904");
  await subject.erase();
  const workspaceId = await scenario.workspace();
  const pending = await scenario.review(scenario.runtime(), { ...scenario.scope({ workspaceId }), subjectId: subject.id });
  assert.deepEqual([pending.reviewed.status, pending.reviewed.code], ["failed", "policy_denied"]);
});

test("an approved reminder whose subject is already erased starts nothing", async () => {
  const subject = await erasedSubject("+2348050039905");
  const workspaceId = await scenario.workspace();
  await scenario.settleLeftovers();
  const { commandId } = await scenario.queue(scenario.runtime(), { ...scenario.scope({ workspaceId }), subjectId: subject.id });
  // Keep the approval the erasure scrub would clear, as one saved after the scrub ran would be.
  await scenario.db.execute("ALTER TABLE users DISABLE TRIGGER neo_provider_erase_participant");
  try {
    await subject.erase();
  } finally {
    await scenario.db.execute("ALTER TABLE users ENABLE TRIGGER neo_provider_erase_participant");
  }

  assert.equal((await scenario.workOnce()).outbox?.id, commandId);

  assert.equal(await subjectUsage(subject.id), 0);
  assert.equal(await scenario.attempts({ workspaceId }), 0);
});

/**
 * Deliver a signed receipt and start `erase` the moment the receipt holds the approval lock, then let the receipt go on
 * only when the erasure is waiting on it. Opposite lock orders deadlock here.
 */
async function receiptRacingErasure(workspaceId: string, actorUserId: string, erase: () => Promise<unknown>) {
  const { commandId } = await scenario.lostAcknowledgement({ workspaceId, actorUserId });
  const signed = scenario.signer.sign(await scenario.receiptFor(commandId), scenario.clock());
  let erasure: Promise<unknown> | undefined;
  // Bound here so both run on their own connections, not on the receipt's transaction.
  const startErasure = AsyncLocalStorage.bind(erase);
  const erasureBlocked = AsyncLocalStorage.bind(async () => {
    for (let tries = 0; tries < 200; tries += 1) {
      const waiting = await scenario.db.queryOne(
        "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
      if (waiting) return;
      await delay(10);
    }
    assert.fail("the erasure never waited on the receipt");
  });
  const watched = (tx: AppDatabase): AppDatabase => new Proxy(tx, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (property !== "queryOne") return value.bind(target);
      return async (sql: string, params?: unknown[]) => {
        const result = await value.call(target, sql, params);
        if (!erasure && /FROM platform_pending_confirmations .* FOR SHARE/.test(sql)) {
          erasure = startErasure();
          erasure.catch(() => undefined);
          await erasureBlocked();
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
  const run = createManagedReminderRuntime(wrapped, {
    environment: "test", fixture: { ...scenario.fixture, isolatedDatabase: wrapped }, clock: scenario.clock,
  });
  const [received, erased] = await Promise.allSettled([
    run.ingestReceipt(signed.body, signed.signature, signed.timestamp),
    (async () => {
      while (!erasure) await delay(5);
      await erasure;
    })(),
  ]);
  assert.deepEqual([received.status, erased.status], ["fulfilled", "fulfilled"],
    String([received, erased].map((entry) => entry.status === "rejected" ? entry.reason : "")));
  assert.ok((await row("outbox_commands", commandId)).privacy_erased_at);
}

test("a signed receipt racing workspace deletion does not deadlock", async () => {
  const workspaceId = await scenario.deletableWorkspace();
  await receiptRacingErasure(workspaceId, scenario.admin.userId,
    async () => await scenario.db.execute("DELETE FROM neo_workspaces WHERE id = $1", [workspaceId]));
});

test("a signed receipt racing erasure of the approving actor does not deadlock", async () => {
  const actor = await scenario.operator();
  const workspaceId = await scenario.workspace(actor);
  await receiptRacingErasure(workspaceId, actor.userId,
    async () => await scenario.db.execute("UPDATE users SET identity_state = 'erased' WHERE id = $1", [actor.userId]));
});
