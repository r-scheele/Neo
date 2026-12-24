import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../src/commerce/admin-auth";
import { createUser } from "../src/commerce/commerce";
import type { ProviderManifest } from "../src/neo-core/provider-manifest";
import {
  createFixtureReceiptSigner, type FixtureReminderReceipt,
} from "../src/neo-core/provider-fixture-receipt";
import {
  managedRecoveryPin, runManagedProviderRecovery, type ManagedRecoveryPin,
} from "../src/neo-core/provider-recovery";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { createProviderRegistry } from "../src/neo-core/provider-registry";
import { fixtureProviderRegistryRules, PROVIDER_LIFECYCLE_FIXTURE } from "../src/neo-core/provider-registry-rules";
import { openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import {
  AmbiguousProviderError, durableOutboxDispatchMarker, enqueueOutboxCommand, failOutboxCommand,
  getOutboxCommand, markDurableOutboxDispatchStarted, NEO_PROVIDER_CAPABILITY, type OutboxCommand,
} from "../src/shared/durable-queue";
import { ensureProviderLifecycleFixtureAttempts, recordFixtureAttemptStart } from "./support/provider-lifecycle-fixture";

const registration = PROVIDER_LIFECYCLE_FIXTURE;
const reminder = registration.operations.reminder_create.policy;
const secret = "provider-recovery-fixture-session-secret";
const BASE = Date.now();
const iso = (offset: number) => new Date(BASE + offset).toISOString();

const manifest: ProviderManifest = {
  schemaVersion: "neo-provider-manifest-v1", sourceVersion: "1", providerKey: "neo-fixture", targetKey: "recovery-fixture",
  environment: "test", adapter: { kind: "native", id: registration.adapterVersion },
  regions: ["NG"], currencies: ["NGN"], auth: { profile: "none", scopes: [] },
  endpoints: [{ key: "fixture", origin: registration.origin }],
  operations: Object.entries(registration.operations).map(([key, { policy }]) => ({
    key, capability: { id: policy.id, version: policy.version }, policyRef: policy.policyVersion,
    endpoint: "fixture", scopes: [], enabled: true, rename: [],
  })),
  tariff: "unknown", limits: { requestsPerMinute: 20, timeoutMs: 1000 },
};

async function operator(db: AppDatabase, phone: string) {
  const user = await createUser(db, { phoneNumber: phone, roles: ["super_admin"] });
  const session = await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, phone)).token);
  return { cookie: adminSessionCookie(session, secret).split(";")[0], secret, sessionId: session.id, userId: user.id };
}

let db: AppDatabase;
let admin: Awaited<ReturnType<typeof operator>>;
let targetId: string;
let revisionId: string;
let sequence = 0;
let workspaceId: string;
const actor = { actorType: "system", actorId: "provider-recovery" } as const;

before(async () => {
  db = openTestDatabase();
  await runMigrations(db);
  const version = await db.queryOne<{ version: string }>("SELECT current_setting('server_version') AS version");
  console.log("Recovery PostgreSQL", version?.version);
  admin = await operator(db, "+2348050000801");
  const registry = createProviderRegistry(db, "test", fixtureProviderRegistryRules());
  const draft = await registry.saveDraft(admin, { manifest, source: "direct", reason: "configuration", expectedGeneration: 0 });
  const revision = await registry.publish(admin, {
    targetId: draft.targetId, expectedDigest: draft.digest!, expectedGeneration: draft.generation, reason: "configuration",
  });
  targetId = draft.targetId;
  revisionId = revision.revisionId;
  await ensureProviderLifecycleFixtureAttempts(db);
  workspaceId = (await createNeoWorkspace(db, {
    actorUserId: admin.userId, name: "Recovery workspace", countryCode: "NG", environment: "test",
  })).id;
});

after(async () => {
  await db?.close();
});

