import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { createManagedReminderRuntime } from "../src/neo-core/provider-lifecycle-reminder";
import type { AppDatabase } from "../src/shared/db";
import { replayOutboxCommand } from "../src/shared/durable-queue";
import { revokeFixtureAuthority } from "./support/provider-lifecycle-fixture";
import { createScenario, type Scenario } from "./support/provider-lifecycle-scenario";

/** Acceptance: original-attempt recovery through the real HTTP composition. */

let scenario: Scenario;
let http: Awaited<ReturnType<Scenario["serve"]>>;
before(async () => {
  scenario = await createScenario("callback");
  http = await scenario.serve();
});
after(async () => {
  await http?.close();
  await scenario?.close();
});

async function state(commandId: string) {
  const command = await scenario.command(commandId);
  return { status: command.status, reference: command.providerReference ?? null };
}

async function settlements(commandId: string) {
  const row = await scenario.db.queryOne<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM audit_logs WHERE entity_id = $1 AND action = 'outbox.reconciliation_succeeded'`,
    [commandId]);
  return Number(row!.count);
}

async function usage(workspaceId: string) {
  return await scenario.db.query<{ units: number; cost_status: string }>(
    "SELECT units, cost_status FROM neo_provider_fixture_attempts WHERE workspace_id = $1", [workspaceId]);
}

const recover = (commandId: string, workspaceId: string, as?: { cookie: string; sessionId: string }) =>
  http.post(`/reminder/${commandId}/recover`, { workspaceId }, as);

test("a signed receipt settles the lost acknowledgement, and replaying it has one effect", async () => {
  const workspaceId = await scenario.workspace();
  const { commandId } = await scenario.lostAcknowledgement({ workspaceId });
  assert.deepEqual(await state(commandId), { status: "reconciling", reference: null });
  const receipt = await scenario.receiptFor(commandId);
  const signed = scenario.signer.sign(receipt, scenario.clock());

  const first = await http.deliver(signed.body, signed);
  assert.equal(first.status, 200);
  assert.equal(first.data.result?.outcome, "succeeded");
  assert.deepEqual(await state(commandId), { status: "completed", reference: receipt.attemptId });

  const replay = await http.deliver(signed.body, signed);
  assert.equal(replay.data.result?.outcome, "duplicate");
  assert.equal(await settlements(commandId), 1);
  assert.deepEqual(await usage(workspaceId), [{ units: 1, cost_status: "unknown" }]);
});

test("concurrent identical receipts settle once", async () => {
  const workspaceId = await scenario.workspace();
  const { commandId } = await scenario.lostAcknowledgement({ workspaceId });
  const signed = scenario.signer.sign(await scenario.receiptFor(commandId), scenario.clock());
  const results = await Promise.all([1, 2, 3].map(() => http.deliver(signed.body, signed)));
  assert.deepEqual(results.map(({ data }) => data.result?.outcome).sort(), ["duplicate", "duplicate", "succeeded"]);
  assert.equal(await settlements(commandId), 1);
});

test("a tampered body, re-stamped timestamp, missing metadata or stale signature settles nothing", async () => {
  const workspaceId = await scenario.workspace();
  const { commandId } = await scenario.lostAcknowledgement({ workspaceId });
  const receipt = await scenario.receiptFor(commandId);
  const signed = scenario.signer.sign(receipt, scenario.clock());
  const tampered = Buffer.from(signed.body.toString("utf8").replace(receipt.attemptId, "another-reference"));
  const restamped = scenario.at(scenario.offset + 60_000);

  assert.equal((await http.deliver(tampered, signed)).status, 401);
  assert.equal((await http.deliver(signed.body, { signature: signed.signature, timestamp: restamped })).status, 401);
  assert.equal((await http.deliver(signed.body, { signature: signed.signature })).status, 401);
  assert.equal((await http.deliver(signed.body, { timestamp: signed.timestamp })).status, 401);
  const old = scenario.signer.sign(receipt, scenario.at(scenario.offset - 16 * 60_000));
  assert.equal((await http.deliver(old.body, old)).status, 401);
  assert.deepEqual(await state(commandId), { status: "reconciling", reference: null });
  assert.equal(await settlements(commandId), 0);
});

test("a receipt for a different scope leaves the attempt unknown", async () => {
  const workspaceId = await scenario.workspace();
  const { commandId } = await scenario.lostAcknowledgement({ workspaceId });
  const receipt = await scenario.receiptFor(commandId);
  for (const wrong of [
    { targetId: "other-target" }, { revisionId: "other-revision" }, { revocationFence: receipt.revocationFence + 1 },
    { connectionGeneration: receipt.connectionGeneration + 1 },
  ]) {
    const signed = scenario.signer.sign({ ...receipt, ...wrong }, scenario.clock());
    assert.equal((await http.deliver(signed.body, signed)).data.result?.outcome, "unknown", JSON.stringify(wrong));
  }
  const foreign = scenario.signer.sign({ ...receipt, workspaceId: scenario.workspaceId }, scenario.clock());
  assert.equal((await http.deliver(foreign.body, foreign)).status, 404);
  assert.deepEqual(await state(commandId), { status: "reconciling", reference: null });
});

test("a second reference for a settled attempt is held as a conflict", async () => {
  const workspaceId = await scenario.workspace();
  const { commandId } = await scenario.lostAcknowledgement({ workspaceId });
  const receipt = await scenario.receiptFor(commandId);
  const signed = scenario.signer.sign(receipt, scenario.clock());
  await http.deliver(signed.body, signed);
  const other = scenario.signer.sign({ ...receipt, attemptId: "conflicting-reference" }, scenario.clock());
  assert.equal((await http.deliver(other.body, other)).data.result?.reason, "reference_conflict");
  const command = await scenario.command(commandId);
  assert.equal(command.status, "reconciling");
  assert.equal(command.errorType, "LateProviderReferenceConflict");
  assert.equal(command.providerReference, receipt.attemptId);
});

test("recovery settles the original pin after the selection moved to a new revision", async () => {
  const workspaceId = await scenario.workspace();
  const { commandId } = await scenario.lostAcknowledgement({ workspaceId });
  const pinned = (await scenario.command(commandId)).registryRevisionId;
  const next = await scenario.publishRevision("2");
  await scenario.transition({ action: "activate", reason: "reviewed_release", revisionId: next });
  const response = await recover(commandId, workspaceId);
  assert.equal(response.data.result?.outcome, "succeeded");
  assert.equal((await scenario.command(commandId)).registryRevisionId, pinned);
  assert.equal(await scenario.attempts({ workspaceId }), 1);
});

test("recovery cannot be driven from another workspace", async () => {
  const workspaceId = await scenario.workspace();
  const { commandId } = await scenario.lostAcknowledgement({ workspaceId });
  const outsider = await scenario.operator();
  const outsiderWorkspace = await scenario.workspace(outsider);

  const foreign = await recover(commandId, outsiderWorkspace, outsider);
  assert.equal(foreign.status, 404);
  const uninvited = await recover(commandId, workspaceId, outsider);
  assert.equal(uninvited.status, 403);
  const ownerFromElsewhere = await recover(commandId, await scenario.workspace());
  assert.equal(ownerFromElsewhere.status, 404);
  assert.deepEqual(await state(commandId), { status: "reconciling", reference: null });
  assert.equal(await settlements(commandId), 0);
});

test("withdrawn recovery permission refuses both lookup and callback", async () => {
  const workspaceId = await scenario.workspace();
  const { commandId } = await scenario.lostAcknowledgement({ workspaceId });
  const signed = scenario.signer.sign(await scenario.receiptFor(commandId), scenario.clock());
  await revokeFixtureAuthority(scenario.db, { workspaceId, actorUserId: scenario.admin.userId, authority: "recover" });
  assert.equal((await recover(commandId, workspaceId)).status, 403);
  assert.equal((await http.deliver(signed.body, signed)).data.result?.reason, "authority_withdrawn");
  assert.deepEqual(await state(commandId), { status: "reconciling", reference: null });
});

test("permission withdrawn after evidence issuance leaves an empty reference", async () => {
  const workspaceId = await scenario.workspace();
  const { commandId } = await scenario.lostAcknowledgement({ workspaceId });
  const run = scenario.runtime({ pause: async (point) => {
    if (point === "after_evidence") {
      await revokeFixtureAuthority(scenario.db, { workspaceId, actorUserId: scenario.admin.userId, authority: "recover" });
    }
  } });
  const result = await run.recoverReminder({ commandId, workspaceId, actorUserId: scenario.admin.userId, note: "lookup" });
  assert.deepEqual([result.outcome, "reason" in result ? result.reason : null], ["unknown", "authority_withdrawn"]);
  assert.deepEqual(await state(commandId), { status: "reconciling", reference: null });
});

test("generic replay of a pinned command is refused and starts nothing", async () => {
  const workspaceId = await scenario.workspace();
  const { commandId } = await scenario.lostAcknowledgement({ workspaceId });
  await assert.rejects(replayOutboxCommand(scenario.db, commandId, { actorType: "admin", actorId: scenario.admin.userId }),
    /cannot be replayed/);
  assert.equal((await scenario.workOnce()).outbox, undefined);
  assert.equal(await scenario.attempts({ workspaceId }), 1);
});

test("recovery refuses an attempt whose saved approval or scoped idempotency key no longer proves it", async () => {
  for (const tamper of [
    `UPDATE platform_pending_confirmations SET payload_digest = 'tampered'
      WHERE id = (SELECT action_id FROM outbox_commands WHERE id = $1)`,
    `UPDATE platform_pending_confirmations SET status = 'invalidated'
      WHERE id = (SELECT action_id FROM outbox_commands WHERE id = $1)`,
    "UPDATE outbox_commands SET idempotency_key = 'foreign:' || id WHERE id = $1",
  ]) {
    const workspaceId = await scenario.workspace();
    const { commandId } = await scenario.lostAcknowledgement({ workspaceId });
    const signed = scenario.signer.sign(await scenario.receiptFor(commandId), scenario.clock());
    await scenario.db.execute(tamper, [commandId]);
    const looked = await recover(commandId, workspaceId);
    assert.equal(looked.data.result?.reason, "unproven_approval", tamper);
    assert.equal((await http.deliver(signed.body, signed)).data.result?.outcome, "unknown", tamper);
    assert.deepEqual(await state(commandId), { status: "reconciling", reference: null });
  }
});

test("a conflicting reference reopens under the same permission check, not after it", async () => {
  const workspaceId = await scenario.workspace();
  const { commandId } = await scenario.lostAcknowledgement({ workspaceId });
  const receipt = await scenario.receiptFor(commandId);
  const signed = scenario.signer.sign(receipt, scenario.clock());
  await http.deliver(signed.body, signed);

  // Withdraw permission the moment the first locking transaction ends; nothing may be written afterwards.
  let atWithdrawal: unknown;
  const row = async () => await scenario.db.queryOne(
    "SELECT status, error_type, response_json, updated_at FROM outbox_commands WHERE id = $1", [commandId]);
  const wrapped: AppDatabase = new Proxy(scenario.db, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== "transaction") return typeof value === "function" ? value.bind(target) : value;
      return async (...args: Parameters<AppDatabase["transaction"]>) => {
        const result = await target.transaction(...args);
        if (atWithdrawal === undefined) {
          await revokeFixtureAuthority(scenario.db, { workspaceId, actorUserId: scenario.admin.userId, authority: "recover" });
          atWithdrawal = await row();
        }
        return result;
      };
    },
  });
  const run = createManagedReminderRuntime(wrapped, {
    environment: "test", fixture: { ...scenario.fixture, isolatedDatabase: wrapped }, clock: scenario.clock,
  });
  const other = scenario.signer.sign({ ...receipt, attemptId: "conflicting-reference" }, scenario.clock());
  const result = await run.ingestReceipt(other.body, other.signature, other.timestamp);
  assert.equal(result.outcome, "unknown");
  assert.deepEqual(await row(), atWithdrawal);
});
