import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { createNeoExternalConnections, NEO_EXTERNAL_CONTRACT } from "../src/neo-core/external-connections";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import {
  claimNextOutboxCommand, enqueueOutboxCommand, getOutboxCommand, NEO_PROVIDER_CAPABILITY, renewDurableOutboxClaim,
  replayOutboxCommand, resolveOutboxReconciliation, runDurableWorkerOnce,
  TransientProviderError,
} from "../src/shared/durable-queue";
import {
  capabilityReference, createProviderCapabilityDirectory, defineProviderCapability, projectProviderCapabilityTools, type ProviderCapabilityContract,
} from "../src/shared/platform/domain-capability-contract";
import {
  bindProviderCapability, providerCapabilityCommandReference, type CapabilityRequest,
} from "../src/shared/platform/domain-capability-provider";
import { defineDomainRuntimeRegistration, dispatchDomainAction, dispatchDomainRead } from "../src/shared/platform/domain-runtime";
import { compileDomainToolPlan } from "../src/shared/platform/domain-tools";

const start = "2026-12-22T09:00:00.000Z";
const expiresAt = "2026-12-22T09:05:00.000Z";
const clock = () => new Date(start);
const actionContract = defineProviderCapability({
  id: "sandbox-calendar.sync", version: "sandbox-calendar-v1", effect: "consequential",
  policyVersion: "sandbox-calendar-policy-v1", resultSchemaVersion: "sandbox-calendar-result-v1",
  permissions: ["calendar.sync"], input: capabilityReference, output: capabilityReference,
});
const readContract = defineProviderCapability({
  ...actionContract, id: "sandbox-calendar.inspect", effect: "read", permissions: ["calendar.read"],
});
const sampleRequest: CapabilityRequest = {
  tenantId: "synthetic-workspace", actorId: "synthetic-owner", subjectId: "synthetic-record",
  sessionId: "synthetic-session", purpose: "calendar-sync", revision: "1", idempotencyKey: "synthetic-command",
  input: "record-1",
};
const runtimeCapability = { version: "synthetic-runtime-v1" as const, contract: {} };

function runtime<TReadInput, TReadOutput, TActionInput, TActionOutput>(
  contracts: ProviderCapabilityContract<unknown, unknown>[],
  reads: (input: TReadInput) => Promise<TReadOutput>,
  actions: (input: TActionInput) => Promise<TActionOutput>,
) {
  const identity = { domain: "sandbox-calendar", adapterVersion: "synthetic-calendar-adapter-v1" } as const;
  return defineDomainRuntimeRegistration({
    ...identity, schemaVersion: "neo-domain-runtime-registration-v1",
    tools: projectProviderCapabilityTools({ ...identity, registryVersion: "synthetic-calendar-tools-v1" }, contracts),
    capabilities: {
      planner: runtimeCapability, goals: runtimeCapability, context: runtimeCapability, workflow: runtimeCapability,
      policy: runtimeCapability, responses: runtimeCapability, replay: runtimeCapability, persistence: runtimeCapability,
      telemetry: runtimeCapability, evaluation: runtimeCapability,
    },
    reads: { execute: reads }, actions: { execute: actions },
  });
}

