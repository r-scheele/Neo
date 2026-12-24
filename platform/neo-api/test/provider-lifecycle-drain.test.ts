import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { drainManagedProviderCommands, managedOutboxClaimFilter } from "../src/neo-core/provider-registry";
import { claimNextOutboxCommand, markDurableOutboxDispatchStarted } from "../src/shared/durable-queue";
import { createScenario, type Scenario } from "./support/provider-lifecycle-scenario";

/** Acceptance: application stop drains managed work before an older worker may take over. */

let scenario: Scenario;
before(async () => { scenario = await createScenario("drain"); });
after(async () => { await scenario?.close(); });

const drain = (enabled = true) =>
  drainManagedProviderCommands(scenario.db, "test", { isolatedDatabase: scenario.db, enabled }, scenario.clock);

/** The claim a current worker makes: admission is read from the persisted stop. */
const currentClaim = (worker: string) => claimNextOutboxCommand(scenario.db, worker, {
  now: scenario.clock(), managedOutbox: managedOutboxClaimFilter(scenario.db, "test", { isolatedDatabase: scenario.db, enabled: true }),
});

/** A worker that took a lease and, optionally, committed the marker before it paused or died. */
async function held(options: { mark: boolean }) {
  await scenario.settleLeftovers();
  const { commandId } = await scenario.queue();
  const claimed = await currentClaim("paused-worker");
  assert.equal(claimed?.id, commandId);
  if (options.mark) {
    assert.equal(await markDurableOutboxDispatchStarted(scenario.db, claimed!, scenario.clock(), scenario.at(scenario.offset + 30_000),
      { clock: scenario.clock, prepare: async () => undefined }), true);
  }
  return commandId;
}

/** What a binary without the claim filter could pick up. */
const olderWorkerClaim = () => claimNextOutboxCommand(scenario.db, "older-worker", {
  now: scenario.clock(), managedOutbox: { match: [], permitted: async () => true },
});

test("nothing drains while admission is open", async () => {
  await scenario.settleLeftovers();
  const { commandId } = await scenario.queue();
  assert.deepEqual(await drain(), { cancelled: 0, reconciling: 0, awaitingDeadline: 0 });
  assert.equal((await scenario.command(commandId)).status, "pending");
});

test("stop cancels queued and unsent claims, holds marked work to its deadline, then reconciles it", async () => {
  const marked = await held({ mark: true });
  const markedRow = await scenario.command(marked);
  // Keep the earlier cases claimable so the queue holds one of each shape at once.
  await scenario.db.execute("UPDATE outbox_commands SET status = 'dead_letter', lease_owner = NULL WHERE status = 'pending'");
  const unsent = (await scenario.queue()).commandId;
  const claimed = await currentClaim("paused-worker-2");
  assert.equal(claimed?.id, unsent);
  const queued = (await scenario.queue()).commandId;
  const startsBefore = await scenario.attempts();

  await scenario.setStop(true);
  assert.equal((await scenario.workOnce()).outbox, undefined, "a stopped environment claims no managed work");
  assert.deepEqual(await drain(), { cancelled: 2, reconciling: 0, awaitingDeadline: 1 });
  assert.equal((await scenario.command(queued)).status, "cancelled");
  assert.equal((await scenario.command(unsent)).status, "cancelled");
  assert.equal((await scenario.command(marked)).status, "processing");
  assert.equal(await markDurableOutboxDispatchStarted(scenario.db, claimed!, scenario.clock(),
    scenario.at(scenario.offset + 30_000)), false, "the paused worker cannot mark drained work");

  scenario.advance(31_000);
  assert.deepEqual(await drain(), { cancelled: 0, reconciling: 1, awaitingDeadline: 0 });
  const reconciled = await scenario.command(marked);
  assert.equal(reconciled.status, "reconciling");
  assert.equal(reconciled.attempts, markedRow.attempts, "draining takes no new dispatch claim");
  assert.equal(await olderWorkerClaim(), undefined, "no dispatch-eligible managed row remains");
  assert.equal(await scenario.attempts(), startsBefore);
  assert.deepEqual(await drain(), { cancelled: 0, reconciling: 0, awaitingDeadline: 0 });
  await scenario.setStop(false);
});

test("a stopped marked attempt that did start is recovered from its original receipt", async () => {
  await scenario.settleLeftovers();
  const workspaceId = await scenario.workspace();
  // The worker dies after the start committed: the row stays processing with its lease and no reference.
  const commandId = (await scenario.queue(scenario.runtime(), scenario.scope({ workspaceId }))).commandId;
  let release = () => {};
  const holding = new Promise<void>((done) => { release = done; });
  let started = () => {};
  const startSeen = new Promise<void>((done) => { started = done; });
  const run = scenario.runtime({ pause: async (point) => { if (point === "after_start") { started(); await holding; } } });
  const pass = scenario.workOnce(run);
  await startSeen;

  await scenario.setStop(true);
  const recover = () => scenario.runtime().recoverReminder({ commandId, workspaceId, actorUserId: scenario.admin.userId, note: "drain" });
  assert.equal((await recover()).outcome, "unknown");
  scenario.advance(31_000);
  assert.equal((await drain()).reconciling, 1);
  assert.equal((await recover()).outcome, "succeeded");
  release();
  await pass;
  assert.equal((await scenario.command(commandId)).status, "completed");
  assert.equal(await scenario.attempts({ workspaceId }), 1);
  await scenario.setStop(false);
});

test("a disabled process setting never cancels but still frees expired marked work", async () => {
  const marked = await held({ mark: true });
  scenario.advance(31_000);
  assert.deepEqual(await drain(false), { cancelled: 0, reconciling: 1, awaitingDeadline: 0 });
  assert.equal((await scenario.command(marked)).status, "reconciling");
});