/** Enqueue a reminder command, then (optionally) claim, mark and reconcile it through the durable primitives. */
async function pinnedReminder(options: { pin?: boolean; mark?: boolean } = {}): Promise<{ commandId: string; attempt: string | undefined }> {
  const idempotencyKey = `recovery-${++sequence}`;
  const command = (await enqueueOutboxCommand(db, {
    commandType: NEO_PROVIDER_CAPABILITY, commandContractVersion: reminder.version, domain: "neo-workspace",
    tenantId: workspaceId, provider: targetId, aggregateType: NEO_PROVIDER_CAPABILITY, aggregateId: "synthetic-subject",
    idempotencyKey, orderingSequence: 0,
    payload: { capabilityId: reminder.id, adapterVersion: registration.adapterVersion, connectionGeneration: 1 },
    ...(options.pin === false ? {} : { registryRevisionId: revisionId, registryOperationKey: "reminder_create", registryRevocationFence: 0 }),
    now: iso(-2000),
  })).command;
  if (!options.mark) return { commandId: command.id, attempt: undefined };
  // Take a live lease and commit the dispatch marker without going through the worker claim loop.
  await db.execute(
    "UPDATE outbox_commands SET status = 'processing', lease_owner = $2, lease_expires_at = $3 WHERE id = $1",
    [command.id, `worker-1:${idempotencyKey}`, iso(30000)],
  );
  const claimed = await getOutboxCommand(db, command.id);
  assert.equal(await markDurableOutboxDispatchStarted(db, claimed, iso(0), iso(30000)), true);
  const marked = await getOutboxCommand(db, command.id);
  const marker = durableOutboxDispatchMarker(marked);
  assert.ok(marker, "the dispatch marker must commit");
  return { commandId: command.id, attempt: marker.attempt };
}

function ledgerResolveReceipt(expected: { attemptId: string }) {
  return async (command: OutboxCommand, pin: ManagedRecoveryPin, attempt: string) => {
    const row = await db.queryOne<{ attempt_id: string }>(
      `SELECT attempt_id FROM neo_provider_fixture_attempts
       WHERE workspace_id = $1 AND target_id = $2 AND revision_id = $3 AND operation_key = $4
         AND original_attempt = $5 AND revocation_fence = $6`,
      [command.tenantId, command.provider, pin.revisionId, pin.operation, attempt, pin.fence],
    );
    if (!row) return undefined;
    return { reference: expected.attemptId, observedAt: iso(-1000), connectionGeneration: 1 };
  };
}

test("managed recovery settles a pinned marked reminder via a matched read-only receipt", async () => {
  const { commandId, attempt } = await pinnedReminder({ mark: true });
  assert.ok(attempt, "the reminder marker attempt is required");
  await recordFixtureAttemptStart(db, {
    attemptId: "fixture-attempt-1", workspaceId, targetId, revisionId, operationKey: "reminder_create",
    revocationFence: 0, originalAttempt: attempt,
  });
  await failOutboxCommand(db, await getOutboxCommand(db, commandId), new AmbiguousProviderError("indeterminate"), iso(0));

  const result = await runManagedProviderRecovery({
    db, commandId, workspaceId, clock: () => iso(0),
    resolveReceipt: ledgerResolveReceipt({ attemptId: "fixture-attempt-1" }),
    proveApproval: async () => true, lockRecoveryAuthority: async () => true, actor, note: "Verified fixture reminder receipt",
  });
  assert.equal(result.outcome, "succeeded");
  const settled = await getOutboxCommand(db, commandId);
  assert.equal(settled.status, "completed");
  assert.equal(settled.reconciliationStatus, "succeeded");
  assert.equal(settled.providerReference, "fixture-attempt-1");
  const settlements = await db.query<{ action: string }>(
    `SELECT action FROM audit_logs WHERE entity_type = 'outbox_command' AND entity_id = $1
       AND action = 'outbox.reconciliation_succeeded'`, [commandId]);
  assert.equal(settlements.length, 1);
});