test("PostgreSQL approval and outbox commit together, with exact scope and pinned adapter terms", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    let calls = 0;
    const adapter = {
      contract: actionContract, targetId: "synthetic-target", providerState: "test" as const,
      connectionGeneration: 1, adapterVersion: "synthetic-adapter-v1" as const,
      invoke: async (intent: { idempotencyKey: string; revision: string }) => {
        calls++;
        return {
          status: "confirmed" as const, output: "updated-record", receipt: {
            targetId: "synthetic-target", reference: "receipt-1", revision: intent.revision, connectionGeneration: 1,
            observedAt: start, idempotencyKey: intent.idempotencyKey,
          },
        };
      },
    };
    const allow = async () => "allowed" as const;
    const capability = bindProviderCapability(db, actionContract, adapter, allow, {
      clock,
      verifyReceipt: async (intent, reference) => ({
        outcome: "succeeded", reference, targetId: adapter.targetId, connectionGeneration: 1,
        revision: intent.revision, idempotencyKey: intent.idempotencyKey, observedAt: start,
      }),
    });
    const review = await capability.review(sampleRequest, { summary: "Sync synthetic record", expiresAt });
    assert.equal(review.status, "review");
    const approval = { ...review, eventId: "review-event" };

    for (const patch of [
      { tenantId: "another-workspace" }, { actorId: "another-actor" }, { subjectId: "another-record" },
      { sessionId: "another-session" }, { purpose: "another-purpose" }, { revision: "2" },
      { idempotencyKey: "another-command" }, { input: "record-2" },
    ]) {
      assert.deepEqual(await capability.execute({ ...sampleRequest, ...patch }, { approval }), { status: "failed", code: "policy_denied" });
    }
    assert.deepEqual(await capability.execute({ ...sampleRequest, quote: undefined }, { approval }), { status: "failed", code: "invalid" });
    for (const changed of [
      bindProviderCapability(db, { ...actionContract, permissions: ["calendar.write"] }, adapter, allow, { clock }),
      bindProviderCapability(db, { ...actionContract, policyVersion: "sandbox-calendar-policy-v2" }, adapter, allow, { clock }),
      bindProviderCapability(db, actionContract, { ...adapter, targetId: "changed-target" }, allow, { clock }),
      bindProviderCapability(db, actionContract, { ...adapter, adapterVersion: "synthetic-adapter-v2" }, allow, { clock }),
      bindProviderCapability(db, actionContract, { ...adapter, connectionGeneration: 2 }, allow, { clock }),
    ]) assert.deepEqual(await changed.execute(sampleRequest, { approval }), { status: "failed", code: "policy_denied" });
    assert.deepEqual(await capability.execute(sampleRequest, { approval, replay: true }), { status: "failed", code: "policy_denied" });

    const nextContract = defineProviderCapability({ ...actionContract, version: "sandbox-calendar-v2" });
    const next = bindProviderCapability(db, nextContract, { ...adapter, contract: nextContract }, allow, { clock });
    const directory = createProviderCapabilityDirectory([
      { ...capability.reference, binding: capability }, { ...next.reference, binding: next },
    ]);
    assert.equal((await next.execute(sampleRequest, { approval })).status, "failed");
    const [first, duplicate] = await Promise.all([
      directory.pinned(capability.reference).binding.execute(sampleRequest, { approval }),
      directory.pinned(capability.reference).binding.execute(sampleRequest, { approval }),
    ]);
    assert.equal(first.status, "queued");
    assert.deepEqual(duplicate, first);
    assert.equal(calls, 0);
    assert.deepEqual(await capability.execute(sampleRequest, { approval: { ...approval, eventId: "other-event" } }),
      { status: "failed", code: "policy_denied" });

    const other = { ...sampleRequest, tenantId: "another-workspace" };
    const otherReview = await capability.review(other, { summary: "Another synthetic workspace", expiresAt });
    assert.equal(otherReview.status, "review");
    assert.deepEqual(await capability.execute(other, { approval: { ...otherReview, eventId: "another-event" } }),
      { status: "failed", code: "policy_denied" });
    const retained = await db.queryOne<{ status: string }>("SELECT status FROM platform_pending_confirmations WHERE id = $1", [otherReview.id]);
    assert.equal(retained?.status, "awaiting_confirmation");
    const persisted = await db.queryOne<{ status: string; confirmation_digest: string; command_id: string; payload: string }>(
      `SELECT confirmation.status, confirmation.confirmation_digest, command.id AS command_id, confirmation.canonical_payload_json AS payload
       FROM platform_pending_confirmations confirmation JOIN outbox_commands command ON command.action_id = confirmation.id
       WHERE confirmation.id = $1`, [review.id],
    );
    assert.equal(persisted?.command_id, first.commandId);
    assert.equal(persisted?.status, "completed");
    assert.match(persisted?.confirmation_digest ?? "", /^[0-9a-f]{64}$/);
    assert.equal(JSON.parse(persisted!.payload).quote, null);

    const result = await runDurableWorkerOnce(db, {
      inbox: () => assert.fail("Unexpected inbox event"),
      outbox: (command) => {
        assert.equal(command.commandContractVersion, capability.reference.version);
        return directory.pinned(providerCapabilityCommandReference(command)).binding.dispatch(command);
      },
    }, { now: start });
    assert.equal(result.outbox?.status, "completed");
    assert.equal(result.outbox?.providerReference, "receipt-1");
    assert.equal(calls, 1);

    const settleRequest = { ...sampleRequest, idempotencyKey: "settlement-failure", sessionId: "settlement-session" };
    const settleReview = await capability.review(settleRequest, { summary: "Prove settlement failure", expiresAt });
    assert.equal(settleReview.status, "review");
    const settle = await capability.execute(settleRequest, { approval: { ...settleReview, eventId: "settlement-event" } });
    assert.equal(settle.status, "queued");
    const failure = await runDurableWorkerOnce(db, {
      inbox: () => undefined,
      outbox: capability.dispatch,
    }, { now: start, afterHandler: () => { throw new TransientProviderError("synthetic private response"); } });
    assert.equal(failure.outbox?.status, "reconciling");
    assert.equal(failure.outbox?.providerReference, "receipt-1");
    assert.doesNotMatch(JSON.stringify(failure.outbox), /synthetic private response/);
    assert.equal(calls, 2);
  } finally {
    await db.close();
  }
});

