import assert from "node:assert/strict";
import test from "node:test";

import { openTestDatabase, runMigrations } from "../src/shared/db";
import { enqueueOutboxCommand, receiveInboxEvent, resolveOutboxReconciliation } from "../src/shared/durable-queue";
import {
  claimDomainConfirmation,
  completeDomainConfirmation,
  createDomainConfirmation,
  defineDomainConfirmationRegistration,
} from "../src/shared/platform/domain-confirmation";
import { applyDomainRedaction, defineDomainDataPolicy, retentionDeadline } from "../src/shared/platform/domain-data-policy";
import { createDomainQueueDirectory, defineDomainQueueRegistration, dispatchDomainInbox, dispatchDomainOutbox, verifyDomainReconciliationEvidence } from "../src/shared/platform/domain-queue";
import {
  createPlatformConversationContext,
  interruptDomain,
  loadPlatformConversationContext,
  resumeDomain,
  savePlatformConversationContext,
} from "../src/shared/platform/domain-interruption";
import {
  createPlatformCompositionRoot,
  defineDomainModule,
  executePlatformTurn,
} from "../src/shared/platform/domain-module";
import { defineDomainCompatibilityRegistration, negotiateDomainContract } from "../src/shared/platform/domain-versioning";

test("composition root dispatches a channel-neutral turn and rejects unknown domains", async () => {
  const reference = defineDomainModule<{ message: string }, { body: string }>({
    schemaVersion: "neo-domain-module-registration-v1",
    domain: "reference",
    adapterVersion: "reference-adapter-v1",
    turnContractVersion: "reference-turn-v1",
    runtime: { schemaVersion: "neo-domain-runtime-registration-v1", domain: "reference", adapterVersion: "reference-adapter-v1" },
    handleTurn: async (turn) => ({ version: "neo-platform-turn-result-v1", domain: "reference", contractVersion: "reference-turn-v1", outcome: "answered", payload: { body: turn.payload.message.toUpperCase() } }),
  });
  const root = createPlatformCompositionRoot(reference);
  const turn = { version: "neo-platform-turn-envelope-v1" as const, tenantId: "tenant-a", domain: "reference", channel: "channel-a", actorId: "user-1", eventId: "event-1", occurredAt: "2026-07-18T12:00:00.000Z", contractVersion: "reference-turn-v1" as const, payload: { message: "status" } };
  const result = await executePlatformTurn<{ message: string }, { body: string }>(root, turn);
  assert.equal(result.payload.body, "STATUS");
  await assert.rejects(() => executePlatformTurn(root, { ...turn, domain: "unknown" }), /No module is registered/);
});

test("contract negotiation migrates deterministically and fails closed on unknown or incomplete paths", () => {
  const registration = defineDomainCompatibilityRegistration({
    schemaVersion: "neo-domain-compatibility-registration-v1",
    domain: "reference",
    capability: "session_state",
    currentVersion: "reference-state-v2",
    supportedVersions: ["reference-state-v1", "reference-state-v2"] as const,
    validate: (version, payload: { capacity: number; unit?: string }) => {
      assert.equal(typeof payload.capacity, "number");
      if (version === "reference-state-v2") assert.equal(typeof payload.unit, "string");
    },
    migrators: [{ from: "reference-state-v1", to: "reference-state-v2", migrate: (payload) => ({ ...payload, unit: "COUNT" }) }],
  });
  const migrated = negotiateDomainContract(registration, { domain: "reference", version: "reference-state-v1", payload: { capacity: 500 } });
  assert.deepEqual(migrated.path, ["reference-state-v1", "reference-state-v2"]);
  assert.deepEqual(migrated.payload, { capacity: 500, unit: "COUNT" });
  assert.throws(() => negotiateDomainContract(registration, { domain: "reference", version: "reference-state-v3", payload: { capacity: 500 } }), /not supported/);
});

test("generic confirmations bind domain actor subject session payload expiry and one-time claim", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const registration = defineDomainConfirmationRegistration({
      schemaVersion: "neo-domain-confirmation-registration-v1",
      domain: "reference",
      actionContractVersion: "reference-actions-v1",
      codecs: {
        commit_change: {
          payloadSchemaVersion: "reference-change-payload-v1",
          validate: (payload: { value: number; referenceId: string }) => {
            if (payload.value <= 0 || !payload.referenceId) throw new Error("invalid change");
          },
        },
      },
    });
    const created = await createDomainConfirmation(db, registration, {
      tenantId: "tenant-a", actionType: "commit_change", actorId: "user-1", subjectId: "record-1", sessionId: "session-1",
      payload: { value: 12, referenceId: "record-2" }, displayedSummary: "Commit the reviewed change", expiresAt: "2026-07-18T12:05:00.000Z",
      idempotencyKey: "change-1", now: "2026-07-18T12:00:00.000Z",
    });
    await assert.rejects(() => claimDomainConfirmation(db, registration, {
      tenantId: "tenant-a", token: created.token, actorId: "attacker", subjectId: "record-1", sessionId: "session-1", confirmationEventId: "event-bad", now: "2026-07-18T12:01:00.000Z",
    }), /exact actor/);
    const claims = await Promise.allSettled(["event-1", "event-2"].map((confirmationEventId) => claimDomainConfirmation(db, registration, {
      tenantId: "tenant-a", token: created.token, actorId: "user-1", subjectId: "record-1", sessionId: "session-1", confirmationEventId, now: "2026-07-18T12:01:00.000Z",
    })));
    assert.equal(claims.filter((result) => result.status === "fulfilled").length, 1);
    const claimedResult = claims.find((result) => result.status === "fulfilled");
    assert.ok(claimedResult && claimedResult.status === "fulfilled");
    const claimed = claimedResult.value;
    const completed = await completeDomainConfirmation(db, registration, { tenantId: "tenant-a", id: claimed.id, result: { recordId: "record-1" }, now: "2026-07-18T12:02:00.000Z" });
    assert.equal(completed.status, "completed");
    await assert.rejects(() => claimDomainConfirmation(db, registration, {
      tenantId: "tenant-a", token: created.token, actorId: "user-1", subjectId: "record-1", sessionId: "session-1", confirmationEventId: "event-3", now: "2026-07-18T12:03:00.000Z",
    }), /no longer open/);
  } finally {
    await db.close();
  }
});