test("signed fixture receipt ingestion verifies the callback and rejects tampered or missing metadata", async () => {
  const signer = createFixtureReceiptSigner();
  const receipt: FixtureReminderReceipt = {
    attemptId: "fixture-attempt-2", workspaceId, targetId, revisionId, operationKey: "reminder_create",
    revocationFence: 0, originalAttempt: "worker-1", connectionGeneration: 1, observedAt: iso(-1000),
  };
  const { body, signature, timestamp } = signer.sign(receipt, iso(0));
  assert.deepEqual(signer.verify(body, signature, timestamp, iso(0)), receipt);
  assert.throws(() => signer.verify(`${body}x`, signature, timestamp, iso(0)), /did not verify/);
  assert.throws(() => signer.verify(body, "synthetic-bad-signature", timestamp, iso(0)), /did not verify/);
  assert.throws(() => signer.verify(body, signature, iso(1), iso(1)), /did not verify/);
  assert.throws(() => signer.verify(body, signature, timestamp, iso(16 * 60_000)), /stale/);
  assert.throws(() => signer.verify(body, "", timestamp, iso(0)), /signing metadata is required/);
  assert.throws(() => signer.verify(body, signature, "", iso(0)), /signing metadata is required/);
  const bad = signer.sign({ ...receipt, operationKey: "calendar_read" }, iso(0));
  assert.throws(() => signer.verify(bad.body, bad.signature, bad.timestamp, iso(0)), /operation is unsupported/);
});

test("signed receipt ingestion settles the original attempt through the verified callback", async () => {
  const signer = createFixtureReceiptSigner();
  const { commandId, attempt } = await pinnedReminder({ mark: true });
  assert.ok(attempt, "the reminder marker attempt is required");
  const receipt: FixtureReminderReceipt = {
    attemptId: "fixture-attempt-3", workspaceId, targetId, revisionId, operationKey: "reminder_create",
    revocationFence: 0, originalAttempt: attempt, connectionGeneration: 1, observedAt: iso(-1000),
  };
  const { body, signature, timestamp } = signer.sign(receipt, iso(0));
  await failOutboxCommand(db, await getOutboxCommand(db, commandId), new AmbiguousProviderError("indeterminate"), iso(0));

  const result = await runManagedProviderRecovery({
    db, commandId, workspaceId, clock: () => iso(0),
    resolveReceipt: async (command, pin, originalAttempt) => {
      const verified = signer.verify(body, signature, timestamp, iso(0));
      if (verified.workspaceId !== command.tenantId || verified.targetId !== command.provider
          || verified.revisionId !== pin.revisionId || verified.operationKey !== pin.operation
          || verified.revocationFence !== pin.fence || verified.originalAttempt !== originalAttempt
          || verified.connectionGeneration !== (command.payload as { connectionGeneration: number }).connectionGeneration) {
        return undefined;
      }
      return { reference: verified.attemptId, observedAt: verified.observedAt, connectionGeneration: verified.connectionGeneration };
    },
    proveApproval: async () => true, lockRecoveryAuthority: async () => true, actor, note: "Verified fixture reminder receipt",
  });
  assert.equal(result.outcome, "succeeded");
  assert.equal((await getOutboxCommand(db, commandId)).providerReference, "fixture-attempt-3");
});

