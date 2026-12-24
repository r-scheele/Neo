import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";

import { adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../../src/commerce/admin-auth";
import { createUser } from "../../src/commerce/commerce";
import { createAppServer } from "../../src/entry/dev-server";
import { createFixtureReceiptSigner, type FixtureReminderReceipt } from "../../src/neo-core/provider-fixture-receipt";
import { createManagedReminderRuntime, type ManagedReminderDependencies } from "../../src/neo-core/provider-lifecycle-reminder";
import type { ProviderManifest } from "../../src/neo-core/provider-manifest";
import { createProviderLifecycle, createProviderRegistry, managedOutboxClaimFilter } from "../../src/neo-core/provider-registry";
import { fixtureProviderRegistryRules, PROVIDER_LIFECYCLE_FIXTURE, type ProviderLifecycleFixture } from "../../src/neo-core/provider-registry-rules";
import { createNeoWorkspace } from "../../src/neo-core/workspaces";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../../src/shared/db";
import { durableOutboxDispatchMarker, getOutboxCommand, runDurableWorkerOnce } from "../../src/shared/durable-queue";
import { readEnv } from "../../src/shared/env";
import { createFixtureProviderEvidence, PROVIDER_CERTIFICATION_CHECKS } from "../../src/shared/provider-certification";
import { ensureProviderLifecycleFixtureAttempts, grantFixtureAuthority } from "./provider-lifecycle-fixture";

/**
 * One isolated schema with an activated fixture target, a workspace and the synthetic grants, for the #501
 * acceptance tests. The clock is controllable: every runtime, worker pass and lifecycle read samples `clock()`.
 */

export const SCENARIO_SECRET = "provider-lifecycle-scenario-session-secret";

export type Scenario = Awaited<ReturnType<typeof createScenario>>;

export async function createScenario(label: string) {
  const schema = `neo_test_0501_${label}_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  await runMigrations(db);
  await ensureProviderLifecycleFixtureAttempts(db);

  const base = Date.now();
  let offset = 0;
  const clock = () => new Date(base + offset).toISOString();
  const at = (ms: number) => new Date(base + ms).toISOString();
  const receiptPrivateKeyPem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  const fixture = { isolatedDatabase: db, enabled: true, receiptPrivateKeyPem } satisfies ProviderLifecycleFixture & { receiptPrivateKeyPem: string };
  const signer = createFixtureReceiptSigner(receiptPrivateKeyPem);

  let phones = 0;
  async function operator() {
    phones += 1;
    const phone = `+23480500${String(30000 + phones)}`;
    const user = await createUser(db, { phoneNumber: phone, roles: ["super_admin"] });
    const session = await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, phone)).token);
    return {
      cookie: adminSessionCookie(session, SCENARIO_SECRET).split(";")[0], secret: SCENARIO_SECRET,
      sessionId: session.id, userId: user.id, phone,
    };
  }
  const admin = await operator();

  const registration = PROVIDER_LIFECYCLE_FIXTURE;
  const manifest = (version: string): ProviderManifest => ({
    schemaVersion: "neo-provider-manifest-v1", sourceVersion: version, providerKey: "neo-fixture", targetKey: label,
    environment: "test", adapter: { kind: "native", id: registration.adapterVersion },
    regions: ["NG"], currencies: ["NGN"], auth: { profile: "none", scopes: [] },
    endpoints: [{ key: "fixture", origin: registration.origin }],
    operations: Object.entries(registration.operations).map(([key, { policy }]) => ({
      key, capability: { id: policy.id, version: policy.version }, policyRef: policy.policyVersion,
      endpoint: "fixture", scopes: [], enabled: true, rename: [],
    })),
    tariff: "unknown", limits: { requestsPerMinute: 20, timeoutMs: 1000 },
  });

  const registry = createProviderRegistry(db, "test", fixtureProviderRegistryRules(), fixture);
  const lifecycle = createProviderLifecycle(db, "test", fixture, () => new Date(clock()));
  const evidence = createFixtureProviderEvidence(db, "test", fixture, () => new Date(clock()));
  const checks = PROVIDER_CERTIFICATION_CHECKS.map((name) => ({
    name, observedAt: at(-10_000), status: "passed" as const, evidence: { secret: "synthetic-redaction-marker" },
  }));

  let targetId = "";
  let generation = 0;
  /** Publish and certify a new revision of the scenario target. */
  async function publishRevision(version: string, certify: { expiresAt?: string } = {}) {
    const draft = await registry.saveDraft(admin, {
      manifest: manifest(version), source: "direct", reason: "configuration", expectedGeneration: generation,
    });
    const revision = await registry.publish(admin, {
      targetId: draft.targetId, expectedDigest: draft.digest!, expectedGeneration: draft.generation, reason: "configuration",
    });
    targetId = draft.targetId;
    generation = (await db.queryOne<{ generation: number }>(
      "SELECT generation FROM neo_provider_targets WHERE id = $1", [targetId]))!.generation;
    for (const operation of ["calendar_read", "reminder_create"] as const) {
      await evidence.record({
        targetId, revisionId: revision.revisionId, operation, checks,
        observedAt: at(-10_000), expiresAt: certify.expiresAt ?? at(3_600_000),
      });
    }
    return revision.revisionId;
  }

  async function setStop(stopped: boolean) {
    const env = await db.queryOne<{ selection_generation: number }>(
      "SELECT selection_generation FROM neo_provider_lifecycle_environments WHERE environment = 'test'");
    await lifecycle.setAdmissionStop(admin, {
      stopped, expectedGeneration: env!.selection_generation, reason: stopped ? "incident" : "reviewed_release",
    });
  }

  async function transition(input: Omit<Parameters<typeof lifecycle.transition>[1], "targetId" | "expectedGeneration">) {
    const target = await db.queryOne<{ generation: number }>(
      "SELECT lifecycle_generation AS generation FROM neo_provider_targets WHERE id = $1", [targetId]);
    return await lifecycle.transition(admin, { targetId, expectedGeneration: target!.generation, ...input });
  }

  const revisionId = await publishRevision("1");
  await evidence.health(targetId, { ready: true, observedAt: at(-10_000), expiresAt: at(3_600_000) });
  await setStop(false);
  await transition({ action: "activate", reason: "reviewed_release", revisionId });

  async function workspace(owner: { userId: string } = admin) {
    const created = await createNeoWorkspace(db, {
      actorUserId: owner.userId, name: `Scenario ${label} ${randomUUID().slice(0, 8)}`, countryCode: "NG", environment: "test",
    });
    await grantFixtureAuthority(db, { workspaceId: created.id, actorUserId: owner.userId, authority: "execute" });
    await grantFixtureAuthority(db, { workspaceId: created.id, actorUserId: owner.userId, authority: "recover" });
    return created.id;
  }
  const workspaceId = await workspace();

  /** A workspace with no audit history: the only kind the schema permits hard-deleting (audit rows restrict it). */
  async function deletableWorkspace() {
    const id = randomUUID();
    await db.execute(`INSERT INTO neo_workspaces
      (id, owner_user_id, name, slug, status, country_code, timezone, locale, currency, environment, created_at, updated_at)
      SELECT $1, owner_user_id, name, $1, status, country_code, timezone, locale, currency, environment, created_at, updated_at
      FROM neo_workspaces WHERE id = $2`, [id, workspaceId]);
    await grantFixtureAuthority(db, { workspaceId: id, actorUserId: admin.userId, authority: "execute" });
    await grantFixtureAuthority(db, { workspaceId: id, actorUserId: admin.userId, authority: "recover" });
    return id;
  }

  function runtime(overrides: Partial<ManagedReminderDependencies> = {}) {
    return createManagedReminderRuntime(db, { environment: "test", fixture, clock, ...overrides });
  }

  let keys = 0;
  function scope(input: { actorUserId?: string; workspaceId?: string } = {}) {
    keys += 1;
    return {
      actorUserId: input.actorUserId ?? admin.userId, workspaceId: input.workspaceId ?? workspaceId, targetId,
      subjectId: `subject-${label}-${keys}`, sessionId: `session-${keys}`, purpose: "synthetic-purpose",
      revision: "1", idempotencyKey: `reminder-${label}-${keys}`,
    };
  }

  const reminder = () => ({ title: "Synthetic reminder", dueAt: at(7_200_000) });

  async function review(run = runtime(), reminderScope = scope()) {
    const reviewed = await run.reviewReminder(reminderScope, reminder(),
      { summary: "Synthetic reminder review", expiresAt: at(offset + 600_000) });
    return { run, scope: reminderScope, reviewed: reviewed as { status: string; id: string; token: string; code?: string; denial?: string } };
  }

  async function confirm(pending: Awaited<ReturnType<typeof review>>) {
    return await pending.run.confirmReminder(pending.scope, reminder(), {
      id: pending.reviewed.id, token: pending.reviewed.token, eventId: `event-${pending.scope.idempotencyKey}`,
    }) as { status: string; commandId?: string; code?: string; denial?: string };
  }

  async function queue(run = runtime(), reminderScope = scope()) {
    const pending = await review(run, reminderScope);
    if (pending.reviewed.status !== "review") throw new Error(`Review refused: ${JSON.stringify(pending.reviewed)}`);
    const queued = await confirm(pending);
    if (queued.status !== "queued") throw new Error(`Confirmation refused: ${JSON.stringify(queued)}`);
    return { ...pending, commandId: queued.commandId! };
  }

  /** One worker pass through the real queue with the managed claim filter. */
  async function workOnce(run = runtime(), workerId = "scenario-worker") {
    return await runDurableWorkerOnce(db, { inbox: () => undefined, outbox: (command) => run.dispatchReminder(command) }, {
      workerId, now: clock(), clock, managedOutbox: managedOutboxClaimFilter(db, "test", fixture),
    });
  }

  /** Retire commands an earlier case left claimable, so the next worker pass claims the case under test. */
  async function settleLeftovers() {
    await db.execute(`UPDATE outbox_commands SET status = 'dead_letter', lease_owner = NULL, lease_expires_at = NULL
      WHERE status IN ('pending', 'retry', 'processing')`);
  }

  async function attempts(where: { workspaceId?: string } = {}) {
    const row = await db.queryOne<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM neo_provider_fixture_attempts ${where.workspaceId ? "WHERE workspace_id = $1" : ""}`,
      where.workspaceId ? [where.workspaceId] : []);
    return Number(row!.count);
  }

  /** Start once and lose the acknowledgement: one ledger row, a marked attempt in reconciliation, no reference. */
  async function lostAcknowledgement(input: { workspaceId?: string; actorUserId?: string } = {}) {
    await settleLeftovers();
    const run = runtime({ pause: async (point) => { if (point === "after_start") throw new Error("acknowledgement lost"); } });
    const queued = await queue(run, scope(input));
    await workOnce(run);
    return queued;
  }

  /** The fixture's own receipt for the committed start of one command. */
  async function receiptFor(commandId: string): Promise<FixtureReminderReceipt> {
    const command = await getOutboxCommand(db, commandId);
    const marker = durableOutboxDispatchMarker(command)!;
    const row = await db.queryOne<{ attemptId: string }>(
      `SELECT attempt_id AS "attemptId" FROM neo_provider_fixture_attempts WHERE original_attempt = $1`, [marker.attempt]);
    return {
      attemptId: row!.attemptId, workspaceId: command.tenantId, targetId: command.provider,
      revisionId: command.registryRevisionId!, operationKey: "reminder_create",
      revocationFence: command.registryRevocationFence!, originalAttempt: marker.attempt,
      connectionGeneration: (command.payload as { connectionGeneration: number }).connectionGeneration, observedAt: clock(),
    };
  }

  /** The real HTTP composition for the web role, with the isolated fixture injected. */
  async function serve() {
    const env = readEnv({
      APP_ENV: "test", APP_URL: "http://127.0.0.1", DATABASE_URL: testPostgresDatabaseUrl(),
      AUTH_SESSION_SECRET: SCENARIO_SECRET, PROCESS_ROLE: "web", NEO_PROVIDER_LIFECYCLE_FIXTURE_ENABLED: "true",
    });
    const server = createAppServer({ db, env, providerLifecycleFixture: fixture, fixtureClock: clock });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No loopback port.");
    const url = `http://127.0.0.1:${address.port}/internal/provider-lifecycle-fixture`;

    async function post(path: string, body: Record<string, unknown>, as: { cookie: string; sessionId: string } | null = admin) {
      const csrfToken = as
        ? `${as.sessionId}.${createHmac("sha256", SCENARIO_SECRET).update(`csrf:${as.sessionId}`).digest("base64url")}` : "";
      const response = await fetch(`${url}${path}`, {
        method: "POST", headers: { ...(as ? { cookie: as.cookie } : {}), "content-type": "application/json" },
        body: JSON.stringify({ csrfToken, ...body }),
      });
      return { status: response.status, data: await response.json() as { ok: boolean; error?: string; result?: Record<string, string> } };
    }

    async function deliver(raw: Buffer, headers: { signature?: string; timestamp?: string }) {
      const response = await fetch(`${url}/reminder/receipt`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(headers.signature ? { "x-signature": headers.signature } : {}),
          ...(headers.timestamp ? { "x-timestamp": headers.timestamp } : {}),
        },
        body: raw,
      });
      return { status: response.status, data: await response.json() as { ok: boolean; error?: string; result?: Record<string, string> } };
    }

    return {
      post, deliver,
      close: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }),
    };
  }

  return {
    signer, receiptPrivateKeyPem, lostAcknowledgement, receiptFor, serve, settleLeftovers,
    db, schema, admin, operator, clock, at, fixture, registry, lifecycle, evidence, checks, manifest, publishRevision,
    revisionId, get targetId() { return targetId; }, workspaceId, workspace, deletableWorkspace, runtime, scope, reminder, review, confirm, queue,
    workOnce, attempts, setStop, transition,
    command: (commandId: string) => getOutboxCommand(db, commandId),
    advance(ms: number) { offset += ms; },
    get offset() { return offset; },
    close: () => db.close(),
  };
}
