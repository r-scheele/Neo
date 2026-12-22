import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { createNeoExternalConnections, NEO_EXTERNAL_CONTRACT } from "../src/neo-core/external-connections";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import {
  enqueueOutboxCommand, getOutboxCommand, resolveOutboxReconciliation, runDurableWorkerOnce,
} from "../src/shared/durable-queue";
import {
  capabilityReference, defineProviderCapability, projectProviderCapabilityTools, type ProviderCapabilityContract,
} from "../src/shared/platform/domain-capability-contract";
import {
  bindProviderCapability, capabilityOutboxResult, type CapabilityRequest,
} from "../src/shared/platform/domain-capability-provider";
import {
  createDomainQueueDirectory, defineDomainQueueRegistration, dispatchDomainOutbox, verifyDomainReconciliationEvidence,
} from "../src/shared/platform/domain-queue";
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

test("PostgreSQL approval binds scope, parameters, policy version and one committed dispatch claim", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    let entered!: () => void;
    let resume!: () => void;
    const callingProvider = new Promise<void>((resolve) => { entered = resolve; });
    const paused = new Promise<void>((resolve) => { resume = resolve; });
    let calls = 0;
    const adapter = {
      contract: actionContract, targetId: "synthetic-target", providerState: "test" as const,
      invoke: async (intent: { idempotencyKey: string; revision: string }) => {
        calls++;
        entered();
        await paused;
        return {
          status: "confirmed" as const, output: "updated-record", receipt: {
            targetId: "synthetic-target", reference: "receipt-1", revision: intent.revision,
            observedAt: start, idempotencyKey: intent.idempotencyKey,
          },
        };
      },
    };
    const allow = async () => "allowed" as const;
    const capability = bindProviderCapability(db, actionContract, adapter, allow, clock);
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
    for (const changed of [
      { ...actionContract, permissions: ["calendar.write"] },
      { ...actionContract, policyVersion: "sandbox-calendar-policy-v2" as const },
    ]) {
      const newer = bindProviderCapability(db, changed, adapter, allow, clock);
      assert.equal((await newer.execute(sampleRequest, { approval })).status, "failed");
    }
    assert.deepEqual(await capability.execute(sampleRequest, { approval, replay: true }), { status: "failed", code: "policy_denied" });
    await assert.rejects(() => db.transaction(() => capability.execute(sampleRequest, { approval })), /requires a committed transaction/);
    assert.equal(calls, 0);

    const first = capability.execute(sampleRequest, { approval });
    try {
      await Promise.race([callingProvider, first.then(() => assert.fail("Expected provider entry"))]);
      assert.equal((await capability.execute(sampleRequest, { approval })).status, "uncertain_outcome");
      assert.deepEqual(await capability.execute(sampleRequest, { approval: { ...approval, eventId: "other-event" } }),
        { status: "failed", code: "policy_denied" });
    } finally {
      resume();
    }
    const completed = await first;
    assert.equal(completed.status, "confirmed");
    assert.deepEqual(await capability.execute(sampleRequest, { approval }), completed);
    assert.equal(calls, 1);
    const persisted = await db.queryOne<{ status: string; confirmation_digest: string }>(
      "SELECT status, confirmation_digest FROM platform_pending_confirmations WHERE id = $1", [review.id],
    );
    assert.equal(persisted?.status, "completed");
    assert.match(persisted?.confirmation_digest ?? "", /^[0-9a-f]{64}$/);
  } finally {
    await db.close();
  }
});