test("expired worker claim reconciles one real sandbox dispatch and verifies its original PostgreSQL receipt", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348010499000", name: "Synthetic Calendar Owner" });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Synthetic Calendar Team", environment: "test" });
    const actor = { actorUserId: owner.id, workspaceId: workspace.id };
    const credentials = { token: randomBytes(32).toString("hex"), webhookSecret: randomBytes(32).toString("hex") };
    const target = { provider: "synthetic-calendar", targetRef: "sandbox-calendar-target" };
    const scopes = ["calendar.read", "calendar.sync"];
    let time = start;
    const sandboxClock = () => new Date(time);
    const service = createNeoExternalConnections(db, {
      encryptionKey: randomBytes(32), now: sandboxClock,
      fixtures: [{
        ...target, workspaceId: workspace.id, scopes, outcome: "awaiting_receipt",
        credentialDigest: createHash("sha256").update(credentials.token).digest("hex"),
      }],
    });
    const connection = await service.connect(actor, { ...target, credentials, scopes, consented: true });
    const request = {
      ...sampleRequest, tenantId: workspace.id, actorId: owner.id, subjectId: randomUUID(),
      idempotencyKey: "synthetic-calendar-approved-command",
    };
    const policy = async (_database: typeof db, intent: {
      tenantId: string; actorId: string; revision: string; permissions: readonly string[];
    }) => {
      if (intent.tenantId !== actor.workspaceId || intent.actorId !== actor.actorUserId) return "policy_denied";
      const current = await service.inspect(actor, connection.id);
      return current.status === "active" && String(current.generation) === intent.revision
        && intent.permissions.every((permission) => current.scopes.includes(permission)) ? "allowed" : "policy_denied";
    };
    const binding = { targetId: connection.id, providerState: "sandbox" as const,
      adapterVersion: "sandbox-calendar-adapter-v1" as const, connectionGeneration: connection.generation };
    const read = bindProviderCapability(db, readContract, {
      ...binding, contract: readContract,
      invoke: async () => ({ status: "read", output: (await service.inspect(actor, connection.id)).status }),
    }, policy, { clock: sandboxClock });

    let sent!: (reference: string) => void;
    const providerRecordedEffect = new Promise<string>((resolve) => { sent = resolve; });
    let resume!: () => void;
    const afterDispatch = new Promise<void>((resolve) => { resume = resolve; });
    let dispatches = 0;
    const action = bindProviderCapability(db, actionContract, {
      ...binding, contract: actionContract,
      invoke: async (intent) => {
        const queued = await service.enqueue(actor, {
          connectionId: connection.id, scope: "calendar.sync", subjectId: intent.subjectId, idempotencyKey: intent.idempotencyKey,
        });
        dispatches++;
        const result = await service.dispatch(actor, { connectionId: connection.id, commandId: queued.id });
        assert.equal(result.status, "awaiting_receipt");
        sent(result.id);
        await afterDispatch;
        return { status: "dispatched", reference: result.id };
      },
    }, policy, {
      clock: sandboxClock,
      verifyReceipt: async (intent, reference) => {
        const evidence = await db.queryOne<{ received_at: string }>(
          `SELECT receipt.received_at FROM neo_external_receipts receipt
           JOIN neo_external_commands command ON command.id = receipt.command_id
           WHERE receipt.workspace_id = $1 AND receipt.connection_id = $2 AND receipt.generation = $3
             AND receipt.command_id = $4 AND receipt.status = 'succeeded'
             AND command.status = 'succeeded' AND command.subject_id = $5 AND command.idempotency_digest = $6`,
          [intent.tenantId, intent.targetId, intent.connectionGeneration, reference, intent.subjectId,
            createHash("sha256").update(intent.idempotencyKey).digest("hex")],
        );
        if (!evidence) return undefined;
        return {
          reference, outcome: "succeeded", targetId: intent.targetId, revision: intent.revision,
          connectionGeneration: intent.connectionGeneration, idempotencyKey: intent.idempotencyKey, observedAt: evidence.received_at,
        };
      },
    });

    const review = await action.review(request, { summary: "Sync the synthetic calendar", expiresAt });
    assert.equal(review.status, "review");
    const approval = { ...review, eventId: "calendar-review" };
    const registered = runtime([readContract, actionContract], read.execute,
      (input: CapabilityRequest) => action.execute(input, { approval }));
    assert.deepEqual(compileDomainToolPlan(registered.tools, ["inspect", "sync"]).map(({ kind }) => kind), ["read", "action"]);
    assert.deepEqual(await dispatchDomainRead(registered, "sandbox-calendar", request), { status: "read", output: "active" });
    const queued = await dispatchDomainAction(registered, "sandbox-calendar", request);
    assert.equal(queued.status, "queued");

    const original = await claimNextOutboxCommand(db, "original-worker", { now: time });
    assert.equal(original?.id, queued.commandId);
    assert.equal(original?.commandType, NEO_PROVIDER_CAPABILITY);
    const dispatch = action.dispatch(original!).catch((error: unknown) => error);
    try {
      const reference = await Promise.race([providerRecordedEffect, dispatch.then(() => assert.fail("Sandbox did not record the effect"))]);
      const unsettled = await getOutboxCommand(db, queued.commandId);
      assert.deepEqual(unsettled.response, { dispatchState: "started", startedAt: start });
      assert.equal(unsettled.providerReference, undefined);

      // The original worker makes no settlement write after its provider call.
      time = "2026-12-22T09:00:20.000Z";
      assert.equal(await renewDurableOutboxClaim(db, original!, time), true);
      time = "2026-12-22T09:00:31.000Z";
      assert.equal(await claimNextOutboxCommand(db, "too-early-worker", { now: time }), undefined);
      time = "2026-12-22T09:00:51.000Z";
      const worker = { inbox: () => undefined, outbox: () => assert.fail("Expired worker attempt was dispatched again") };
      const recovered = await runDurableWorkerOnce(db, worker, { workerId: "replacement-worker", now: time });
      assert.equal(recovered.outbox?.status, "reconciling");
      assert.equal(recovered.outbox?.providerReference, undefined);
      assert.equal(dispatches, 1);
      assert.equal(await renewDurableOutboxClaim(db, original!, time), false);
      const { command: unrelated } = await enqueueOutboxCommand(db, {
        tenantId: "another-workspace", domain: original!.domain, commandType: "domain_notification",
        aggregateType: original!.aggregateType, aggregateId: original!.aggregateId, orderingSequence: 0,
        payload: {}, idempotencyKey: "unrelated-calendar-work", provider: "synthetic", now: time,
      });
      const independent = await runDurableWorkerOnce(db, {
        inbox: () => undefined,
        outbox: (command) => {
          assert.equal(command.id, unrelated.id);
          return { response: { status: "done" } };
        },
      }, { now: time });
      assert.equal(independent.outbox?.status, "completed");
      await assert.rejects(() => replayOutboxCommand(db, queued.commandId, { actorType: "system", actorId: "test" }), /cannot be replayed/);
      await assert.rejects(() => resolveOutboxReconciliation(db, queued.commandId, {
        outcome: "failed", actor: { actorType: "system", actorId: "test" }, note: "No receipt",
      }), /requires evidence/);
      await assert.rejects(() => action.verifyReceipt(queued.commandId, reference, "succeeded"));

      const timestamp = String(sandboxClock().getTime());
      const rawBody = Buffer.from(JSON.stringify({
        contract: NEO_EXTERNAL_CONTRACT, ...target, eventId: "synthetic-calendar-receipt", commandId: reference,
        generation: connection.generation, status: "succeeded", connectionId: connection.id,
      }));
      const signature = createHmac("sha256", Buffer.from(credentials.webhookSecret, "hex"))
        .update(timestamp + ".").update(rawBody).digest("hex");
      assert.deepEqual(await service.receiveWebhook({ connectionId: connection.id, timestamp, rawBody, signature }), { outcome: "accepted" });
      await assert.rejects(() => action.verifyReceipt(queued.commandId, randomUUID(), "succeeded"));
      const evidence = await action.verifyReceipt(queued.commandId, reference, "succeeded");
      const resolved = await resolveOutboxReconciliation(db, queued.commandId, {
        outcome: "succeeded", providerReference: reference, evidence,
        actor: { actorType: "system", actorId: "synthetic-reconciler" }, note: "Verified sandbox calendar receipt", now: time,
      });
      assert.equal(resolved.status, "completed");
      assert.equal(resolved.reconciliationStatus, "succeeded");
      assert.equal(resolved.providerReference, reference);
    } finally {
      resume();
      await dispatch;
    }
    assert.equal(dispatches, 1);

    const revokedRequest = { ...request, idempotencyKey: "synthetic-calendar-revoked-command", sessionId: "new-session" };
    const revokedReview = await action.review(revokedRequest, { summary: "Sync a second time", expiresAt });
    assert.equal(revokedReview.status, "review");
    const revoked = await action.execute(revokedRequest, { approval: { ...revokedReview, eventId: "revoked-review" } });
    assert.equal(revoked.status, "queued");
    await service.revoke(actor, connection.id);
    const denied = await runDurableWorkerOnce(db, { inbox: () => undefined, outbox: action.dispatch }, { now: time });
    assert.equal(denied.outbox?.status, "dead_letter");
    assert.deepEqual(denied.outbox?.response, { status: "failed", code: "policy_denied" });
    assert.equal(dispatches, 1);
  } finally {
    await db.close();
  }
});
