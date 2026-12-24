import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { durableOutboxDispatchMarker } from "../src/shared/durable-queue";
import { revokeFixtureAuthority } from "./support/provider-lifecycle-fixture";
import { createScenario, type Scenario } from "./support/provider-lifecycle-scenario";

/**
 * Acceptance: review, confirmation and marking take the lifecycle locks, so a cached selection cannot admit work
 * after a stop. Each case uses its own target state.
 */

async function withScenario(label: string, run: (scenario: Scenario) => Promise<void>) {
  const scenario = await createScenario(label);
  try {
    await run(scenario);
  } finally {
    await scenario.close();
  }
}

const commands = async (scenario: Scenario) => Number((await scenario.db.queryOne<{ count: string }>(
  "SELECT COUNT(*)::text AS count FROM outbox_commands"))!.count);

for (const [name, change] of [
  ["revoke", (scenario: Scenario) => scenario.transition({ action: "revoke", reason: "incident" })],
  ["suspend", (scenario: Scenario) => scenario.transition({ action: "suspend", reason: "maintenance", allowContinuation: true })],
  ["operation disable", (scenario: Scenario) => scenario.transition({ action: "disable_operation", reason: "policy_change", operation: "reminder_create" })],
] as const) {
  test(`${name} after review refuses confirmation and a new review despite a cached selection`, async () => {
    await withScenario(`adm_${name.split(" ")[0]}`, async (scenario) => {
      const run = scenario.runtime();
      const pending = await scenario.review(run);
      assert.equal(pending.reviewed.status, "review");
      await change(scenario);
      assert.notEqual((await scenario.confirm(pending)).status, "queued");
      assert.notEqual((await scenario.review(run)).reviewed.status, "review");
      assert.equal(await commands(scenario), 0);
    });
  });
}

for (const [name, change] of [
  ["revoke", (scenario: Scenario) => scenario.transition({ action: "revoke", reason: "incident" })],
  ["default-denied suspension", (scenario: Scenario) => scenario.transition({ action: "suspend", reason: "maintenance" })],
  ["consent withdrawal", (scenario: Scenario) => revokeFixtureAuthority(scenario.db,
    { workspaceId: scenario.workspaceId, actorUserId: scenario.admin.userId, authority: "execute" })],
  ["environment stop", (scenario: Scenario) => scenario.setStop(true)],
] as const) {
  test(`${name} before marking commits no marker and starts nothing`, async () => {
    await withScenario(`mark_${name.split(" ")[0].replaceAll("-", "_")}`, async (scenario) => {
      const run = scenario.runtime({ pause: async (point) => { if (point === "before_mark") await change(scenario); } });
      const { commandId } = await scenario.queue(run);
      // The claim has already committed, so the filter cannot be what refuses it.
      await scenario.workOnce(run);
      const command = await scenario.command(commandId);
      assert.equal(durableOutboxDispatchMarker(command), undefined);
      assert.equal(command.status, "dead_letter", "a refusal before the marker is known unsent");
      assert.equal(await scenario.attempts(), 0);
    });
  });
}

test("the web composition starts the selection listener", async () => {
  await withScenario("listener", async (scenario) => {
    const http = await scenario.serve();
    try {
      const listening = async () => Number((await scenario.db.queryOne<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM pg_stat_activity
         WHERE datname = current_database() AND query = 'LISTEN neo_provider_selection'`))!.count);
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && await listening() === 0) await new Promise((done) => setTimeout(done, 50));
      assert.equal(await listening(), 1);
    } finally {
      await http.close();
    }
  });
});
