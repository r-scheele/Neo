import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { createNeoExternalConnections, NEO_EXTERNAL_CONTRACT } from "../src/neo-core/external-connections";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { getOrCreateHomesParticipant } from "../src/homes/homes-listings";
import { deleteHomesParticipantData } from "../src/homes/homes-privacy";
import { homesErasureAuthority } from "./homes-erasure-fixture";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import {
  claimNextOutboxCommand, enqueueOutboxCommand, getOutboxCommand, markDurableOutboxDispatchStarted, NEO_PROVIDER_CAPABILITY, renewDurableOutboxClaim,
  replayOutboxCommand, resolveOutboxReconciliation, runDurableWorkerOnce,
  TransientProviderError,
} from "../src/shared/durable-queue";
import {
  capabilityReference, createProviderCapabilityBindingDirectory, defineProviderCapability, projectProviderCapabilityTools, type ProviderCapabilityContract,
} from "../src/shared/platform/domain-capability-contract";
import {
  bindProviderCapability, providerCapabilityCommandReference, UnsupportedCapabilityOwnerError, type CapabilityRequest,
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
      connectionGeneration: 1, adapterVersion: "synthetic-adapter-v1" as const, owner: "workspace" as const, dispatchTimeoutMs: 60_000,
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
      verifyReceipt: async (intent, reference) => {
        const recorded = await db.queryOne<{ provider_reference: string }>(
          "SELECT provider_reference FROM outbox_commands WHERE idempotency_key = $1",
          [JSON.stringify([intent.tenantId, "sandbox-calendar", intent.idempotencyKey])],
        );
        assert.equal(recorded?.provider_reference, reference);
        return {
          outcome: "succeeded", reference, targetId: adapter.targetId, connectionGeneration: 1,
          revision: intent.revision, idempotencyKey: intent.idempotencyKey, observedAt: start,
        };
      },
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
    const otherTarget = bindProviderCapability(db, actionContract, { ...adapter, targetId: "other-target" }, allow, { clock });
    const nextGeneration = bindProviderCapability(db, actionContract, { ...adapter, connectionGeneration: 2 }, allow, { clock });
    const directory = createProviderCapabilityBindingDirectory([capability, next, otherTarget, nextGeneration].map(
      (binding) => ({ ...binding.bindingKey, binding }),
    ));
    assert.equal(directory.pinned(otherTarget.bindingKey).binding, otherTarget);
    assert.equal(directory.pinned(nextGeneration.bindingKey).binding, nextGeneration);
    for (const owner of ["commerce", "personal"] as const) {
      assert.throws(() => bindProviderCapability(db, actionContract, { ...adapter, owner }, allow, { clock }), UnsupportedCapabilityOwnerError);
    }
    assert.equal((await next.execute(sampleRequest, { approval })).status, "failed");
    const [first, duplicate] = await Promise.all([
      directory.pinned(capability.bindingKey).binding.execute(sampleRequest, { approval }),
      directory.pinned(capability.bindingKey).binding.execute(sampleRequest, { approval }),
    ]);
    assert.equal(first.status, "queued");
    assert.deepEqual(duplicate, first);
    assert.equal(calls, 0);
    assert.deepEqual(await capability.execute(sampleRequest, { approval: { ...approval, eventId: "other-event" } }),
      { status: "failed", code: "policy_denied" });

    const other = { ...sampleRequest, tenantId: "another-workspace" };
    const otherReview = await capability.review(other, { summary: "Another synthetic workspace", expiresAt });
    assert.equal(otherReview.status, "review");
    const independentKey = await capability.execute(other, { approval: { ...otherReview, eventId: "another-event" } });
    assert.equal(independentKey.status, "queued");
    assert.notEqual(independentKey.commandId, first.commandId);
    assert.notEqual((await getOutboxCommand(db, independentKey.commandId)).idempotencyKey,
      (await getOutboxCommand(db, first.commandId)).idempotencyKey);
    await db.execute("UPDATE outbox_commands SET next_attempt_at = $1 WHERE id = $2", [expiresAt, independentKey.commandId]);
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
      adapterVersion: "sandbox-calendar-adapter-v1" as const, connectionGeneration: connection.generation,
      owner: "workspace" as const, dispatchTimeoutMs: 60_000 };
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
        if (dispatches === 1) await afterDispatch;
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
      assert.deepEqual(unsettled.response, {
        dispatchState: "started", startedAt: start, deadline: "2026-12-22T09:01:00.000Z", attempt: original!.leaseOwner,
      });
      assert.equal(unsettled.providerReference, undefined);

      // The original worker makes no settlement write after its provider call.
      time = "2026-12-22T09:00:20.000Z";
      assert.equal(await renewDurableOutboxClaim(db, original!, time), true);
      time = "2026-12-22T09:00:31.000Z";
      assert.equal(await claimNextOutboxCommand(db, "too-early-worker", { now: time }), undefined);
      time = "2026-12-22T09:00:51.000Z";
      let replacementEntries = 0;
      const worker = { inbox: () => undefined, outbox: (command: typeof original & object) => {
        replacementEntries++;
        return action.dispatch(command);
      } };
      const recovered = await runDurableWorkerOnce(db, worker, { workerId: "replacement-worker", now: time });
      assert.equal(recovered.outbox?.status, "reconciling");
      assert.equal(dispatches, 1, "Replacement must not make a second provider call");
      assert.equal(replacementEntries, 0, "Reclaim does not run the real dispatch handler");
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
      const rotated = bindProviderCapability(db, actionContract, {
        ...binding, contract: actionContract, connectionGeneration: connection.generation + 1,
        invoke: async () => assert.fail("Reconciliation does not dispatch"),
      }, policy, { clock: sandboxClock });
      const versions = createProviderCapabilityBindingDirectory([action, rotated].map(
        (binding) => ({ ...binding.bindingKey, binding }),
      ));
      await assert.rejects(() => rotated.verifyReceipt(queued.commandId, reference, "succeeded"), { code: "unsupported" });
      const pinned = versions.pinned(providerCapabilityCommandReference(recovered.outbox!));
      const evidence = await pinned.binding.verifyReceipt(queued.commandId, reference, "succeeded");
      assert.equal(evidence.verified, true);
      await assert.rejects(() => resolveOutboxReconciliation(db, queued.commandId, {
        outcome: "succeeded", providerReference: reference, evidence: { ...evidence, commandId: unrelated.id },
        actor: { actorType: "system", actorId: "test" }, note: "Proof from a different command",
      }), /requires evidence/);
      resume();
      await dispatch;
      assert.equal((await getOutboxCommand(db, queued.commandId)).providerReference, reference);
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