test("domain data policy redacts sensitive fields and conversation context resumes across domains", async () => {
  const policy = defineDomainDataPolicy({
    schemaVersion: "neo-domain-data-policy-registration-v1", domain: "regulated", policyVersion: "regulated-data-policy-v1",
    sensitiveFields: ["record.contact", "record.reason"],
    retention: [{ category: "execution_trace", retainForDays: 30, legalBasis: "record_consent" }],
    redact: (payload: { record: { contact: string; reason: string }; scopeId: string }) => ({ record: { contact: "[redacted]", reason: "[redacted]" }, scopeId: payload.scopeId }),
  });
  assert.deepEqual(applyDomainRedaction(policy, "regulated", { record: { contact: "private", reason: "sensitive" }, scopeId: "scope-1" }), { record: { contact: "[redacted]", reason: "[redacted]" }, scopeId: "scope-1" });
  assert.equal(retentionDeadline(policy, "execution_trace", "2026-07-18T00:00:00.000Z"), "2026-08-17T00:00:00.000Z");

  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const commerce = createPlatformConversationContext({ tenantId: "tenant-a", conversationId: "wa:+234", activeDomain: "commerce", now: "2026-07-18T12:00:00.000Z" });
    const interrupted = interruptDomain(commerce, { nextDomain: "regulated", adapterVersion: "commerce-adapter-v1", stateVersion: "commerce-state-v1", state: { cartId: "cart-1" }, reason: "higher-priority domain request", now: "2026-07-18T12:01:00.000Z" });
    await savePlatformConversationContext(db, interrupted);
    const loaded = await loadPlatformConversationContext(db, { tenantId: "tenant-a", conversationId: "wa:+234" });
    assert.equal(loaded?.activeDomain, "regulated");
    const resumed = resumeDomain(loaded!, { expectedDomain: "commerce", now: "2026-07-18T12:05:00.000Z" });
    assert.equal(resumed.context.activeDomain, "commerce");
    assert.deepEqual(resumed.resumed.state, { cartId: "cart-1" });
  } finally {
    await db.close();
  }
});

test("durable queue preserves arbitrary domain contracts and dispatches registered types", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const seen: string[] = [];
    const reference = defineDomainQueueRegistration({
      schemaVersion: "neo-domain-queue-registration-v1", domain: "reference",
      eventContractVersion: "reference-events-v1", commandContractVersion: "reference-commands-v1",
      inbox: { status_changed: async (_database, event) => { seen.push(`event:${event.payload as string}`); return { accepted: true }; } },
      outbox: { notify_change: async (_database, command) => { seen.push(`command:${command.payload as string}`); return { providerReference: "provider-1" }; } },
      reconciliation: { notify_change: async (_database, queued, providerReference) => queued.id === commandId && providerReference === "provider-1" },
    });
    const directory = createDomainQueueDirectory(reference);
    const { event } = await receiveInboxEvent(db, {
      tenantId: "tenant-a", domain: "reference", eventContractVersion: "reference-events-v1", provider: "mock-provider",
      eventType: "status_changed", providerEventId: "reference-event-1", conversationKey: "record-1", payload: "settled", now: "2026-07-18T12:00:00.000Z",
    });
    let commandId = "";
    const { command } = await enqueueOutboxCommand(db, {
      tenantId: "tenant-a", domain: "reference", commandContractVersion: "reference-commands-v1", commandType: "notify_change",
      aggregateType: "reference_record", aggregateId: "record-1", payload: "change-1", idempotencyKey: "reference-command-1",
      orderingSequence: 0, provider: "mock-provider", now: "2026-07-18T12:00:00.000Z",
    });
    commandId = command.id;
    assert.equal(event.domain, "reference");
    assert.equal(command.commandContractVersion, "reference-commands-v1");
    await dispatchDomainInbox(db, directory, event);
    await dispatchDomainOutbox(db, directory, command);
    assert.deepEqual(seen, ["event:settled", "command:change-1"]);
    await assert.rejects(() => dispatchDomainInbox(db, directory, { ...event, eventContractVersion: "reference-events-v2" }), /unsupported/);
    await db.execute("UPDATE outbox_commands SET status = 'reconciling', reconciliation_status = 'pending', provider_reference = $1 WHERE id = $2", ["provider-1", command.id]);
    const evidence = await verifyDomainReconciliationEvidence(db, directory, { ...command, status: "reconciling", reconciliationStatus: "pending", providerReference: "provider-1" }, "provider-1");
    const resolved = await resolveOutboxReconciliation(db, command.id, { outcome: "succeeded", providerReference: "provider-1", evidence, actor: { actorType: "admin", actorId: "ops-1" }, note: "Registered domain evidence verified." });
    assert.equal(resolved.status, "completed");
  } finally {
    await db.close();
  }
});