test("projected runtime tools dispatch a real sandbox connection and reconcile its original PostgreSQL receipt", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348010499000", name: "Synthetic Calendar Owner" });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Synthetic Calendar Team", environment: "test" });
    const actor = { actorUserId: owner.id, workspaceId: workspace.id };
    const credentials = { token: randomBytes(32).toString("hex"), webhookSecret: randomBytes(32).toString("hex") };
    const target = { provider: "synthetic-calendar", targetRef: "sandbox-calendar-target" };
    const scopes = ["calendar.read", "calendar.sync"];
    const service = createNeoExternalConnections(db, {
      encryptionKey: randomBytes(32), now: clock,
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
    let dispatches = 0;
    const read = bindProviderCapability(db, readContract, {
      contract: readContract, targetId: connection.id, providerState: "sandbox",
      invoke: async () => ({ status: "read", output: (await service.inspect(actor, connection.id)).status }),
    }, policy, clock);
    const bindAction = () => bindProviderCapability(db, actionContract, {
      contract: actionContract, targetId: connection.id, providerState: "sandbox",
      invoke: async (intent) => {
        dispatches++;
        const queued = await service.enqueue(actor, {
          connectionId: connection.id, scope: "calendar.sync", subjectId: intent.subjectId, idempotencyKey: intent.idempotencyKey,
        });
        const sent = await service.dispatch(actor, { connectionId: connection.id, commandId: queued.id });
        assert.equal(sent.status, "awaiting_receipt");
        return { status: "dispatched", reference: sent.id };
      },
    }, policy, clock);
    const action = bindAction();
    const registered = runtime([readContract, actionContract], read.execute, action.execute);
    assert.deepEqual(compileDomainToolPlan(registered.tools, ["inspect", "sync"]).map(({ kind }) => kind), ["read", "action"]);
    assert.deepEqual(await dispatchDomainRead(registered, "sandbox-calendar", request), { status: "read", output: "active" });

    const review = await action.review(request, { summary: "Sync the synthetic calendar", expiresAt });
    assert.equal(review.status, "review");
    const approval = { ...review, eventId: "calendar-review" };
    const { command } = await enqueueOutboxCommand(db, {
      tenantId: workspace.id, domain: "sandbox-calendar", commandContractVersion: actionContract.version,
      commandType: "sync", aggregateType: "sandbox-calendar", aggregateId: request.subjectId, actionId: review.id,
      idempotencyKey: request.idempotencyKey, orderingSequence: 0, provider: connection.id, payload: { revision: request.revision },
      now: start,
    });
    const actionRuntime = runtime([readContract, actionContract], read.execute,
      (input: CapabilityRequest) => action.execute(input, { approval }));
    const directory = createDomainQueueDirectory(defineDomainQueueRegistration({
      schemaVersion: "neo-domain-queue-registration-v1", domain: "sandbox-calendar",
      commandContractVersion: actionContract.version, eventContractVersion: "sandbox-calendar-events-v1", inbox: {},
      outbox: { sync: async () => capabilityOutboxResult(await dispatchDomainAction(actionRuntime, "sandbox-calendar", request)) },
      reconciliation: { sync: async (database, original, reference) => {
        if (original.provider !== connection.id || original.providerReference !== reference) return false;
        return !!await database.queryOne(
          `SELECT 1 FROM neo_external_receipts receipt
            JOIN neo_external_commands command ON command.id = receipt.command_id
            WHERE receipt.workspace_id = $1 AND receipt.connection_id = $2 AND receipt.generation = $3
              AND receipt.command_id = $4 AND receipt.status = 'succeeded'
              AND command.status = 'succeeded' AND command.subject_id = $5 AND command.idempotency_digest = $6`,
          [original.tenantId, original.provider, connection.generation, reference, original.aggregateId,
            createHash("sha256").update(original.idempotencyKey).digest("hex")],
        );
      } },
    }));
    const worker = {
      inbox: () => assert.fail("Unexpected inbox event"),
      outbox: async (queued: Parameters<typeof dispatchDomainOutbox>[2]) => {
        assert.equal(queued.id, command.id);
        assert.equal(queued.provider, connection.id);
        return await dispatchDomainOutbox(db, directory, queued) as ReturnType<typeof capabilityOutboxResult>;
      },
    };
    await runDurableWorkerOnce(db, worker, { workerId: "original-worker", now: start });
    const pending = await getOutboxCommand(db, command.id);
    assert.equal(pending.status, "reconciling");
    assert.equal(pending.reconciliationStatus, "pending");
    assert.equal(pending.attempts, 1);
    assert.ok(pending.providerReference);
    const reference = pending.providerReference;

    assert.equal((await runDurableWorkerOnce(db, worker, { workerId: "restarted-worker", now: expiresAt })).outbox, undefined);
    assert.equal((await bindAction().execute(request, { approval })).status, "uncertain_outcome");
    assert.equal(dispatches, 1);
    await assert.rejects(() => verifyDomainReconciliationEvidence(db, directory, pending, reference), /evidence was rejected/);

    const timestamp = String(clock().getTime());
    const rawBody = Buffer.from(JSON.stringify({
      contract: NEO_EXTERNAL_CONTRACT, ...target, eventId: "synthetic-calendar-receipt", commandId: reference,
      generation: connection.generation, status: "succeeded", connectionId: connection.id,
    }));
    const signature = createHmac("sha256", Buffer.from(credentials.webhookSecret, "hex"))
      .update(timestamp + ".").update(rawBody).digest("hex");
    assert.deepEqual(await service.receiveWebhook({ connectionId: connection.id, timestamp, rawBody, signature }), { outcome: "accepted" });
    await assert.rejects(() => verifyDomainReconciliationEvidence(db, directory, pending, randomUUID()), /evidence was rejected/);
    const evidence = await verifyDomainReconciliationEvidence(db, directory, pending, reference);
    const resolved = await resolveOutboxReconciliation(db, command.id, {
      outcome: "succeeded", providerReference: reference, evidence,
      actor: { actorType: "system", actorId: "synthetic-reconciler" }, note: "Verified sandbox calendar receipt", now: start,
    });
    assert.equal(resolved.status, "completed");
    assert.equal(resolved.reconciliationStatus, "succeeded");
    assert.equal(dispatches, 1);

    const revokedRequest = { ...request, idempotencyKey: "synthetic-calendar-revoked-command", sessionId: "new-session" };
    const revokedReview = await action.review(revokedRequest, { summary: "Sync a second time", expiresAt });
    assert.equal(revokedReview.status, "review");
    await service.revoke(actor, connection.id);
    assert.deepEqual(await action.execute(revokedRequest, { approval: { ...revokedReview, eventId: "revoked-review" } }),
      { status: "failed", code: "policy_denied" });
    assert.equal(dispatches, 1);
  } finally {
    await db.close();
  }
});
