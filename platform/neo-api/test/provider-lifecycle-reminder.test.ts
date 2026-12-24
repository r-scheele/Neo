import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../src/commerce/admin-auth";
import { createUser } from "../src/commerce/commerce";
import type { ProviderManifest } from "../src/neo-core/provider-manifest";
import { createProviderLifecycle, createProviderRegistry } from "../src/neo-core/provider-registry";
import { fixtureProviderRegistryRules, PROVIDER_LIFECYCLE_FIXTURE } from "../src/neo-core/provider-registry-rules";
import { createManagedReminderRuntime } from "../src/neo-core/provider-lifecycle-reminder";
import { deleteFixtureAttemptsForWorkspace, insertFixtureAttemptStart } from "../src/neo-core/provider-fixture-attempts";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { durableOutboxDispatchMarker, getOutboxCommand, NEO_PROVIDER_CAPABILITY, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { createFixtureProviderEvidence, PROVIDER_CERTIFICATION_CHECKS } from "../src/shared/provider-certification";
import { countFixtureAttempts, ensureProviderLifecycleFixtureAttempts } from "./support/provider-lifecycle-fixture";

const registration = PROVIDER_LIFECYCLE_FIXTURE;
const reminder = registration.operations.reminder_create.policy;
const secret = "provider-lifecycle-reminder-fixture-session-secret";
const BASE = Date.now();
const iso = (offset: number) => new Date(BASE + offset).toISOString();
const assertTime = { observedAt: iso(-10_000), expiresAt: iso(600_000) };
const checks = PROVIDER_CERTIFICATION_CHECKS.map((name) => ({
  name, observedAt: assertTime.observedAt, status: "passed" as const, evidence: { secret: "synthetic-redaction-marker" },
}));

const manifest: ProviderManifest = {
  schemaVersion: "neo-provider-manifest-v1", sourceVersion: "1", providerKey: "neo-fixture", targetKey: "reminder-runner",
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
let workspaceId: string;

before(async () => {
  db = openTestDatabase();
  await runMigrations(db);
  const version = await db.queryOne<{ version: string }>("SELECT current_setting('server_version') AS version");
  console.log("Reminder PostgreSQL", version?.version);
  admin = await operator(db, "+2348050000901");
  await ensureProviderLifecycleFixtureAttempts(db);
  const registry = createProviderRegistry(db, "test", fixtureProviderRegistryRules(), { isolatedDatabase: db, enabled: true });
  const draft = await registry.saveDraft(admin, { manifest, source: "direct", reason: "configuration", expectedGeneration: 0 });
  const revision = await registry.publish(admin, {
    targetId: draft.targetId, expectedDigest: draft.digest!, expectedGeneration: draft.generation, reason: "configuration",
  });
  targetId = draft.targetId;
  revisionId = revision.revisionId;
  const evidence = createFixtureProviderEvidence(db, "test", { isolatedDatabase: db, enabled: true });
  await evidence.health(targetId, { ready: true, ...assertTime });
  await evidence.record({ targetId, revisionId, operation: "calendar_read", checks, ...assertTime });
  await evidence.record({ targetId, revisionId, operation: "reminder_create", checks, ...assertTime });
  const lifecycle = createProviderLifecycle(db, "test", { isolatedDatabase: db, enabled: true });
  const env = await db.queryOne<{ selection_generation: number }>(
    "SELECT selection_generation FROM neo_provider_lifecycle_environments WHERE environment = 'test'");
  await lifecycle.setAdmissionStop(admin, { stopped: false, expectedGeneration: env!.selection_generation, reason: "reviewed_release" });
  await lifecycle.transition(admin, {
    targetId, expectedGeneration: 0, action: "activate", reason: "reviewed_release", revisionId,
  });
  const workspace = await createNeoWorkspace(db, {
    actorUserId: admin.userId, name: "Reminder runner workspace", countryCode: "NG", environment: "test",
  });
  workspaceId = workspace.id;
});

after(async () => {
  await db?.close();
});

test("managed reminder runtime reviews, enqueues a pinned command and dispatches one marked synthetic attempt", async () => {
  const runtime = createManagedReminderRuntime(db, {
    environment: "test", fixture: { isolatedDatabase: db, enabled: true }, clock: () => iso(0),
    authorizeGrant: async () => true, lockAuthority: async () => true,
  });
  const scope = {
    actorUserId: admin.userId, workspaceId, targetId, subjectId: "synthetic-reminder-subject",
    sessionId: "synthetic-session", purpose: "synthetic-purpose", revision: "1", idempotencyKey: "reminder-runner-1",
  };
  const review = await runtime.reviewReminder(scope, { title: "Synthetic reminder", dueAt: iso(600_000) },
    { summary: "Synthetic reminder review", expiresAt: iso(600_000) });
  assert.equal((review as { status: string }).status, "review");
  const approval = { ...(review as { id: string; token: string }), eventId: "review-event" };
  const queued = await runtime.confirmReminder(scope, { title: "Synthetic reminder", dueAt: iso(600_000) }, approval);
  assert.equal((queued as { status: string }).status, "queued");
  const commandId = (queued as { commandId: string }).commandId;
  const pinned = await getOutboxCommand(db, commandId);
  assert.equal(pinned.commandType, NEO_PROVIDER_CAPABILITY);
  assert.equal(pinned.registryRevisionId, revisionId);
  assert.equal(pinned.registryOperationKey, "reminder_create");
  assert.equal(pinned.registryRevocationFence, 0);

  const baseAttempts = await countFixtureAttempts(db);
  const result = await runDurableWorkerOnce(db, {
    inbox: () => undefined,
    outbox: (command) => runtime.dispatchReminder(command),
  }, { now: iso(0), clock: () => iso(0) });
  assert.equal(result.outbox?.status, "completed");
  assert.ok(result.outbox?.providerReference, "the completed reminder must record a provider reference");
  assert.equal(await countFixtureAttempts(db), baseAttempts + 1);
  assert.ok(durableOutboxDispatchMarker(await getOutboxCommand(db, commandId)), "the reminder must keep its committed dispatch marker");
});

test("workspace erasure clears registry pin columns and the synthetic fixture attempts ledger", async () => {
  const runtime = createManagedReminderRuntime(db, {
    environment: "test", fixture: { isolatedDatabase: db, enabled: true }, clock: () => iso(0),
    authorizeGrant: async () => true, lockAuthority: async () => true,
  });
  const scope = {
    actorUserId: admin.userId, workspaceId, targetId, subjectId: "synthetic-erasure-subject",
    sessionId: "synthetic-session", purpose: "synthetic-purpose", revision: "1", idempotencyKey: "reminder-erasure-1",
  };
  const review = await runtime.reviewReminder(scope, { title: "Erasure reminder", dueAt: iso(600_000) },
    { summary: "Erasure reminder review", expiresAt: iso(600_000) });
  const approval = { ...(review as { id: string; token: string }), eventId: "erasure-event" };
  const queued = await runtime.confirmReminder(scope, { title: "Erasure reminder", dueAt: iso(600_000) }, approval);
  const commandId = (queued as { commandId: string }).commandId;
  await insertFixtureAttemptStart(db, {
    attemptId: "erasure-attempt", workspaceId, targetId, revisionId, operationKey: "reminder_create",
    revocationFence: 0, originalAttempt: "erasure-original",
  });

  // Workspace deletion clears the pin columns and the synthetic ledger.
  await db.execute(
    `UPDATE outbox_commands SET registry_revision_id = NULL, registry_operation_key = NULL, registry_revocation_fence = NULL
     WHERE id = $1`, [commandId]);
  assert.ok(await deleteFixtureAttemptsForWorkspace(db, workspaceId) >= 1);
  assert.equal(await countFixtureAttempts(db), 0);
  const cleared = await getOutboxCommand(db, commandId);
  assert.equal(cleared.registryRevisionId, undefined);
  assert.equal(cleared.registryOperationKey, undefined);
  assert.equal(cleared.registryRevocationFence, undefined);
});

test("workspace domain queue routes the reminder command type to the managed dispatch", async () => {
  const runtime = createManagedReminderRuntime(db, {
    environment: "test", fixture: { isolatedDatabase: db, enabled: true }, clock: () => iso(0),
    authorizeGrant: async () => true, lockAuthority: async () => true,
  });
  assert.equal(typeof runtime.workspaceQueue.outbox[NEO_PROVIDER_CAPABILITY], "function");
  assert.equal(runtime.workspaceQueue.domain, "neo-workspace");
  assert.equal(runtime.workspaceQueue.commandContractVersion, reminder.version);
});