test("committed marker rejects another dispatch under the same live lease", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    let calls = 0;
    const capability = bindProviderCapability(db, actionContract, {
      contract: actionContract, targetId: "synthetic-sandbox", providerState: "test", owner: "workspace",
      adapterVersion: "sandbox-adapter-v1", connectionGeneration: 1, dispatchTimeoutMs: 45_000,
      invoke: async () => { calls++; return { status: "dispatched", reference: "synthetic-receipt" }; },
    }, async () => "allowed", { clock });
    const review = await capability.review(sampleRequest, { summary: "Synthetic marker guard", expiresAt });
    assert.equal(review.status, "review");
    const queued = await capability.execute(sampleRequest, { approval: { ...review, eventId: "marker-approval" } });
    assert.equal(queued.status, "queued");
    const claim = await claimNextOutboxCommand(db, "original", { now: start });
    assert.equal(claim?.id, queued.commandId);
    await assert.rejects(() => capability.dispatch(claim!));
    await assert.rejects(() => capability.dispatch(claim!));
    assert.equal(calls, 1, "The marker rejects a duplicate even under the same lease");
  } finally {
    await db.close();
  }
});

test("tampered approvals fail at confirmation and dispatch, before the provider runs", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    let calls = 0;
    const capability = bindProviderCapability(db, actionContract, {
      contract: actionContract, targetId: "sandbox-target", providerState: "test", owner: "workspace",
      adapterVersion: "sandbox-adapter-v1", connectionGeneration: 1, dispatchTimeoutMs: 45_000,
      invoke: async () => { calls++; return { status: "dispatched", reference: "unexpected" }; },
    }, async () => "allowed", { clock });
    for (const phase of ["confirm", "dispatch", "claimed-digest"] as const) {
      const request = { ...sampleRequest, idempotencyKey: phase, sessionId: phase, subjectId: phase };
      const review = await capability.review(request, { summary: "Synthetic approved payment terms", expiresAt });
      assert.equal(review.status, "review");
      const approval = { ...review, eventId: "review-event" };
      const queued = phase === "confirm" ? undefined : await capability.execute(request, { approval });
      if (phase === "claimed-digest") {
        await db.execute("UPDATE platform_pending_confirmations SET confirmation_digest = $1 WHERE id = $2", ["wrong-digest", review.id]);
      } else {
        await db.execute(
          "UPDATE platform_pending_confirmations SET canonical_payload_json = jsonb_set(canonical_payload_json::jsonb, '{input}', to_jsonb($1::text))::text WHERE id = $2",
          ["edited-terms", review.id],
        );
      }
      if (!queued) {
        // Even matching the altered stored payload is insufficient with the original digest.
        assert.deepEqual(await capability.execute({ ...request, input: "edited-terms" }, { approval }),
          { status: "failed", code: "policy_denied" });
      } else {
        assert.equal(queued.status, "queued");
        const result = await runDurableWorkerOnce(db, { inbox: () => undefined, outbox: capability.dispatch }, { now: start });
        assert.equal(result.outbox?.id, queued.commandId);
        assert.equal(result.outbox?.status, "dead_letter");
        assert.equal(result.outbox?.reconciliationStatus, "failed");
      }
    }
    assert.equal(calls, 0);
  } finally {
    await db.close();
  }
});

