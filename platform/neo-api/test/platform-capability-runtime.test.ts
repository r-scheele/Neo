import { AsyncLocalStorage } from "node:async_hooks";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { clearTimeout as clearRealTimeout, setTimeout as setRealTimeout } from "node:timers";

import { createUser } from "../src/commerce/commerce";
import { createNeoExternalConnections, NEO_EXTERNAL_CONTRACT } from "../src/neo-core/external-connections";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { getOrCreateHomesParticipant } from "../src/homes/homes-listings";
import { deleteHomesParticipantData } from "../src/homes/homes-privacy";
import { runOperationsConvergenceScan } from "../src/shared/operations/convergence-scanner";
import { readQueueTrace } from "../src/shared/queue-observability";
import { homesErasureAuthority } from "./homes-erasure-fixture";
import { type AppDatabase, openTestDatabase, runMigrations } from "../src/shared/db";
import {
  claimNextOutboxCommand, closeDurableOutboxReconciliationUnknown, closeErasedDurableOutboxReconciliation, DURABLE_DISPATCH_COMMAND_TYPES, durableProviderOutcome,
  completeOutboxCommand, enqueueOutboxCommand, previewDurableOutboxClose, getOutboxCommand,
  markDurableOutboxDispatchStarted, NEO_PROVIDER_CAPABILITY, recordDurableOutboxDispatchReference, renewDurableOutboxClaim,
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
import { withHomesCapabilityDispatchGate } from "../src/shared/platform/homes-capability-dispatch";

function milestone() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function waitForMilestone<T>(milestone: Promise<T>, message: string): Promise<T> {
  let timeout: ReturnType<typeof setRealTimeout> | undefined;
  try {
    return await Promise.race([milestone, new Promise<never>((_, reject) => {
      timeout = setRealTimeout(() => reject(new Error(message)), 5_000);
    })]);
  } finally {
    clearRealTimeout(timeout);
  }
}

function observeDatabase(db: AppDatabase, hooks: {
  execute?: (sql: string) => void;
  executed?: (sql: string, changes: number) => void;
  committed?: (sql: string) => void;
  advisory?: (key: string) => void;
}): AppDatabase {
  function wrap(target: AppDatabase, writes?: string[]): AppDatabase {
    return new Proxy(target, {
      get(obj, key) {
        if (key === "execute") return async (sql: string, params?: unknown[]) => {
          hooks.execute?.(sql);
          const result = await obj.execute(sql, params);
          if (Number(result.changes)) writes?.push(sql);
          hooks.executed?.(sql, Number(result.changes));
          return result;
        };
        if (key === "transaction") return async <T>(
          action: (tx: AppDatabase) => Promise<T> | T, options?: { requireTopLevel?: boolean },
        ) => {
          const pending: string[] = [];
          const result = await obj.transaction((tx) => action(wrap(tx, pending)), options);
          for (const sql of pending) hooks.committed?.(sql);
          return result;
        };
        if (key === "tryWithAdvisoryLock") return <T>(name: string, action: () => Promise<T> | T) => {
          hooks.advisory?.(name);
          return obj.tryWithAdvisoryLock!(name, action);
        };
        if (key === "withAdvisoryLock") return <T>(name: string, action: () => Promise<T> | T) => {
          hooks.advisory?.(name);
          return obj.withAdvisoryLock(name, action);
        };
        const value = Reflect.get(obj, key);
        return typeof value === "function" ? value.bind(obj) : value;
      },
    });
  }
  return wrap(db);
}

const start = "2026-12-22T09:00:00.000Z";
const expiresAt = "2026-12-22T09:05:00.000Z";
const clock = () => new Date(start);
const actionContract = defineProviderCapability({
  id: "neo-workspace.sync", ownerDomain: "neo-workspace", version: "sandbox-calendar-v1", effect: "consequential",
  policyVersion: "sandbox-calendar-policy-v1", resultSchemaVersion: "sandbox-calendar-result-v1",
  permissions: ["calendar.sync"], input: capabilityReference, output: capabilityReference,
});
const readContract = defineProviderCapability({
  ...actionContract, id: "neo-workspace.inspect", effect: "read", permissions: ["calendar.read"],
});
const sampleRequest: CapabilityRequest = {
  tenantId: "synthetic-workspace", actorId: "synthetic-owner", subjectId: "synthetic-record",
  sessionId: "synthetic-session", purpose: "calendar-sync", revision: "1", idempotencyKey: "synthetic-command",
  input: "record-1",
};
const runtimeCapability = { version: "synthetic-runtime-v1" as const, contract: {} };

async function assertParticipantLocked(db: AppDatabase, participantId: string) {
  await assert.rejects(() => db.queryOne("SELECT id FROM homes_participants WHERE id = $1 FOR UPDATE NOWAIT", [participantId]),
    { code: "55P03" });
}

function runtime<TReadInput, TReadOutput, TActionInput, TActionOutput>(
  contracts: ProviderCapabilityContract<unknown, unknown>[],
  reads: (input: TReadInput) => Promise<TReadOutput>,
  actions: (input: TActionInput) => Promise<TActionOutput>,
) {
  const identity = { domain: "neo-workspace", adapterVersion: "synthetic-calendar-adapter-v1" } as const;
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
          [JSON.stringify([intent.tenantId, "neo-workspace", intent.idempotencyKey])],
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
    assert.deepEqual(await dispatchDomainRead(registered, "neo-workspace", request), { status: "read", output: "active" });
    const queued = await dispatchDomainAction(registered, "neo-workspace", request);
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
      assert.ok("verified" in evidence);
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
    let policyError: string | undefined;
    let calls = 0;
    const capability = bindProviderCapability(db, actionContract, {
      contract: actionContract, targetId: "sandbox-target", providerState: "test", owner: "workspace",
      adapterVersion: "sandbox-adapter-v1", connectionGeneration: 1, dispatchTimeoutMs: 45_000,
      invoke: async () => { calls++; return { status: "dispatched", reference: "dispatch-ref" }; },
    }, async () => {
      if (policyError) throw Object.assign(new Error("Synthetic PostgreSQL error"), { code: policyError });
      return "allowed";
    }, {
      clock: () => new Date(time),
      nonReceipt: { maximumArrivalDelayMs: 0, lookup: async (intent) => ({
        targetId: intent.targetId, connectionGeneration: intent.connectionGeneration, idempotencyKey: intent.idempotencyKey,
        revision: intent.revision, observedAt: time, final: true,
      }) },
    });
    const enqueue = async (key: string, end = expiresAt, subjectId = sampleRequest.subjectId) => {
      const request = { ...sampleRequest, sessionId: key, idempotencyKey: key, subjectId };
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
    policyError = "40P01";
    const retry = (await runDurableWorkerOnce(db, worker, { now: time })).outbox;
    assert.equal(retry?.id, retryId);
    assert.equal(retry?.status, "retry");
    assert.equal(retry?.response, undefined);
    assert.equal(retry?.attempts, 1);
    policyError = undefined;
    time = retry!.nextAttemptAt;

    // The first worker dies after recording a marker, before it enters the transport.
    const claim = await claimNextOutboxCommand(db, "original", { now: time });
    assert.equal(claim?.id, retryId);
    assert.equal(await markDurableOutboxDispatchStarted(
      db, claim!, time, new Date(Date.parse(time) + 1000).toISOString(),
    ), true);
    time = new Date(Date.parse(time) + 2000).toISOString();
    const abandoned = (await runDurableWorkerOnce(db, worker, { now: time })).outbox;
    assert.equal(abandoned?.id, retryId);
    assert.equal(abandoned?.status, "reconciling");
    const after = await enqueue("after-proof");
    assert.equal((await runDurableWorkerOnce(db, worker, { now: time })).outbox, undefined);
    assert.equal(calls, 0);
    const proof = await capability.verifyNotReceived(retryId);
    assert.ok("verified" in proof);
    const resolved = await resolveOutboxReconciliation(db, retryId, {
      outcome: "not_received", evidence: proof, actor: { actorType: "system", actorId: "test" }, note: "Original attempt absent", now: time,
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
    for (const code of ["08006", "57P01", "53300", "57014"]) {
      const commandId = await enqueue(code, expiresAt, code);
      policyError = code;
      const connectionFailure = (await runDurableWorkerOnce(db, worker, { now: time })).outbox;
      policyError = undefined;
      assert.equal(connectionFailure?.id, commandId);
      assert.equal(connectionFailure?.status, "retry");
      assert.equal(connectionFailure?.response, undefined);
    }
    assert.equal(calls, 1);
  } finally {
    await db.close();
  }
});

test("heartbeat renews only the current owner and stops at the dispatch deadline", async (t) => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const rounds = Number(process.env.NEO_TEST_HEARTBEAT_ROUNDS ?? 1);
    for (let round = 0; round < rounds; round++) {
      await t.test(`round ${round + 1}`, (cycle) => checkHeartbeat(cycle, db, round));
    }
  } finally {
    await db.close();
  }
});