test("managed recovery returns duplicate on replay and leaves mismatched, unpinned or unmarked attempts unknown", async () => {
  // Duplicate: re-settle an already-completed attempt without another audit or usage write.
  const settled = await pinnedReminder({ mark: true });
  assert.ok(settled.attempt, "the reminder marker attempt is required");
  await recordFixtureAttemptStart(db, {
    attemptId: "fixture-attempt-4", workspaceId, targetId, revisionId, operationKey: "reminder_create",
    revocationFence: 0, originalAttempt: settled.attempt,
  });
  await failOutboxCommand(db, await getOutboxCommand(db, settled.commandId), new AmbiguousProviderError("indeterminate"), iso(0));
  const first = await runManagedProviderRecovery({
    db, commandId: settled.commandId, workspaceId, clock: () => iso(0),
    resolveReceipt: ledgerResolveReceipt({ attemptId: "fixture-attempt-4" }),
    proveApproval: async () => true, lockRecoveryAuthority: async () => true, actor, note: "Verified fixture reminder receipt",
  });
  assert.equal(first.outcome, "succeeded");
  const auditsBefore = (await db.query<{ action: string }>(
    `SELECT action FROM audit_logs WHERE entity_type = 'outbox_command' AND entity_id = $1
       AND action = 'outbox.reconciliation_succeeded'`, [settled.commandId])).length;
  const replay = await runManagedProviderRecovery({
    db, commandId: settled.commandId, workspaceId, clock: () => iso(0),
    resolveReceipt: ledgerResolveReceipt({ attemptId: "fixture-attempt-4" }),
    proveApproval: async () => true, lockRecoveryAuthority: async () => true, actor, note: "Verified fixture reminder receipt",
  });
  assert.equal(replay.outcome, "duplicate");
  assert.equal((await db.query<{ action: string }>(
    `SELECT action FROM audit_logs WHERE entity_type = 'outbox_command' AND entity_id = $1
       AND action = 'outbox.reconciliation_succeeded'`, [settled.commandId])).length, auditsBefore);

  // Mismatched receipt: wrong attempt leaves the attempt unknown.
  const mismatched = await pinnedReminder({ mark: true });
  await failOutboxCommand(db, await getOutboxCommand(db, mismatched.commandId), new AmbiguousProviderError("indeterminate"), iso(0));
  assert.equal((await runManagedProviderRecovery({
    db, commandId: mismatched.commandId, workspaceId, clock: () => iso(0),
    resolveReceipt: async () => undefined, proveApproval: async () => true, lockRecoveryAuthority: async () => true, actor, note: "Verified fixture reminder receipt",
  })).outcome, "unknown");

  // Withdrawn recovery authority: evidence is issued but the reference stays empty.
  const withdrawn = await pinnedReminder({ mark: true });
  assert.ok(withdrawn.attempt, "the reminder marker attempt is required");
  await recordFixtureAttemptStart(db, {
    attemptId: "fixture-attempt-5", workspaceId, targetId, revisionId, operationKey: "reminder_create",
    revocationFence: 0, originalAttempt: withdrawn.attempt,
  });
  await failOutboxCommand(db, await getOutboxCommand(db, withdrawn.commandId), new AmbiguousProviderError("indeterminate"), iso(0));
  assert.equal((await runManagedProviderRecovery({
    db, commandId: withdrawn.commandId, workspaceId, clock: () => iso(0),
    resolveReceipt: ledgerResolveReceipt({ attemptId: "fixture-attempt-5" }),
    proveApproval: async () => true, lockRecoveryAuthority: async () => false, actor, note: "Verified fixture reminder receipt",
  })).outcome, "unknown");
  const unchanged = await getOutboxCommand(db, withdrawn.commandId);
  assert.equal(unchanged.status, "reconciling");
  assert.equal(unchanged.providerReference, undefined);

  // Missing pin and missing marker.
  const unpinned = await pinnedReminder({ pin: false, mark: true });
  assert.equal((await runManagedProviderRecovery({
    db, commandId: unpinned.commandId, workspaceId, clock: () => iso(0),
    resolveReceipt: async () => undefined, proveApproval: async () => true, lockRecoveryAuthority: async () => true, actor, note: "Verified fixture reminder receipt",
  })).outcome, "unknown");
  assert.equal(managedRecoveryPin(await getOutboxCommand(db, unpinned.commandId)), undefined);

  const unmarked = await pinnedReminder({ pin: true, mark: false });
  assert.equal((await runManagedProviderRecovery({
    db, commandId: unmarked.commandId, workspaceId, clock: () => iso(0),
    resolveReceipt: async () => undefined, proveApproval: async () => true, lockRecoveryAuthority: async () => true, actor, note: "Verified fixture reminder receipt",
  })).outcome, "unknown");
});