test("unsent failures release ordering, transient database errors retry, and negative proof closes an uncertain attempt", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    let time = start;
    let failPolicy = false;
    let calls = 0;
    const capability = bindProviderCapability(db, actionContract, {
      contract: actionContract, targetId: "sandbox-target", providerState: "test", owner: "workspace",
      adapterVersion: "sandbox-adapter-v1", connectionGeneration: 1, dispatchTimeoutMs: 45_000,
      invoke: async () => { calls++; return { status: "dispatched", reference: "dispatch-ref" }; },
    }, async () => {
      if (failPolicy) throw Object.assign(new Error("Synthetic database deadlock"), { code: "40P01" });
      return "allowed";
    }, {
      clock: () => new Date(time),
      verifyNotReceived: async (intent) => ({
        targetId: intent.targetId, connectionGeneration: intent.connectionGeneration, idempotencyKey: intent.idempotencyKey,
        revision: intent.revision, observedAt: time,
      }),
    });
    const enqueue = async (key: string, end = expiresAt) => {
      const request = { ...sampleRequest, sessionId: key, idempotencyKey: key };
      const review = await capability.review(request, { summary: "Synthetic delivery", expiresAt: end });
      assert.equal(review.status, "review");
      const result = await capability.execute(request, { approval: { ...review, eventId: key } });
      assert.equal(result.status, "queued");
      return result.commandId;
    };
    const worker = { inbox: () => undefined, outbox: capability.dispatch };
    const staleId = await enqueue("stale", "2026-12-22T09:00:01.000Z");
    const retryId = await enqueue("brief-deadlock");
    time = "2026-12-22T09:00:02.000Z";
    const stale = (await runDurableWorkerOnce(db, worker, { now: time })).outbox;
    assert.equal(stale?.id, staleId);
    assert.equal(stale?.status, "dead_letter");
    assert.equal(stale?.reconciliationStatus, "failed");
    failPolicy = true;
    const retry = (await runDurableWorkerOnce(db, worker, { now: time })).outbox;
    assert.equal(retry?.id, retryId);
    assert.equal(retry?.status, "retry");
    assert.equal(retry?.response, undefined);
    assert.equal(retry?.attempts, 1);
    failPolicy = false;
    time = retry!.nextAttemptAt;

    // The first worker dies after recording a marker, before it enters the transport.
    const claim = await claimNextOutboxCommand(db, "original", { now: time });
    assert.equal(claim?.id, retryId);
    assert.equal(await db.transaction((tx) => markDurableOutboxDispatchStarted(
      tx, claim!, time, new Date(Date.parse(time) + 1000).toISOString(),
    )), true);
    time = new Date(Date.parse(time) + 2000).toISOString();
    const abandoned = (await runDurableWorkerOnce(db, worker, { now: time })).outbox;
    assert.equal(abandoned?.id, retryId);
    assert.equal(abandoned?.status, "reconciling");
    const after = await enqueue("after-proof");
    assert.equal((await runDurableWorkerOnce(db, worker, { now: time })).outbox, undefined);
    assert.equal(calls, 0);
    const proof = await capability.verifyNotReceived(retryId);
    assert.equal(proof.verified, true);
    const resolved = await resolveOutboxReconciliation(db, retryId, {
      outcome: "not_received", evidence: proof, actor: { actorType: "system", actorId: "test" }, note: "Original attempt absent",
    });
    assert.equal(resolved.status, "dead_letter");
    assert.equal(resolved.reconciliationStatus, "failed");
    // A different worker dies with a claim but without starting dispatch. The attempt is safe to take over.
    const unstarted = await claimNextOutboxCommand(db, "worker-before-marker", { now: time, leaseMs: 1000 });
    assert.equal(unstarted?.id, after);
    assert.equal(unstarted?.response, undefined);
    time = new Date(Date.parse(time) + 2000).toISOString();
    const next = (await runDurableWorkerOnce(db, worker, { now: time })).outbox;
    assert.equal(next?.id, after);
    assert.equal(next?.status, "reconciling");
    assert.equal(calls, 1);
  } finally {
    await db.close();
  }
});