async function checkHeartbeat(t: TestContext, db: AppDatabase, round: number) {
  const timers = t.mock.timers;
  timers.enable({ apis: ["setInterval", "setTimeout"] });
  let release!: () => void;
  const paused = new Promise<void>((resolve) => { release = resolve; });
  try {
    const renewed = milestone();
    const lateCommitted = milestone();
    const observedDb = observeDatabase(db, {
      executed: (sql, changes) => {
        if (changes && sql.includes("SET lease_expires_at = LEAST($1")) renewed.resolve();
      },
      committed: (sql) => {
        if (sql.includes("SET provider_reference = $1 WHERE id = $2")) lateCommitted.resolve();
      },
    });
    const request = { ...sampleRequest, subjectId: `heartbeat-${round}`, idempotencyKey: `heartbeat-${round}` };
    let entered!: () => void;
    const dispatched = new Promise<void>((resolve) => { entered = resolve; });
    let calls = 0;
    let time = start;
    let wrongOwnerCheck = false;
    let signal: AbortSignal | undefined;
    const capability = bindProviderCapability(observedDb, actionContract, {
      contract: actionContract, targetId: "sandbox-target", providerState: "test", owner: "workspace",
      adapterVersion: "sandbox-adapter-v1", connectionGeneration: 1, dispatchTimeoutMs: 45_000,
      invoke: async (_intent, control) => {
        calls++;
        if (wrongOwnerCheck) return { status: "dispatched", reference: "unexpected-wrong-owner" };
        assert.equal(control.kind, "dispatch");
        assert.equal(control.deadline, "2026-12-22T09:00:45.000Z");
        signal = control.signal;
        entered();
        await paused;
        return { status: "dispatched", reference: "late-reference" };
      },
    }, async () => "allowed", { clock: () => new Date(time) });
    const review = await capability.review(request, { summary: "Synthetic deadline", expiresAt });
    assert.equal(review.status, "review");
    const record = await capability.execute(request, { approval: { ...review, eventId: "deadline" } });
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
    const original = runDurableWorkerOnce(observedDb, worker, { now: start, clock: () => time, workerId: "real-original" });
    try {
      await Promise.race([dispatched, original.then(() => assert.fail("Expected call within the live lease"))]);
      time = "2026-12-22T09:00:20.000Z";
      timers.tick(10_000);
      await waitForMilestone(renewed.promise, "Heartbeat did not renew the lease");
      const observed = await getOutboxCommand(db, record.commandId);
      assert.equal(observed.leaseExpiresAt, "2026-12-22T09:00:45.000Z", "Heartbeat must extend the lease only through the deadline");
      time = "2026-12-22T09:00:46.000Z";
      timers.tick(35_000);
      await original;
      assert.equal(signal?.aborted, true, "The provider receives the deadline abort even if it ignores it");
      const recovered = (await runDurableWorkerOnce(db, {
        inbox: () => undefined, outbox: capability.dispatch,
      }, { now: time, workerId: "real-replacement" })).outbox;
      assert.equal(recovered?.status, "reconciling");
      assert.equal(calls, 1);
    } finally {
      release();
      await original;
    }
    await waitForMilestone(lateCommitted.promise, "The late reference did not commit");
    const late = await getOutboxCommand(db, record.commandId);
    assert.equal(late.providerReference, "late-reference");
  } finally {
    timers.reset();
  }
}

