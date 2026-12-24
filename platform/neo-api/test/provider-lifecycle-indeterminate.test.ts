import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { createManagedReminderRuntime } from "../src/neo-core/provider-lifecycle-reminder";
import type { AppDatabase } from "../src/shared/db";
import { durableOutboxDispatchMarker } from "../src/shared/durable-queue";
import { createScenario, type Scenario } from "./support/provider-lifecycle-scenario";

/** Acceptance: a start whose commit outcome is not what the worker saw stays recoverable and never replays. */

let scenario: Scenario;
before(async () => { scenario = await createScenario("indeterminate"); });
after(async () => { await scenario?.close(); });

/** A database whose guard transaction commits and then loses the acknowledgement. */
function losingCommitReply(db: AppDatabase) {
  const lost = { count: 0 };
  const wrapped: AppDatabase = new Proxy(db, {
    get(target, property) {
      if (property !== "transaction") {
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (...args: Parameters<AppDatabase["transaction"]>) => {
        let started = false;
        const [action, options] = args;
        const result = await target.transaction(async (tx) => {
          const value = await action(tx);
          started ||= Boolean(await tx.queryOne("SELECT 1 FROM neo_provider_fixture_attempts WHERE xmin::text::bigint = txid_current() % 4294967296"));
          return value;
        }, options);
        if (started) {
          lost.count += 1;
          throw new Error("connection lost after commit");
        }
        return result;
      };
    },
  });
  return { wrapped, lost };
}

const recover = (commandId: string, workspaceId: string) => scenario.runtime().recoverReminder({
  commandId, workspaceId, actorUserId: scenario.admin.userId, note: "indeterminate commit",
});

test("a rolled-back start commits nothing, keeps the marker and is never replayed", async () => {
  await scenario.settleLeftovers();
  const workspaceId = await scenario.workspace();
  const { commandId, run } = await scenario.queue(scenario.runtime(), scenario.scope({ workspaceId }));
  // A deferred constraint fails at COMMIT, after the guard has decided to start and inserted its row.
  await scenario.db.execute(`CREATE OR REPLACE FUNCTION neo_test_reject_commit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic commit failure'; END $$`);
  await scenario.db.execute(`CREATE CONSTRAINT TRIGGER neo_test_reject_commit AFTER INSERT ON neo_provider_fixture_attempts
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION neo_test_reject_commit()`);
  try {
    await scenario.workOnce(run);
  } finally {
    await scenario.db.execute("DROP TRIGGER neo_test_reject_commit ON neo_provider_fixture_attempts");
  }
  const command = await scenario.command(commandId);
  assert.equal(command.status, "reconciling");
  assert.ok(durableOutboxDispatchMarker(command), "the marker stays for recovery");
  assert.equal(await scenario.attempts({ workspaceId }), 0);

  assert.equal((await recover(commandId, workspaceId)).outcome, "unknown");
  // A correctly signed receipt cannot settle a start that never committed.
  const signed = scenario.signer.sign({
    attemptId: "rolled-back-attempt", workspaceId, targetId: command.provider, revisionId: command.registryRevisionId!,
    operationKey: "reminder_create", revocationFence: command.registryRevocationFence!,
    originalAttempt: durableOutboxDispatchMarker(command)!.attempt,
    connectionGeneration: (command.payload as { connectionGeneration: number }).connectionGeneration,
    observedAt: scenario.clock(),
  }, scenario.clock());
  assert.equal((await scenario.runtime().ingestReceipt(signed.body, signed.signature, signed.timestamp)).outcome, "unknown");
  assert.equal((await scenario.command(commandId)).status, "reconciling");
  assert.equal((await scenario.command(commandId)).providerReference, undefined);
  scenario.advance(120_000);
  assert.equal((await scenario.workOnce()).outbox, undefined, "recovery never re-dispatches");
  assert.equal(await scenario.attempts({ workspaceId }), 0);
});

test("a committed start with a lost commit reply is one start and settles from its receipt", async () => {
  await scenario.settleLeftovers();
  const workspaceId = await scenario.workspace();
  const { wrapped, lost } = losingCommitReply(scenario.db);
  const run = createManagedReminderRuntime(wrapped, {
    environment: "test", fixture: { ...scenario.fixture, isolatedDatabase: wrapped }, clock: scenario.clock,
  });
  const { commandId } = await scenario.queue(scenario.runtime(), scenario.scope({ workspaceId }));
  await scenario.workOnce(run);
  assert.equal(lost.count, 1, "the guard transaction committed and its reply was dropped");
  const command = await scenario.command(commandId);
  assert.equal(command.status, "reconciling");
  assert.equal(await scenario.attempts({ workspaceId }), 1);

  scenario.advance(120_000);
  assert.equal((await scenario.workOnce()).outbox, undefined);
  assert.equal((await recover(commandId, workspaceId)).outcome, "succeeded");
  assert.equal((await scenario.command(commandId)).status, "completed");
  assert.equal(await scenario.attempts({ workspaceId }), 1);
});