test("heartbeat renews only the current owner and stops at the dispatch deadline", async (t) => {
  const db = openTestDatabase();
  const timers = t.mock.timers;
  timers.enable({ apis: ["setInterval", "setTimeout"] });
  let release!: () => void;
  const paused = new Promise<void>((resolve) => { release = resolve; });
  try {
    await runMigrations(db);
    let entered!: () => void;
    const dispatched = new Promise<void>((resolve) => { entered = resolve; });
    let calls = 0;
    let time = start;
    let wrongOwnerCheck = false;
    const capability = bindProviderCapability(db, actionContract, {
      contract: actionContract, targetId: "sandbox-target", providerState: "test", owner: "workspace",
      adapterVersion: "sandbox-adapter-v1", connectionGeneration: 1, dispatchTimeoutMs: 45_000,
      invoke: async () => {
        calls++;
        if (wrongOwnerCheck) return { status: "dispatched", reference: "unexpected-wrong-owner" };
        entered();
        await paused;
        return { status: "dispatched", reference: "late-reference" };
      },
    }, async () => "allowed", { clock: () => new Date(time) });
    const review = await capability.review(sampleRequest, { summary: "Synthetic deadline", expiresAt });
    assert.equal(review.status, "review");
    const record = await capability.execute(sampleRequest, { approval: { ...review, eventId: "deadline" } });
    assert.equal(record.status, "queued");
    const worker = {
      inbox: () => undefined,
      outbox: async (command: NonNullable<Awaited<ReturnType<typeof claimNextOutboxCommand>>>) => {
        wrongOwnerCheck = true;
        try {
          await assert.rejects(() => capability.dispatch({ ...command, leaseOwner: "different-worker" }));
        } finally {
          wrongOwnerCheck = false;
        }
        assert.equal(calls, 0);
        return capability.dispatch(command);
      },
    };
    const original = runDurableWorkerOnce(db, worker, { now: start, clock: () => time, workerId: "real-original" });
    try {
      await Promise.race([dispatched, original.then(() => assert.fail("Expected call within the live lease"))]);
      time = "2026-12-22T09:00:20.000Z";
      timers.tick(10_000);
      let observed = await getOutboxCommand(db, record.commandId);
      for (let count = 0; count < 12 && observed.leaseExpiresAt === "2026-12-22T09:00:30.000Z"; count++) {
        observed = await getOutboxCommand(db, record.commandId);
      }
      assert.equal(observed.leaseExpiresAt, "2026-12-22T09:00:45.000Z", "Heartbeat must extend the lease only through the deadline");
      time = "2026-12-22T09:00:46.000Z";
      timers.tick(35_000);
      await original;
      const recovered = (await runDurableWorkerOnce(db, {
        inbox: () => undefined, outbox: capability.dispatch,
      }, { now: time, workerId: "real-replacement" })).outbox;
      assert.equal(recovered?.status, "reconciling");
      assert.equal(calls, 1);
    } finally {
      release();
      await original;
    }
    let late = await getOutboxCommand(db, record.commandId);
    for (let count = 0; count < 12 && !late.providerReference; count++) late = await getOutboxCommand(db, record.commandId);
    assert.equal(late.providerReference, "late-reference");
  } finally {
    timers.reset();
    await db.close();
  }
});