test("Homes erasure clears provider data and preserves a redacted uncertain attempt", async () => {
  const db = openTestDatabase();
  const testDispatchType = "synthetic_second_dispatch_type";
  const dispatchTypes = DURABLE_DISPATCH_COMMAND_TYPES as string[];
  dispatchTypes.push(testDispatchType);
  try {
    await runMigrations(db);
    const tenantId = "neo-homes";
    const phoneNumber = "+2348010499001";
    const participant = await getOrCreateHomesParticipant(db, { tenantId, phoneNumber, now: start });
    const contract = defineProviderCapability({ ...actionContract, id: "homes.provider_sync", ownerDomain: "homes" });
    let calls = 0;
    const binding = bindProviderCapability(db, contract, {
      contract, owner: "homes", providerState: "test", targetId: "synthetic-private-target",
      adapterVersion: "homes-sandbox-v1", connectionGeneration: 1, dispatchTimeoutMs: 45_000,
      invoke: async () => { calls++; return { status: "dispatched", reference: "synthetic-private-reference" }; },
    }, async () => "allowed", { clock });
    const items: { status: "sent" | "in-flight" | "pending"; id: string; reviewId: string }[] = [];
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
    assert.ok(sent);
    assert.equal(sent.id, items[0].id);
    assert.equal(sent.providerReference, "synthetic-private-reference");
    assert.equal(calls, 1);
    const trace = await readQueueTrace(db, tenantId, sent.traceId);
    assert.equal(trace?.traceId, sent.traceId);
    assert.deepEqual(trace.stages.map(({ kind, status }) => [kind, status]), [["outbox_command", "reconciling"]]);
    assert.doesNotMatch(JSON.stringify(trace), /synthetic-private|2348010499001/);
    await db.execute("UPDATE outbox_commands SET command_type = $1, aggregate_type = $1 WHERE id = $2", [testDispatchType, items[0].id]);
    assert.equal(await db.queryOne(
      "SELECT id FROM platform_lifecycle_events WHERE source_id = $1 AND provider IS NOT NULL", [items[0].id],
    ), undefined, "No private target is written to the immutable lifecycle history");
    const ops = await createUser(db, { phoneNumber: "+2348010499999", roles: ["ops_admin"] });
    const scan = async (idempotencyKey: string) => runOperationsConvergenceScan(db, {
      idempotencyKey, ownerAdminId: ops.id, now: new Date(Date.now() + 120_000).toISOString(),
      thresholds: { missingCallbackMs: 1_000 },
    });
    await scan("provider-case-before-erasure");
    assert.ok(await db.queryOne(
      "SELECT id FROM operations_convergence_cases WHERE source_id = $1 AND status = 'open'", [items[0].id],
    ));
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
    assert.equal(await readQueueTrace(db, tenantId, sent.traceId), undefined);
    assert.ok(!(await db.queryOne(
      "SELECT id FROM platform_lifecycle_events WHERE source_id = $1 AND provider IS NOT NULL", [items[0].id],
    )));
    await scan("provider-case-after-erasure");
    assert.equal(await db.queryOne(
      "SELECT id FROM operations_convergence_cases WHERE source_id = $1 AND status = 'open'", [items[0].id],
    ), undefined);
    const buyer = await createUser(db, { phoneNumber: "+2348010499998", roles: ["buyer"] });
    const note = "Privacy request fulfilled";
    await assert.rejects(() => closeErasedDurableOutboxReconciliation(db, items[0].id,
      { actorType: "user", actorId: ops.id }, note, expiresAt), /admin/i);
    await assert.rejects(() => closeErasedDurableOutboxReconciliation(db, items[0].id,
      { actorType: "admin", actorId: buyer.id }, note, expiresAt), /admin/i);
    const preview = await previewDurableOutboxClose(db, items[0].id, true);
    const closed = await closeErasedDurableOutboxReconciliation(db, items[0].id,
      { actorType: "admin", actorId: ops.id }, note, expiresAt, preview.revision);
    assert.deepEqual(closed, { id: items[0].id, providerOutcome: "unknown", resolution: "closed_by_operator" });
    const closedRow = await getOutboxCommand(db, items[0].id);
    assert.equal(closedRow.status, "dead_letter");
    assert.deepEqual(closedRow.response, { dispatchState: "started", outcome: "unknown" });
    await runOperationsConvergenceScan(db, {
      idempotencyKey: "closed-erased-provider-case", ownerAdminId: ops.id, now: "2027-01-01T00:00:00.000Z",
      thresholds: { agedCommandMs: 1_000, missingCallbackMs: 1_000 },
    });
    assert.equal(await db.queryOne(
      "SELECT id FROM operations_convergence_cases WHERE source_id = $1 AND status = 'open'", [items[0].id],
    ), undefined);
    assert.equal((await runDurableWorkerOnce(db, worker, { now: expiresAt })).outbox, undefined);
    assert.equal(calls, 1);
  } finally {
    dispatchTypes.pop();
    await db.close();
  }
});

test("registered evidence rejects every wrong receipt field and requires final provider non-receipt", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    let time = start;
    let lookups = 0;
    let advanceObservation = false;
    const observe = () => {
      if (advanceObservation) time = new Date(Date.parse(time) + 1_000).toISOString();
      return time;
    };
    let override: Partial<{
      targetId: string; connectionGeneration: number; revision: string; idempotencyKey: string; observedAt: string;
    }> = {};
    const call = { invoked: 0 };
    const bindingOptions = {
      contract: actionContract, targetId: "synthetic-sandbox", providerState: "test" as const, owner: "workspace" as const,
      adapterVersion: "sandbox-adapter-v1" as const, connectionGeneration: 1, dispatchTimeoutMs: 45_000,
      invoke: async () => { call.invoked++; return { status: "uncertain" as const }; },
    };
    const capability = bindProviderCapability(db, actionContract, bindingOptions, async () => "allowed", {
      clock: () => new Date(time),
      verifyReceipt: async (intent, reference) => ({
        outcome: "succeeded", reference, targetId: intent.targetId, connectionGeneration: intent.connectionGeneration,
        revision: intent.revision, idempotencyKey: intent.idempotencyKey, observedAt: observe(), ...override,
      }),
      nonReceipt: { maximumArrivalDelayMs: 10_000, lookup: async (intent) => {
        lookups++;
        return {
          final: true, targetId: intent.targetId, connectionGeneration: intent.connectionGeneration,
          revision: intent.revision, idempotencyKey: intent.idempotencyKey, observedAt: observe(), ...override,
        };
      } },
    });
    for (const id of ["neo-commerce.pay", "marketplace.pay", "shopping.pay", "account.pay", "homes-visit.book"]) {
      assert.throws(() => bindProviderCapability(db, { ...actionContract, id: id as typeof actionContract.id },
        { ...bindingOptions, contract: { ...actionContract, id: id as typeof actionContract.id } },
        async () => "allowed", { clock }), UnsupportedCapabilityOwnerError);
    }
    assert.throws(() => bindProviderCapability(db, { ...actionContract, id: "unknown.pay", ownerDomain: "unknown" },
      { ...bindingOptions, contract: { id: "unknown.pay", version: actionContract.version }, owner: undefined as never },
      async () => "allowed", { clock }), UnsupportedCapabilityOwnerError);
    const review = await capability.review(sampleRequest, { summary: "Original dispatch", expiresAt });
    assert.equal(review.status, "review");
    const queued = await capability.execute(sampleRequest, { approval: { ...review, eventId: "proof" } });
    assert.equal(queued.status, "queued");
    const id = queued.commandId;
    const claim = await claimNextOutboxCommand(db, "proof-worker", { now: time });
    assert.equal(claim?.id, id);
    const deadline = "2026-12-22T09:00:45.000Z";
    assert.equal(await markDurableOutboxDispatchStarted(db, claim!, time, "9999-12-31T00:00:00.000Z"), false);
    await assert.rejects(() => db.transaction((tx) => markDurableOutboxDispatchStarted(tx, claim!, time, deadline)),
      /requires a committed transaction/);
    assert.equal(await recordDurableOutboxDispatchReference(db, claim!, "precommit"), "refused");
    await assert.rejects(() => capability.dispatch({ ...claim!, leaseOwner: "different-worker" }));
    assert.equal(call.invoked, 0);
    await assert.rejects(() => capability.dispatch(claim!));
    assert.equal(call.invoked, 1);

    // Move the uncertain row into reconciliation as a replacement worker would.
    time = "2026-12-22T09:00:31.000Z";
    await runDurableWorkerOnce(db, { inbox: () => undefined, outbox: capability.dispatch }, { now: time });
    const actor = { actorType: "system", actorId: "review" } as const;
    await assert.rejects(() => resolveOutboxReconciliation(db, id, {
      outcome: "not_received", now: time, note: "Handwritten assertion", actor,
      evidence: {
        verified: true, commandId: id, contractVersion: actionContract.version, tenantId: sampleRequest.tenantId,
        targetId: bindingOptions.targetId, connectionGeneration: 1, source: "provider_final_non_receipt",
        attempt: claim!.leaseOwner!, observedAt: time, outcome: "not_received", finalityAt: time,
      },
    }), /requires evidence/);
    await assert.rejects(() => capability.verifyNotReceived(id));
    time = "2026-12-22T09:00:46.000Z";
    await assert.rejects(() => capability.verifyNotReceived(id));
    assert.equal(lookups, 0, "Neither local deadline nor the period in transit is proof of non-receipt.");
    time = "2026-12-22T09:01:00.000Z";

    for (const terms of [
      { targetId: "other-target" }, { connectionGeneration: 2 }, { revision: "other-revision" },
      { idempotencyKey: "other-key" }, { observedAt: "2026-12-22T10:00:00.000Z" },
    ]) {
      override = terms;
      await assert.rejects(() => capability.verifyReceipt(id, "provider-reference", "succeeded"), JSON.stringify(terms));
      await assert.rejects(() => capability.verifyNotReceived(id), JSON.stringify(terms));
    }
    override = { observedAt: deadline };
    await assert.rejects(() => capability.verifyNotReceived(id), "provider proof must be observed after the final arrival bound");
    override = {};
    advanceObservation = true;
    assert.ok("verified" in await capability.verifyReceipt(id, "provider-reference", "succeeded"));
    const proof = await capability.verifyNotReceived(id);
    advanceObservation = false;
    assert.ok("verified" in proof);
    await assert.rejects(() => resolveOutboxReconciliation(db, id, {
      outcome: "not_received", now: time, note: "Unregistered evidence beyond the final arrival bound", actor,
      evidence: { ...proof },
    }), /requires evidence/);
    assert.equal(await recordDurableOutboxDispatchReference(db, claim!, ""), "refused");
    assert.equal(await recordDurableOutboxDispatchReference(db, { ...claim!, leaseOwner: "other-attempt" }, "other"), "refused");
    const closed = await resolveOutboxReconciliation(db, id, { outcome: "not_received", now: time, note: "Provider final lookup", actor, evidence: proof });
    assert.equal(closed.status, "dead_letter");
    assert.equal(durableProviderOutcome(closed), "not_received");
    const logged = await db.queryOne<{ after_snapshot: string }>(
      "SELECT after_snapshot FROM audit_logs WHERE entity_id = $1 AND action = 'outbox.reconciliation_not_received'", [id],
    );
    assert.equal(JSON.parse(logged!.after_snapshot).evidence.source, "provider_final_non_receipt");
    assert.equal(JSON.parse(logged!.after_snapshot).evidence.observedAt, time);

    assert.equal(await recordDurableOutboxDispatchReference(db, claim!, "provider-reference"), "conflict");
    const conflicted = await getOutboxCommand(db, id);
    assert.equal(conflicted.status, "reconciling");
    assert.equal(conflicted.errorType, "LateProviderReferenceConflict");
    assert.equal(conflicted.providerReference, "provider-reference");
    assert.equal(await recordDurableOutboxDispatchReference(db, claim!, "another-reference"), "conflict");
    assert.equal(await recordDurableOutboxDispatchReference(db, claim!, "another-reference"), "conflict");
    assert.equal(await recordDurableOutboxDispatchReference(db, claim!, "provider-reference"), "duplicate");
    const additional = await getOutboxCommand(db, id);
    assert.equal(additional.providerReference, "provider-reference");
    assert.deepEqual((additional.response as { conflictingReferences: string[] }).conflictingReferences,
      ["provider-reference", "another-reference"]);
    await assert.rejects(() => capability.verifyNotReceived(id));
    assert.ok(await db.queryOne(
      "SELECT id FROM audit_logs WHERE entity_id = $1 AND action = 'outbox.late_reference_conflict'", [id],
    ));
  } finally {
    await db.close();
  }
});

