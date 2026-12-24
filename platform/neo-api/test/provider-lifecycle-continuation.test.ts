import assert from "node:assert/strict";
import { test } from "node:test";

import { openDatabase, testPostgresDatabaseUrl } from "../src/shared/db";
import { durableOutboxDispatchMarker, runDurableWorkerOnce } from "../src/shared/durable-queue";
import type { ManagedPausePoint } from "../src/neo-core/provider-lifecycle-reminder";
import { createScenario, type Scenario } from "./support/provider-lifecycle-scenario";

/** Acceptance: suspended continuation, stops that outlive rollback, expiry across lock waits, unaware workers. */

async function withScenario(label: string, run: (scenario: Scenario) => Promise<void>) {
  const scenario = await createScenario(label);
  try {
    await run(scenario);
  } finally {
    await scenario.close();
  }
}

for (const point of ["before_mark", "after_mark"] satisfies ManagedPausePoint[]) {
  for (const allowContinuation of [true, false]) {
    test(`suspension ${point} with continuation ${allowContinuation ? "permitted" : "denied"}`, async () => {
      await withScenario(`cont_${point}_${allowContinuation ? "yes" : "no"}`, async (scenario) => {
        const run = scenario.runtime({ pause: async (at) => {
          if (at === point) await scenario.transition({ action: "suspend", reason: "maintenance", allowContinuation });
        } });
        const { commandId } = await scenario.queue(run);
        await scenario.workOnce(run);
        assert.equal(await scenario.attempts(), allowContinuation ? 1 : 0);
        if (allowContinuation) assert.equal((await scenario.command(commandId)).status, "completed");
      });
    });
  }
}

test("a disabled operation stays denied for the old pin after rollback to a revision declaring it enabled", async () => {
  await withScenario("deny_rollback", async (scenario) => {
    const second = await scenario.publishRevision("2");
    await scenario.transition({ action: "activate", reason: "reviewed_release", revisionId: second });
    const run = scenario.runtime({ pause: async (at) => {
      if (at !== "before_mark") return;
      await scenario.transition({ action: "disable_operation", reason: "policy_change", operation: "reminder_create" });
      await scenario.transition({
        action: "rollback", reason: "rollback", revisionId: scenario.revisionId, expectedSelectedRevisionId: second,
      });
    } });
    const { commandId } = await scenario.queue(run);
    await scenario.workOnce(run);
    assert.equal(await scenario.attempts(), 0);
    assert.equal((await scenario.command(commandId)).registryRevisionId, second);
    assert.notEqual((await scenario.review(scenario.runtime())).reviewed.status, "review");
  });
});

test("evidence that expires while the guard waits for a lock does not start", async () => {
  await withScenario("expiry", async (scenario) => {
    const short = await scenario.publishRevision("2", { expiresAt: scenario.at(10_000) });
    await scenario.transition({ action: "activate", reason: "reviewed_release", revisionId: short });
    const observer = openDatabase(testPostgresDatabaseUrl(), { schema: scenario.schema, dropSchemaOnClose: false });
    let release = () => {};
    const released = new Promise<void>((done) => { release = done; });
    let blocker: Promise<void> | undefined;
    try {
      const run = scenario.runtime({ pause: async (at) => {
        if (at !== "after_mark") return;
        let locked = () => {};
        const held = new Promise<void>((done) => { locked = done; });
        blocker = observer.transaction(async (tx) => {
          await tx.queryOne("SELECT id FROM neo_provider_targets WHERE id = $1 FOR UPDATE", [scenario.targetId]);
          locked();
          await released;
        });
        await held;
      } });
      await scenario.queue(run);
      const pass = scenario.workOnce(run);
      const deadline = Date.now() + 10_000;
      const waiting = async () => Number((await scenario.db.queryOne<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%neo_provider_targets%FOR SHARE%'`))!.count);
      while (Date.now() < deadline && await waiting() === 0) await new Promise((done) => setTimeout(done, 20));
      assert.equal(await waiting(), 1, "the guard must be observed waiting on the target lock");
      scenario.advance(15_000);
      release();
      await pass;
      assert.equal(await scenario.attempts(), 0);
    } finally {
      release();
      await blocker;
      await observer.close();
    }
  });
});

test("a worker composed without the fixture never claims managed work", async () => {
  await withScenario("unaware", async (scenario) => {
    const { commandId } = await scenario.queue();
    const result = await runDurableWorkerOnce(scenario.db, {
      inbox: () => undefined,
      outbox: () => assert.fail("an unaware worker must not receive the managed command"),
    }, { now: scenario.clock(), clock: scenario.clock });
    assert.equal(result.outbox, undefined);
    const command = await scenario.command(commandId);
    assert.deepEqual([command.status, command.attempts, durableOutboxDispatchMarker(command)], ["pending", 0, undefined]);
  });
});