test("Homes erasure clears provider data and preserves a redacted uncertain attempt", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const tenantId = "neo-homes";
    const phoneNumber = "+2348010499001";
    const participant = await getOrCreateHomesParticipant(db, { tenantId, phoneNumber, now: start });
    const contract = defineProviderCapability({ ...actionContract, id: "homes.provider_sync" });
    let calls = 0;
    const binding = bindProviderCapability(db, contract, {
      contract, owner: "homes", providerState: "test", targetId: "synthetic-private-target",
      adapterVersion: "homes-sandbox-v1", connectionGeneration: 1, dispatchTimeoutMs: 45_000,
      invoke: async () => { calls++; return { status: "dispatched", reference: "synthetic-private-reference" }; },
    }, async () => "allowed", { clock });
    const items = [];
    for (const status of ["sent", "in-flight", "pending"] as const) {
      const request = {
        ...sampleRequest, tenantId, actorId: participant.id, subjectId: participant.id, sessionId: status,
        idempotencyKey: `key-${status}-${phoneNumber.slice(1)}`, input: phoneNumber.slice(1),
      };
      const review = await binding.review(request, { summary: `Synthetic review for ${phoneNumber}`, expiresAt });
      assert.equal(review.status, "review");
      const queued = await binding.execute(request, { approval: { ...review, eventId: status } });
      assert.equal(queued.status, "queued");
      items.push({ status, id: queued.commandId, reviewId: review.id });
    }
    const worker = { inbox: () => undefined, outbox: binding.dispatch };
    const sent = (await runDurableWorkerOnce(db, worker, { now: start })).outbox;
    assert.equal(sent?.id, items[0].id);
    assert.equal(sent?.providerReference, "synthetic-private-reference");
    assert.equal(calls, 1);
    // The next related action correctly stays pending. Move a separate synthetic claim into
    // dispatching state to check erasure's in-flight branch without delivering it.
    const inFlight = items[1].id;
    await db.execute(
      "UPDATE outbox_commands SET status = 'processing', response_json = $1 WHERE id = $2",
      [JSON.stringify({ dispatchState: "started", startedAt: start, deadline: expiresAt, attempt: "synthetic-lost-worker" }), inFlight],
    );

    await deleteHomesParticipantData(db, {
      tenantId, participantId: participant.id, actorId: "privacy-fulfilment", sourceEventId: "synthetic-erase",
      traceId: "synthetic-erase", authority: await homesErasureAuthority(db, tenantId, participant.id),
    });
    for (const item of items) {
      const erased = await getOutboxCommand(db, item.id);
      assert.ok(erased.privacyErasedAt);
      assert.deepEqual(erased.payload, {});
      assert.equal(erased.providerReference, undefined);
      assert.equal(erased.actionId, undefined);
      assert.equal(erased.status, item.status === "pending" ? "cancelled" : "reconciling");
      assert.deepEqual(erased.response, item.status === "pending" ? undefined : { dispatchState: "started", outcome: "unknown" });
      const confirmation = await db.queryOne<{ canonical_payload_json: string; idempotency_key: string; subject_id: string }>(
        "SELECT canonical_payload_json, idempotency_key, subject_id FROM platform_pending_confirmations WHERE id = $1", [item.reviewId],
      );
      assert.equal(confirmation?.canonical_payload_json, "{}");
      assert.equal(confirmation?.subject_id, `deleted:${item.reviewId}`);
      assert.equal(confirmation?.idempotency_key, `deleted:${item.reviewId}`);
      assert.doesNotMatch(JSON.stringify(erased), /synthetic-private|2348010499001/);
    }
    assert.deepEqual(await binding.verifyReceipt(items[0].id, "synthetic-private-reference", "succeeded"),
      { status: "erased", outcome: "unknown" });
    assert.equal((await runDurableWorkerOnce(db, worker, { now: expiresAt })).outbox, undefined);
    assert.equal(calls, 1);
  } finally {
    await db.close();
  }
});