test("Homes approval and erasure serialize in both orders", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const tenantId = "neo-homes";
    const contract = defineProviderCapability({ ...actionContract, id: "homes.provider_sync", ownerDomain: "homes" });
    let activeCheck: (() => Promise<void>) | undefined;
    const capability = bindProviderCapability(db, contract, {
      contract, owner: "homes", targetId: "synthetic-sandbox", providerState: "test", dispatchTimeoutMs: 60_000,
      adapterVersion: "homes-privacy-v1", connectionGeneration: 1,
      invoke: async () => assert.fail("Erased Homes approval must never reach the transport"),
    }, async () => { await activeCheck?.(); return "allowed"; }, { clock });
    for (const [index, first] of ["review", "execute", "erase"].entries()) {
      const participant = await getOrCreateHomesParticipant(db, { tenantId, phoneNumber: `+23480104990${index + 10}`, now: start });
      const approvingActor = await getOrCreateHomesParticipant(db, {
        tenantId, phoneNumber: `+23480104990${index + 20}`, now: start,
      });
      const request = { ...sampleRequest, tenantId, subjectId: participant.id, actorId: `participant:${approvingActor.id}`,
        sessionId: `race-session-${index}`, idempotencyKey: `race-${participant.id}` };
      const display = { summary: "Synthetic Homes approval", expiresAt };
      const authority = await homesErasureAuthority(db, tenantId, approvingActor.id);
      const erase = (database: typeof db) => deleteHomesParticipantData(database, {
        tenantId, participantId: approvingActor.id, authority,
        actorId: "privacy-fulfilment", sourceEventId: `race-${index}`, traceId: `race-${index}`,
      });
      const initialReview = first === "review" ? undefined : await capability.review(request, display);
      const execute = () => {
        assert.equal(initialReview?.status, "review");
        return capability.execute(request, { approval: { ...initialReview, eventId: "race" } });
      };
      let started!: () => void;
      let release!: () => void;
      const ready = new Promise<void>((resolve) => { started = resolve; });
      const hold = new Promise<void>((resolve) => { release = resolve; });

      if (first === "erase") {
        const deleting = db.transaction(async (tx) => { await erase(tx); started(); await hold; });
        await Promise.race([ready, deleting.then(() => assert.fail("Erasure did not reach commit"))]);
        const reviewAfter = capability.review(request, display);
        const executeAfter = execute();
        release();
        await deleting;
        assert.deepEqual(await reviewAfter, { status: "failed", code: "policy_denied" });
        assert.deepEqual(await executeAfter, { status: "failed", code: "policy_denied" });
      } else {
        activeCheck = async () => { started(); await hold; };
        const approving = first === "review" ? capability.review(request, display) : execute();
        await Promise.race([ready, approving.then(() => assert.fail("Approval did not take the participant lock"))]);
        let deleting: ReturnType<typeof erase> | undefined;
        try {
          await assertParticipantLocked(db, approvingActor.id);
          deleting = erase(db);
        } finally {
          release();
          await Promise.all([approving, deleting]);
          activeCheck = undefined;
        }
        const approved = await approving;
        if (first === "execute") {
          assert.equal(approved.status, "queued");
          const erased = await getOutboxCommand(db, approved.commandId);
          assert.equal(erased.status, "cancelled");
          assert.ok(erased.privacyErasedAt);
          assert.doesNotMatch(JSON.stringify(erased), new RegExp(participant.id));
        } else {
          assert.equal(approved.status, "review");
          assert.deepEqual(await capability.execute(request, { approval: { ...approved, eventId: "late" } }),
            { status: "failed", code: "policy_denied" });
        }
      }

      assert.equal(await db.queryOne(
        "SELECT id FROM outbox_commands WHERE command_type = $1 AND aggregate_id = $2",
        [NEO_PROVIDER_CAPABILITY, participant.id],
      ), undefined);
      assert.equal(await db.queryOne(
        "SELECT id FROM platform_pending_confirmations WHERE domain = 'homes' AND subject_id = $1",
        [participant.id],
      ), undefined);
    }
  } finally {
    await db.close();
  }
});

test("Homes erasure and marked provider dispatch settle in either order", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const tenantId = "neo-homes";
    const contract = defineProviderCapability({ ...actionContract, id: "homes.provider_sync", ownerDomain: "homes" });
    for (const [index, dispatchFirst] of [true, false].entries()) {
      const subject = await getOrCreateHomesParticipant(db, { tenantId, phoneNumber: `+234801049903${index}`, now: start });
      const actor = await getOrCreateHomesParticipant(db, { tenantId, phoneNumber: `+234801049904${index}`, now: start });
      const authority = await homesErasureAuthority(db, tenantId, actor.id);
      const policyEntered = milestone();
      const policyMayContinue = milestone();
      const transportEntered = milestone();
      const transportMayFinish = milestone();
      const referenceCommitted = milestone();
      const gateRequested = milestone();
      const eraseRequested = milestone();
      const gate = `homes-capability-dispatch:${tenantId}:${actor.id}`;
      const runtimeDb = observeDatabase(db, {
        advisory: (key) => { if (key === gate) gateRequested.resolve(); },
        committed: (sql) => { if (sql.includes("SET provider_reference = $1 WHERE id = $2")) referenceCommitted.resolve(); },
      });
      const erasureDb = observeDatabase(db, { advisory: (key) => { if (key === gate) eraseRequested.resolve(); } });
      const erase = (database: AppDatabase) => deleteHomesParticipantData(database, {
        tenantId, participantId: actor.id, actorId: "privacy-fulfilment", authority,
        sourceEventId: `dispatch-race-${index}`, traceId: `dispatch-race-${index}`,
      });
      let checkLocks = false;
      let calls = 0;
      const binding = bindProviderCapability(runtimeDb, contract, {
        contract, owner: "homes", providerState: "test", targetId: "race-sandbox",
        adapterVersion: "homes-race-v1", connectionGeneration: 1, dispatchTimeoutMs: 45_000,
        invoke: async () => {
          calls++;
          transportEntered.resolve();
          await transportMayFinish.promise;
          return { status: "dispatched", reference: "original-reference" };
        },
      }, async () => {
        if (checkLocks) {
          policyEntered.resolve();
          await policyMayContinue.promise;
        }
        return "allowed";
      }, { clock });
      const request = { ...sampleRequest, tenantId, actorId: `participant:${actor.id}`, subjectId: subject.id,
        idempotencyKey: `dispatch-race-${index}` };
      const reviewed = await binding.review(request, { summary: "Review Homes dispatch race", expiresAt });
      assert.equal(reviewed.status, "review");
      const queued = await binding.execute(request, { approval: { ...reviewed, eventId: "dispatch-race" } });
      assert.equal(queued.status, "queued");
      const startWorker = () => runDurableWorkerOnce(db, { inbox: () => undefined, outbox: binding.dispatch }, { now: start });

      if (dispatchFirst) {
        checkLocks = true;
        const worker = startWorker();
        let deleting: ReturnType<typeof erase> | undefined;
        try {
          await waitForMilestone(policyEntered.promise, "Marked dispatch never reached its policy check");
          await assertParticipantLocked(db, actor.id);
          await assertParticipantLocked(db, subject.id);
          policyMayContinue.resolve();
          await waitForMilestone(transportEntered.promise, "Provider transport never started");

          deleting = erase(erasureDb);
          await waitForMilestone(eraseRequested.promise, "Erasure never requested the dispatch gate");
          assert.equal((await getOutboxCommand(db, queued.commandId)).privacyErasedAt, undefined);
          assert.ok(await db.queryOne("SELECT id FROM homes_participants WHERE id = $1 FOR UPDATE NOWAIT", [actor.id]),
            "Erasure must wait without preventing a provider reference from settling");
          transportMayFinish.resolve();
          await waitForMilestone(referenceCommitted.promise, "The original provider reference could not settle");
        } finally {
          policyMayContinue.resolve();
          transportMayFinish.resolve();
          await Promise.all([worker, deleting]);
        }
        assert.equal(calls, 1);
      } else {
        let worker: ReturnType<typeof startWorker> | undefined;
        const independentWorker = AsyncLocalStorage.bind(startWorker);
        await withHomesCapabilityDispatchGate(db, tenantId, [actor.id], async () => {
          worker = independentWorker();
          await waitForMilestone(gateRequested.promise, "Worker did not reach the transport gate");
          const waiting = await getOutboxCommand(db, queued.commandId);
          assert.equal(waiting.response, undefined, "Waiting for admission must not write a dispatch marker");
          await runDurableWorkerOnce(db, { inbox: () => undefined, outbox: binding.dispatch }, { now: start, workerId: "other-worker" });
          await erase(db);
          transportMayFinish.resolve();
        });
        await worker;
        assert.equal(calls, 0, "Erasure committed before dispatch admission");
      }
      const erased = await getOutboxCommand(db, queued.commandId);
      assert.ok(erased.privacyErasedAt);
      assert.equal(erased.providerReference, undefined);
      assert.deepEqual(erased.response, dispatchFirst ? { dispatchState: "started", outcome: "unknown" } : undefined);
      assert.equal(durableProviderOutcome(erased), dispatchFirst ? "unknown" : undefined);
    }
  } finally {
    await db.close();
  }
});

test("expired local dispatch preparation rolls back without marking or invoking the provider", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    let time = start;
    let calls = 0;
    const read = bindProviderCapability(db, readContract, {
      contract: readContract, owner: "workspace", providerState: "test", targetId: "sandbox",
      adapterVersion: "sandbox-v1", connectionGeneration: 1, dispatchTimeoutMs: 45_000,
      invoke: async () => { calls++; return { status: "read", output: "record" }; },
    }, async () => "allowed", { clock });
    const binding = bindProviderCapability(db, actionContract, {
      contract: actionContract, owner: "workspace", providerState: "test", targetId: "sandbox",
      adapterVersion: "sandbox-v1", connectionGeneration: 1, dispatchTimeoutMs: 45_000,
      invoke: async () => assert.fail("Expired local checks cannot reach transport"),
    }, async () => "allowed", { clock });
    const reviewed = await binding.review(sampleRequest, { summary: "Marker deadline", expiresAt });
    assert.equal(reviewed.status, "review");
    const queued = await binding.execute(sampleRequest, { approval: { ...reviewed, eventId: "marker" } });
    assert.equal(queued.status, "queued");
    const claim = await claimNextOutboxCommand(db, "marker-worker", { now: start });
    assert.equal(claim?.id, queued.commandId);
    const deadline = "2026-12-22T09:00:00.500Z";
    let nested: unknown;
    const observed = observeDatabase(db, {
      executed: (sql) => { if (sql.includes("SET response_json = $1, updated_at")) time = deadline; },
    });
    assert.equal(await markDurableOutboxDispatchStarted(observed, claim!, start, deadline, {
      clock: () => time,
      prepare: async () => { nested = await read.execute(sampleRequest); },
    }), false);
    assert.deepEqual(nested, { status: "failed", code: "partial" });
    assert.equal(calls, 0);
    assert.equal((await getOutboxCommand(db, queued.commandId)).response, undefined);

    time = start;
    const suspended = milestone();
    let signal: AbortSignal | undefined;
    const timed = markDurableOutboxDispatchStarted(db, claim!, start, deadline, {
      prepare: async (tx, _current, checking) => {
        assert.notEqual((await tx.queryOne("SHOW statement_timeout"))?.statement_timeout, "0");
        assert.notEqual((await tx.queryOne("SHOW lock_timeout"))?.lock_timeout, "0");
        signal = checking;
        await suspended.promise;
      },
    });
    try {
      assert.equal(await waitForMilestone(timed, "Hung preparation held the transaction past its deadline"), false);
      assert.equal(signal?.aborted, true);
      assert.equal((await getOutboxCommand(db, queued.commandId)).response, undefined);
      assert.ok(await db.queryOne("SELECT id FROM outbox_commands WHERE id = $1 FOR UPDATE NOWAIT", [queued.commandId]));
    } finally {
      suspended.resolve();
      await timed;
    }
  } finally {
    await db.close();
  }
});

test("operator closes unknown, late references are retained and promote reconciliation", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const ops = await createUser(db, { phoneNumber: "+2348010499051", roles: ["ops_admin"] });
    const buyer = await createUser(db, { phoneNumber: "+2348010499052", roles: ["buyer"] });
    let time = start;
    let calls = 0;
    let result: "confirmed" | "uncertain" = "uncertain";
    const binding = bindProviderCapability(db, actionContract, {
      contract: actionContract, owner: "workspace", providerState: "test", targetId: "sandbox",
      adapterVersion: "sandbox-v1", connectionGeneration: 1, dispatchTimeoutMs: 45_000,
      invoke: async (intent) => {
        calls++;
        if (result === "uncertain") return { status: "uncertain" };
        return { status: "confirmed", output: "record", receipt: {
          reference: "original-reference", targetId: "sandbox", connectionGeneration: 1, revision: intent.revision,
          idempotencyKey: intent.idempotencyKey, observedAt: time,
        } };
      },
    }, async () => "allowed", {
      clock: () => new Date(time),
      verifyReceipt: async (intent, reference) => ({
        outcome: reference === "failure-receipt" ? "failed" : "succeeded",
        reference, targetId: "sandbox", connectionGeneration: 1, revision: intent.revision,
        idempotencyKey: intent.idempotencyKey, observedAt: time,
      }),
    });
    const enqueue = async (key: string) => {
      const request = { ...sampleRequest, idempotencyKey: key };
      const reviewed = await binding.review(request, { summary: "Synthetic operator resolution", expiresAt });
      assert.equal(reviewed.status, "review");
      const queued = await binding.execute(request, { approval: { ...reviewed, eventId: key } });
      assert.equal(queued.status, "queued");
      return queued.commandId;
    };
    let original!: NonNullable<Awaited<ReturnType<typeof claimNextOutboxCommand>>>;
    const worker = {
      inbox: () => undefined, outbox: (command: typeof original) => { original = command; return binding.dispatch(command); },
    };
    const id = await enqueue("unknown");
    assert.equal((await runDurableWorkerOnce(db, worker, { now: time })).outbox?.status, "reconciling");
    const unknownClaim = original;
    const dependent = await enqueue("dependent");
    const actor = { actorType: "admin", actorId: ops.id } as const;

    const pendingPreview = await previewDurableOutboxClose(db, dependent, false);
    await assert.rejects(() => closeDurableOutboxReconciliationUnknown(db, dependent, actor, "Pending", time, pendingPreview.revision), /unavailable/);
    const wrongKindPreview = await previewDurableOutboxClose(db, id, true);
    await assert.rejects(() => closeErasedDurableOutboxReconciliation(db, id, actor, "Wrong kind", time, wrongKindPreview.revision), /unavailable/);
    await assert.rejects(() => closeDurableOutboxReconciliationUnknown(db, id, actor, "No preview", time), /preview/);
    assert.equal((await runDurableWorkerOnce(db, worker, { now: time })).outbox, undefined);

    await assert.rejects(() => closeDurableOutboxReconciliationUnknown(db, id,
      { actorType: "admin", actorId: buyer.id }, "Reviewed", time), /admin/i);
    await assert.rejects(() => closeDurableOutboxReconciliationUnknown(db, id, actor, "", time), /note/i);
    for (const identity of ["suspended", "erased"]) {
      await db.execute("UPDATE users SET identity_state = $1 WHERE id = $2", [identity, ops.id]);
      await assert.rejects(() => closeDurableOutboxReconciliationUnknown(db, id, actor, "Inactive", time), /admin/i);
    }
    await db.execute("UPDATE users SET identity_state = 'active' WHERE id = $1", [ops.id]);
    const preview = await previewDurableOutboxClose(db, id, false);
    assert.equal(preview.providerOutcome, "unknown");
    assert.equal(await recordDurableOutboxDispatchReference(db, unknownClaim, "already-seen"), "recorded");
    await assert.rejects(() => closeDurableOutboxReconciliationUnknown(db, id, actor, "Stale preview", time, preview.revision), /changed/);
    const currentPreview = await previewDurableOutboxClose(db, id, false);
    assert.equal(currentPreview.providerReference, "already-seen");
    const note = "Reviewed provider history, outcome could not be determined";
    assert.deepEqual(await closeDurableOutboxReconciliationUnknown(db, id, actor, note, time, currentPreview.revision),
      { id, providerOutcome: "unknown", resolution: "closed_by_operator" });
    const closed = await getOutboxCommand(db, id);
    assert.equal(closed.errorType, "ProviderOutcomeClosedUnknown");
    assert.equal(durableProviderOutcome(closed), "closed_as_unknown");
    assert.equal(closed.reconciliationStatus, "none");
    await runOperationsConvergenceScan(db, {
      idempotencyKey: "closed-unknown-aged", ownerAdminId: ops.id, now: "2027-01-01T00:00:00.000Z",
      thresholds: { agedCommandMs: 1_000 },
    });
    assert.equal(await db.queryOne("SELECT id FROM operations_convergence_cases WHERE source_id = $1 AND detector = 'aged_command' AND status = 'open'", [id]), undefined);
    const audit = await db.queryOne<{ after_snapshot: string }>(
      "SELECT after_snapshot FROM audit_logs WHERE entity_id = $1 AND action = 'outbox.unknown_outcome_closed'", [id],
    );
    assert.deepEqual(JSON.parse(audit!.after_snapshot), { providerOutcome: "unknown", resolution: "closed_by_operator", note });

    time = "2026-12-22T09:00:05.000Z";
    result = "confirmed";
    const succeeded = (await runDurableWorkerOnce(db, worker, { now: time })).outbox;
    assert.equal(succeeded?.id, dependent);
    assert.equal(succeeded?.status, "completed");
    assert.equal(durableProviderOutcome(succeeded!), "succeeded");
    const successClaim = original;
    result = "uncertain";
    const failedId = await enqueue("verified-failure");
    const failedAttempt = (await runDurableWorkerOnce(db, worker, { now: time })).outbox;
    assert.equal(failedAttempt?.id, failedId);
    const failedClaim = original;
    const failureProof = await binding.verifyReceipt(failedId, "failure-receipt", "failed");
    assert.ok("verified" in failureProof);
    const failed = await resolveOutboxReconciliation(db, failedId, {
      outcome: "failed", actor, providerReference: "failure-receipt", evidence: failureProof, note: "Provider returned failure",
    });
    assert.equal(failed.status, "dead_letter");
    assert.equal(durableProviderOutcome(failed), "failed");
    assert.equal(await recordDurableOutboxDispatchReference(db, failedClaim, "failure-late"), "conflict");
    assert.equal((await getOutboxCommand(db, failedId)).providerReference, "failure-receipt");
    assert.equal(await recordDurableOutboxDispatchReference(db, unknownClaim, "manual-late"), "conflict");
    assert.equal(await recordDurableOutboxDispatchReference(db, successClaim, "success-late"), "conflict");
    assert.equal(await recordDurableOutboxDispatchReference(db, successClaim, "open-additional"), "conflict");
    const reopened = await getOutboxCommand(db, dependent);
    assert.equal(reopened.providerReference, "original-reference");
    assert.deepEqual((reopened.response as { conflictingReferences: string[] }).conflictingReferences,
      ["success-late", "open-additional"]);
    assert.equal((await getOutboxCommand(db, id)).providerReference, "already-seen");

    await runOperationsConvergenceScan(db, {
      idempotencyKey: "immediate-reference-conflict", ownerAdminId: ops.id, now: new Date().toISOString(),
      thresholds: { missingCallbackMs: 60 * 60 * 1000 },
    });
    for (const sourceId of [id, dependent, failedId]) {
      assert.ok(await db.queryOne(
        "SELECT id FROM operations_convergence_cases WHERE source_id = $1 AND detector = 'missing_callback' AND status = 'open'",
        [sourceId],
      ));
    }
    assert.equal((await runDurableWorkerOnce(db, worker, { now: time })).outbox, undefined);
    assert.equal(calls, 3);
  } finally {
    await db.close();
  }
});

test("reference persistence retries only the database and stops on a refused or conflicting reference", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const write = "SET provider_reference = $1 WHERE id = $2";
    for (const mode of ["retry", "exhausted", "refused", "conflict"]) {
      let writes = 0;
      let sends = 0;
      let verifies = 0;
      let claim!: NonNullable<Awaited<ReturnType<typeof claimNextOutboxCommand>>>;
      const instrumented = observeDatabase(db, { execute: (sql) => {
        if (!sql.includes(write)) return;
        writes++;
        if (mode === "exhausted" || (mode === "retry" && writes === 1)) {
          throw Object.assign(new Error("Synthetic database disconnect"), { code: "57P01" });
        }
      } });
      const binding = bindProviderCapability(instrumented, actionContract, {
        contract: actionContract, owner: "workspace", providerState: "test", targetId: "sandbox",
        adapterVersion: "sandbox-v1", connectionGeneration: 1, dispatchTimeoutMs: 45_000,
        invoke: async (intent) => {
          sends++;
          if (mode === "conflict") assert.equal(await recordDurableOutboxDispatchReference(db, claim, "prior"), "recorded");
          if (mode === "refused") {
            await db.execute("UPDATE outbox_commands SET response_json = $1 WHERE id = $2",
              [JSON.stringify({ dispatchState: "started", attempt: "different-attempt", deadline: expiresAt }), claim.id]);
          }
          return { status: "confirmed", output: "record", receipt: {
            targetId: "sandbox", reference: "acknowledged", connectionGeneration: 1, observedAt: start,
            revision: intent.revision, idempotencyKey: intent.idempotencyKey,
          } };
        },
      }, async () => "allowed", {
        clock,
        verifyReceipt: async (intent, reference) => {
          verifies++;
          return { outcome: "succeeded", reference, observedAt: start, ...intent };
        },
      });
      const request = { ...sampleRequest, subjectId: mode, idempotencyKey: mode };
      const reviewed = await binding.review(request, { summary: "Check persistence", expiresAt });
      assert.equal(reviewed.status, "review");
      const queued = await binding.execute(request, { approval: { ...reviewed, eventId: mode } });
      assert.equal(queued.status, "queued");
      const settled = (await runDurableWorkerOnce(db, {
        inbox: () => undefined, outbox: (command) => { claim = command; return binding.dispatch(command); },
      }, { now: start })).outbox;
      assert.equal(settled?.id, queued.commandId);
      assert.equal(sends, 1);
      if (mode === "retry") {
        assert.equal(writes, 2);
        assert.equal(verifies, 1);
        assert.equal(settled?.status, "completed");
      } else {
        if (mode === "exhausted") assert.equal(writes, 3);
        assert.equal(verifies, 0);
        assert.equal(settled?.status, "reconciling");
        const expectedReference = mode === "conflict" ? "prior" : mode === "exhausted" ? "acknowledged" : undefined;
        assert.equal(settled?.providerReference, expectedReference);
      }
    }
  } finally {
    await db.close();
  }
});

test("a late Homes reference survives release of the dispatch gate connection", async (t) => {
  const db = openTestDatabase();
  const entered = milestone();
  const finished = milestone();
  const referenceSaved = milestone();
  try {
    await runMigrations(db);
    const tenantId = "neo-homes";
    const subject = await getOrCreateHomesParticipant(db, { tenantId, phoneNumber: "+2348010499070", now: start });
    const contract = defineProviderCapability({ ...actionContract, id: "homes.late_reference", ownerDomain: "homes" });
    const observed = observeDatabase(db, {
      committed: (sql) => { if (sql.includes("SET provider_reference = $1 WHERE id = $2")) referenceSaved.resolve(); },
    });
    let time = start;
    const binding = bindProviderCapability(observed, contract, {
      contract, owner: "homes", providerState: "test", targetId: "sandbox", adapterVersion: "sandbox-v1",
      connectionGeneration: 1, dispatchTimeoutMs: 45_000,
      invoke: async () => {
        entered.resolve();
        await finished.promise;
        return { status: "dispatched", reference: "late-homes-receipt" };
      },
    }, async () => "allowed", { clock: () => new Date(time) });
    const request = { ...sampleRequest, tenantId, actorId: subject.id, subjectId: subject.id };
    const review = await binding.review(request, { summary: "Synthetic Homes late receipt", expiresAt });
    assert.equal(review.status, "review");
    const queued = await binding.execute(request, { approval: { ...review, eventId: "late-homes" } });
    assert.equal(queued.status, "queued");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const worker = runDurableWorkerOnce(db, { inbox: () => undefined, outbox: binding.dispatch }, { now: start, clock: () => time });
    try {
      await Promise.race([entered.promise, worker.then(() => assert.fail("The transport did not start"))]);
      time = "2026-12-22T09:00:46.000Z";
      t.mock.timers.tick(45_000);
      await worker;
      assert.equal((await getOutboxCommand(db, queued.commandId)).providerReference, undefined);
    } finally {
      finished.resolve();
      await worker;
    }
    await waitForMilestone(referenceSaved.promise, "Late reference must commit on a separate live connection");
    assert.equal((await getOutboxCommand(db, queued.commandId)).providerReference, "late-homes-receipt");
  } finally {
    t.mock.timers.reset();
    await db.close();
  }
});

test("opted-in acknowledgements remain uncertain with or without a dispatch marker", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    for (const mark of [false, true]) {
      const enqueue = (key: string) => enqueueOutboxCommand(db, {
        tenantId: "sandbox", domain: "neo-workspace", commandType: NEO_PROVIDER_CAPABILITY,
        aggregateType: "item", aggregateId: `ack-scope-${mark}`, idempotencyKey: `ack-${mark}-${key}`, orderingSequence: 0,
        provider: "sandbox", payload: { connectionGeneration: 1 }, now: start,
      });
      const { command } = await enqueue("first");
      const next = (await enqueue("next")).command;
      let sends = 0;
      const reference = "synthetic-acknowledgement";
      const worker = { inbox: () => undefined, outbox: async (claimed: NonNullable<Awaited<ReturnType<typeof claimNextOutboxCommand>>>) => {
        sends++;
        assert.equal(claimed.id, command.id);
        if (mark) {
          assert.equal(await markDurableOutboxDispatchStarted(db, claimed, start, expiresAt), true);
          assert.equal(await recordDurableOutboxDispatchReference(db, claimed, reference), "recorded");
          await assert.rejects(() => completeOutboxCommand(db, claimed.id, { providerReference: reference, now: start }), /claimable/);
        }
        return { providerReference: reference, response: { status: "sent" } };
      } };
      const settled = (await runDurableWorkerOnce(db, worker, { now: start })).outbox!;
      assert.equal(settled.id, command.id);
      assert.equal(settled.status, "reconciling");
      assert.equal(durableProviderOutcome(settled), "unknown");
      assert.equal(settled.providerReference, reference);
      assert.equal((await runDurableWorkerOnce(db, worker, { now: expiresAt })).outbox, undefined);
      assert.equal((await getOutboxCommand(db, next.id)).status, "pending");
      assert.equal(sends, 1);
    }
  } finally {
    await db.close();
  }
});

test("a Homes receipt lookup returns erased and unknown if erasure commits while it waits", async (t) => {
  await t.test("provider returns a receipt", () => checkHomesReceiptLookupDuringErasure("receipt"));
  await t.test("provider times out", () => checkHomesReceiptLookupDuringErasure("timeout"));
});

async function checkHomesReceiptLookupDuringErasure(response: "receipt" | "timeout") {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const tenantId = "neo-homes";
    const participant = await getOrCreateHomesParticipant(db, { tenantId, phoneNumber: "+2348010499071", now: start });
    const entered = milestone();
    const release = milestone();
    const reference = "synthetic-consent-receipt";
    const contract = defineProviderCapability({ ...actionContract, id: "homes.erasure_lookup", ownerDomain: "homes" });
    const binding = bindProviderCapability(db, contract, {
      contract, owner: "homes", providerState: "test", targetId: "sandbox", adapterVersion: "sandbox-v1",
      connectionGeneration: 1, dispatchTimeoutMs: 45_000,
      invoke: async () => ({ status: "dispatched", reference }),
    }, async () => "allowed", {
      clock,
      verifyReceipt: async (intent) => {
        entered.resolve();
        await release.promise;
        if (response === "timeout") throw new Error("Synthetic provider timeout");
        return { outcome: "succeeded", reference, targetId: intent.targetId, revision: intent.revision,
          connectionGeneration: intent.connectionGeneration, idempotencyKey: intent.idempotencyKey, observedAt: start };
      },
    });
    const request = { ...sampleRequest, tenantId, actorId: participant.id, subjectId: participant.id };
    const approval = await binding.review(request, { summary: "Synthetic Homes receipt", expiresAt });
    assert.equal(approval.status, "review");
    const queued = await binding.execute(request, { approval: { ...approval, eventId: "lookup-erasures" } });
    assert.equal(queued.status, "queued");
    const sent = await runDurableWorkerOnce(db, { inbox: () => undefined, outbox: binding.dispatch }, { now: start });
    assert.equal(sent.outbox?.status, "reconciling");

    const pending = binding.verifyReceipt(queued.commandId, reference, "succeeded");
    try {
      await Promise.race([entered.promise, pending.then(() => assert.fail("Lookup must wait for the mock provider"))]);
      await deleteHomesParticipantData(db, {
        tenantId, participantId: participant.id, actorId: "privacy-fulfilment", sourceEventId: "synthetic-lookup-erasure",
        traceId: "synthetic-lookup-erasure", authority: await homesErasureAuthority(db, tenantId, participant.id),
      });
      const erased = await getOutboxCommand(db, queued.commandId);
      assert.ok(erased.privacyErasedAt);
      assert.equal(erased.providerReference, undefined);
    } finally {
      release.resolve();
      await pending;
    }
    assert.deepEqual(await pending, { status: "erased", outcome: "unknown" });
  } finally {
    await db.close();
  }
}

test("replacement workers preserve the attempt cap for unmarked and marked claims", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    for (const mark of [false, true]) {
      const { command } = await enqueueOutboxCommand(db, {
        tenantId: "sandbox", domain: "neo-workspace", commandType: NEO_PROVIDER_CAPABILITY,
        aggregateType: "item", aggregateId: `cap-${mark}`, idempotencyKey: `cap-${mark}`, orderingSequence: 0,
        provider: "sandbox", payload: { connectionGeneration: 1 }, now: start, maxAttempts: 1,
      });
      const original = await claimNextOutboxCommand(db, "original-at-cap", { now: start });
      assert.equal(original?.id, command.id);
      assert.equal(original.attempts, 1);
      if (mark) {
        assert.equal(await markDurableOutboxDispatchStarted(db, original, start, expiresAt), true);
        assert.equal(await recordDurableOutboxDispatchReference(db, original, "synthetic-original-reference"), "recorded");
      }
      let sends = 0;
      const recovered = (await runDurableWorkerOnce(db, {
        inbox: () => undefined,
        outbox: () => { sends++; return { providerReference: "synthetic-replacement-reference" }; },
      }, { now: expiresAt, workerId: "replacement-at-cap" })).outbox!;
      assert.equal(recovered.id, command.id);
      assert.equal(recovered.attempts, 1);
      assert.equal(recovered.status, mark ? "reconciling" : "dead_letter");
      assert.equal(durableProviderOutcome(recovered), mark ? "unknown" : undefined);
      assert.equal(recovered.providerReference, mark ? "synthetic-original-reference" : undefined);
      assert.equal(sends, 0);
    }
  } finally {
    await db.close();
  }
});

test("PostgreSQL settlement retains the original commit error when rollback also fails", async () => {
  const db = openTestDatabase();
  try {
    await db.execute("CREATE TABLE rollback_fixture (value INT UNIQUE DEFERRABLE INITIALLY DEFERRED)");
    await assert.rejects(() => db.transaction(async (tx) => {
      await tx.execute("INSERT INTO rollback_fixture VALUES (1), (1)");
    }), { code: "23505" });
    assert.deepEqual(await db.query("SELECT value FROM rollback_fixture"), []);
  } finally {
    await db.close();
  }
});
