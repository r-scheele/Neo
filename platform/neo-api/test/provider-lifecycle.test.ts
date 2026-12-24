import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout } from "node:timers/promises";

import { adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../src/commerce/admin-auth";
import { createUser } from "../src/commerce/commerce";
import { createAppServer } from "../src/entry/dev-server";
import type { ProviderManifest } from "../src/neo-core/provider-manifest";
import { checkManagedStartAuthority, createProviderLifecycle, createProviderRegistry, createProviderSelectionResolver, executeManagedFixtureRead, runManagedStartGuard } from "../src/neo-core/provider-registry";
import { fixtureProviderRegistryRules, PROVIDER_LIFECYCLE_FIXTURE } from "../src/neo-core/provider-registry-rules";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { enqueueOutboxCommand, getOutboxCommand, NEO_PROVIDER_CAPABILITY } from "../src/shared/durable-queue";
import { readEnv } from "../src/shared/env";
import {
  createDomainConfirmation, defineDomainConfirmationRegistration, getDomainConfirmation,
} from "../src/shared/platform/domain-confirmation";
import {
  createFixtureProviderEvidence, PROVIDER_CERTIFICATION_CHECKS, type ProviderCertificationCheck,
} from "../src/shared/provider-certification";
import {
  countFixtureAttempts, ensureProviderLifecycleFixtureAttempts, recordFixtureAttemptStart,
} from "./support/provider-lifecycle-fixture";

const registration = PROVIDER_LIFECYCLE_FIXTURE;
const now = Date.now();
const iso = (offset: number) => new Date(now + offset).toISOString();
const assertTime = { observedAt: iso(-10_000), expiresAt: iso(600_000) };
const checks = PROVIDER_CERTIFICATION_CHECKS.map((name) => ({
  name, observedAt: assertTime.observedAt, status: "passed" as const, evidence: { secret: "synthetic-redaction-marker" },
}));
const secret = "provider-lifecycle-fixture-session-secret";
const manifest: ProviderManifest = {
  schemaVersion: "neo-provider-manifest-v1", sourceVersion: "1", providerKey: "neo-fixture", targetKey: "test-fixture",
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
let server: ReturnType<typeof createAppServer>;
let url: string;
let csrf: string;
const trusted = () => ({ isolatedDatabase: db, enabled: true });

before(async () => {
  db = openTestDatabase();
  await runMigrations(db);
  const version = await db.queryOne<{ version: string }>("SELECT current_setting('server_version') AS version");
  console.log("Phase A PostgreSQL", version?.version);
  admin = await operator(db, "+2348050000701");
  const env = readEnv({
    APP_ENV: "test", APP_URL: "http://127.0.0.1", DATABASE_URL: testPostgresDatabaseUrl(),
    AUTH_SESSION_SECRET: secret, PROCESS_ROLE: "web", NEO_PROVIDER_LIFECYCLE_FIXTURE_ENABLED: "true",
  });
  server = createAppServer({ db, env, providerLifecycleFixture: trusted() });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  url = `http://127.0.0.1:${address.port}/admin/provider-registry`;
  csrf = (await request("", 200)).csrfToken;
  assert.equal(typeof csrf, "string");
});

after(async () => {
  if (server) await new Promise<void>((done) => server.close(() => done()));
  await db?.close();
});

type RegistryReply = Awaited<ReturnType<ReturnType<typeof createProviderLifecycle>["status"]>> & {
  csrfToken: string; error: string; reason: string; digest: string;
  history: { action: string; created_at: string; actor_id: string; before_snapshot: string; after_snapshot: string }[];
};

async function request(path: string, status: number | number[], body?: object, cookie: string | null = admin.cookie) {
  const response = await fetch(`${url}${path}`, {
    method: body ? "POST" : "GET",
    headers: { ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json();
  assert.ok((Array.isArray(status) ? status : [status]).includes(response.status), `${path}: ${response.status} ${JSON.stringify(data)}`);
  assert.equal(response.headers.get("cache-control"), "no-store");
  return data as RegistryReply;
}

async function publish(targetKey: string, generation = 0, patch: Partial<ProviderManifest> = {}) {
  const draft = await request("/draft", 200, {
    csrfToken: csrf, manifest: { ...manifest, targetKey, ...patch },
    source: "direct", reason: "configuration", expectedGeneration: generation,
  });
  const revision = await request(`/${draft.targetId}/publish`, 201, {
    csrfToken: csrf, reason: "configuration", expectedGeneration: draft.generation, expectedDigest: draft.digest,
  });
  assert.ok(revision.revisionId);
  return { targetId: draft.targetId, revisionId: revision.revisionId, generation: revision.generation };
}

function transition(targetId: string, action: string, expectedGeneration: number, extra: object = {}, status: number | number[] = 200, cookie?: string) {
  return request(`/${targetId}/transition`, status,
    { csrfToken: csrf, reason: "reviewed_release", action, expectedGeneration, ...extra }, cookie);
}

async function admission(stopped: boolean) {
  const env = await db.queryOne<{ selection_generation: number }>(
    "SELECT selection_generation FROM neo_provider_lifecycle_environments WHERE environment = 'test'");
  return await createProviderLifecycle(db, "test", trusted()).setAdmissionStop(admin, {
    stopped, expectedGeneration: env!.selection_generation, reason: "reviewed_release",
  });
}

async function readiness(targetId: string) {
  await createFixtureProviderEvidence(db, "test", trusted()).health(targetId, { ready: true, ...assertTime });
}

function certify(published: { targetId: string; revisionId: string }, operation: keyof typeof registration.operations = "calendar_read") {
  return createFixtureProviderEvidence(db, "test", trusted()).record({ ...published, operation, checks, ...assertTime });
}

test("185 applies to a fresh database and upgrades old publication, approvals and unpinned commands", async () => {
  const fresh = await db.query<{ environment: string; admission_stopped: boolean; selection_generation: number }>(
    "SELECT * FROM neo_provider_lifecycle_environments ORDER BY environment");
  assert.deepEqual(fresh, ["local", "production", "staging", "test"].map((environment) =>
    ({ environment, admission_stopped: true, selection_generation: 0 })));

  const old = openTestDatabase();
  const directory = await mkdtemp(join(tmpdir(), "neo-0501-before-185-"));
  try {
    const migrations = resolve("db/migrations");
    for (const name of (await readdir(migrations)).filter((name) => /^\d+.*\.sql$/.test(name) && name < "185")) {
      await symlink(join(migrations, name), join(directory, name));
    }
    await runMigrations(old, directory);
    const before = await old.query<{ id: string }>("SELECT id FROM schema_migrations ORDER BY id");
    const actor = await operator(old, "+2348050000710");
    const registry = createProviderRegistry(old, "test", fixtureProviderRegistryRules());
    const draft = await registry.saveDraft(actor, { manifest, source: "direct", reason: "configuration", expectedGeneration: 0 });
    const revision = await registry.publish(actor, {
      targetId: draft.targetId, expectedDigest: draft.digest!, expectedGeneration: draft.generation, reason: "configuration",
    });
    const command = (await enqueueOutboxCommand(old, {
      commandType: NEO_PROVIDER_CAPABILITY, aggregateType: "synthetic", aggregateId: "legacy",
      orderingSequence: 0, idempotencyKey: "legacy", provider: "synthetic-legacy-target", payload: { revision: "older-intent" },
    })).command;
    const codec = defineDomainConfirmationRegistration({
      schemaVersion: "neo-domain-confirmation-registration-v1", domain: "neo-workspace",
      actionContractVersion: "legacy-action-v1", codecs: { review: {
        payloadSchemaVersion: "legacy-review-v1", validate: (payload: { revision: string }) => assert.equal(payload.revision, "older-intent"),
      } },
    });
    const approval = (await createDomainConfirmation(old, codec, {
      tenantId: "legacy-workspace", actionType: "review", actorId: actor.userId, subjectId: "legacy-subject",
      sessionId: actor.sessionId, payload: { revision: "older-intent" }, displayedSummary: "Review synthetic change",
      expiresAt: assertTime.expiresAt, idempotencyKey: "legacy-approval",
    })).confirmation;

    await runMigrations(old);
    const after = await old.query<{ id: string }>("SELECT id FROM schema_migrations ORDER BY id");
    assert.deepEqual(after, [...before, { id: "185_neo_provider_lifecycle.sql" }]);
    assert.deepEqual(await registry.exportManifest(actor, draft.targetId, revision.revisionId), manifest);
    assert.deepEqual(await getOutboxCommand(old, command.id), command);
    assert.deepEqual(await getDomainConfirmation(old, codec, { tenantId: approval.tenantId, id: approval.id }), approval);
    assert.deepEqual(await old.queryOne(
      "SELECT registry_revision_id, registry_operation_key, registry_revocation_fence FROM outbox_commands WHERE id = $1", [command.id]),
    { registry_revision_id: null, registry_operation_key: null, registry_revocation_fence: null });
    await assert.rejects(() => old.execute("UPDATE outbox_commands SET registry_revision_id = $1 WHERE id = $2",
      [revision.revisionId, command.id]), { code: "23514" });
    await assert.rejects(() => old.execute(`UPDATE outbox_commands SET registry_revision_id = $1,
      registry_operation_key = 'calendar_read', registry_revocation_fence = 0 WHERE id = $2`,
    [revision.revisionId, command.id]), { code: "23503" });
    assert.equal((await old.execute(`UPDATE outbox_commands SET provider = $1, registry_revision_id = $2,
      registry_operation_key = 'calendar_read', registry_revocation_fence = 0 WHERE id = $3`,
    [draft.targetId, revision.revisionId, command.id])).changes, 1);
    const status = await createProviderLifecycle(old, "test").status(actor, draft.targetId);
    assert.deepEqual([status.state, status.generation, status.revisionId], ["inactive", 0, null]);
    console.log("Migration records", { before: before.length, after: after.length, preservedCommands: 1, preservedApprovals: 1, preservedRevisions: 1 });
  } finally {
    await old.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("actual admin HTTP enforces authority, CSRF, step-up, CAS and atomic transition audit", async () => {
  const v1 = await publish("http-transitions");
  const v2 = await publish("http-transitions", v1.generation, { sourceVersion: "2" });
  const path = `/${v1.targetId}`;
  assert.equal((await request(`${path}/status`, 403, undefined, null)).error, "forbidden");
  assert.equal((await request(`${path}/status`, 200)).state, "inactive");
  const activate = { revisionId: v1.revisionId };
  assert.equal((await transition(v1.targetId, "activate", 0, activate, 409)).reason, "revision_ineligible");
  await readiness(v1.targetId);
  await certify(v1);
  await certify(v2);
  assert.equal((await transition(v1.targetId, "activate", 0, activate, 409)).reason, "revision_ineligible");
  await admission(false);
  assert.equal((await transition(v1.targetId, "activate", 0, { ...activate, csrfToken: "synthetic-invalid-csrf" }, 403)).error, "csrf");

  const demoted = await operator(db, "+2348050000711");
  await db.execute("UPDATE users SET roles_json = '[\"ops_admin\"]' WHERE id = $1", [demoted.userId]);
  assert.equal((await transition(v1.targetId, "activate", 0, activate, 403, demoted.cookie)).error, "forbidden");

  const secondary = await operator(db, "+2348050000712");
  const secondaryCsrf = (await request("", 200, undefined, secondary.cookie)).csrfToken;
  for (const stepUpAt of ["", iso(-16 * 60_000)]) {
    await db.execute("UPDATE admin_sessions SET step_up_at = $2 WHERE id = $1", [secondary.sessionId, stepUpAt]);
    assert.equal((await transition(v1.targetId, "activate", 0, { ...activate, csrfToken: secondaryCsrf }, 403, secondary.cookie)).reason, "step_up_required");
  }
  await db.execute("UPDATE admin_sessions SET step_up_at = $2 WHERE id = $1", [secondary.sessionId, iso(-1000)]);
  const schema = (await db.queryOne<{ schema: string }>("SELECT current_schema() AS schema"))!.schema;
  const locker = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  try {
    let denied: ReturnType<typeof transition> | undefined;
    await locker.transaction(async (tx) => {
      await tx.queryOne("SELECT id FROM admin_sessions WHERE id = $1 FOR UPDATE", [secondary.sessionId]);
      denied = transition(v1.targetId, "activate", 0, { ...activate, csrfToken: secondaryCsrf }, 403, secondary.cookie);
      const deadline = Date.now() + 5000;
      while (true) {
        await tx.execute("SELECT pg_stat_clear_snapshot()");
        const waiting = await tx.queryOne(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock'
          AND pg_backend_pid() = ANY(pg_blocking_pids(pid)) AND query LIKE 'SELECT id FROM admin_sessions WHERE id%'`);
        if (waiting) break;
        assert.ok(Date.now() < deadline, "HTTP transition must wait on the session row before the write");
        await setTimeout(15);
      }
      await tx.execute("UPDATE admin_sessions SET revoked_at = $2 WHERE id = $1", [secondary.sessionId, iso(-1000)]);
    });
    assert.equal((await denied!).error, "forbidden");
  } finally {
    await locker.close();
  }

  const before = await request(`${path}/status`, 200);
  await db.execute(`CREATE FUNCTION synthetic_reject_lifecycle_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action = 'provider_registry.lifecycle_transition' THEN RAISE EXCEPTION 'synthetic-private-audit-failure'; END IF;
    RETURN NEW; END; $$;
    CREATE TRIGGER synthetic_reject_lifecycle_audit BEFORE INSERT ON audit_logs
      FOR EACH ROW EXECUTE FUNCTION synthetic_reject_lifecycle_audit();`);
  try {
    assert.deepEqual(await transition(v1.targetId, "activate", 0, activate, 500), { error: "provider_registry_unavailable" });
    assert.deepEqual(await request(`${path}/status`, 200), before);
  } finally {
    await db.execute("DROP TRIGGER synthetic_reject_lifecycle_audit ON audit_logs; DROP FUNCTION synthetic_reject_lifecycle_audit()");
  }

  assert.equal((await transition(v1.targetId, "activate", 0, activate)).revisionId, v1.revisionId);
  assert.equal((await transition(v1.targetId, "activate", 0, activate, 409)).reason, "stale_generation");
  const second = await transition(v1.targetId, "activate", 1, { revisionId: v2.revisionId });
  assert.equal(second.revisionId, v2.revisionId);
  const rollback = { revisionId: v1.revisionId, expectedSelectedRevisionId: v2.revisionId };
  assert.equal((await transition(v1.targetId, "rollback", 2, { ...rollback, expectedSelectedRevisionId: v1.revisionId }, 409)).reason, "stale_generation");
  assert.equal((await transition(v1.targetId, "suspend", 2)).allowContinuation, false);
  assert.equal((await transition(v1.targetId, "suspend", 3, { allowContinuation: true })).allowContinuation, true);
  assert.equal((await transition(v1.targetId, "disable_operation", 4, { operation: "reminder_create" })).generation, 5);
  const rolled = await transition(v1.targetId, "rollback", 5, rollback);
  assert.deepEqual([rolled.state, rolled.revisionId, rolled.allowContinuation], ["suspended", v1.revisionId, true]);
  assert.equal((await request(`${path}/status`, 200)).operations.find(({ operation }) => operation === "reminder_create")?.reason, "operation_denied");
  assert.equal((await transition(v1.targetId, "resume", 6, activate)).state, "active");
  await certify(v1, "reminder_create");
  assert.equal((await transition(v1.targetId, "enable_operation", 7, { ...activate, operation: "reminder_create" })).generation, 8);
  await admission(true);
  const revoked = await transition(v1.targetId, "revoke", 8);
  assert.deepEqual([revoked.state, revoked.fence], ["revoked", 1]);
  await admission(false);
  assert.equal((await transition(v1.targetId, "resume", 9, activate, 409)).reason, "revision_ineligible");
  await certify(v1);
  assert.equal((await transition(v1.targetId, "resume", 9, activate)).fence, 1);
  const retired = await transition(v1.targetId, "retire", 10);
  assert.deepEqual([retired.state, retired.revisionId, retired.fence], ["retired", null, 2]);
  assert.equal((await transition(v1.targetId, "resume", 11, activate, 409)).reason, "invalid_transition");
  const remove = await publish("remove-target");
  const competingRemovals = await Promise.all([
    transition(remove.targetId, "remove", 0, {}, [200, 409]),
    transition(remove.targetId, "remove", 0, {}, [200, 409]),
  ]);
  assert.equal(competingRemovals.filter((result) => result.state === "retired").length, 1);
  assert.equal(competingRemovals.filter((result) => result.reason === "stale_generation").length, 1);

  const { history } = await request(path, 200);
  const denials = history.filter(({ action }) => action === "provider_registry.lifecycle_denied");
  for (const code of ["operator_required", "csrf", "step_up_required", "stale_generation", "revision_ineligible", "invalid_transition"]) {
    assert.ok(denials.some(({ after_snapshot }) => JSON.parse(after_snapshot).code === code), code);
  }
  const transitions = history.filter(({ action }) => action === "provider_registry.lifecycle_transition");
  assert.equal(transitions.length, 11);
  assert.ok(transitions.every(({ created_at, actor_id, before_snapshot, after_snapshot }) =>
    Number.isFinite(Date.parse(created_at)) && actor_id === admin.userId
      && JSON.parse(after_snapshot).generation === JSON.parse(before_snapshot).generation + 1));
  assert.doesNotMatch(JSON.stringify({ history, status: await request(`${path}/status`, 200) }),
    /synthetic-private-audit|synthetic-redaction|credential_binding|callback_binding|neo-provider-fixture.invalid/);
  console.log("Registry HTTP audit", { committedTransitions: transitions.length + 1, primaryTargetDenials: denials.length, forcedRollbacks: 1 });
  console.log("Redacted transition timeline", JSON.stringify(transitions.map(({ created_at, after_snapshot }) =>
    ({ time: created_at, ...JSON.parse(after_snapshot) }))));
});

test("exact evidence and recorded health qualify only the reviewed registry operation", async () => {
  const selected = await publish("exact-evidence");
  const wrong = await publish("other-evidence-target");
  const otherRevision = await publish("exact-evidence", selected.generation, { sourceVersion: "2" });
  const nonNative = await publish("non-native", 0, { adapter: { kind: "declarative" } });
  const fixture = createFixtureProviderEvidence(db, "test", trusted());
  const status = async () => (await request(`/${selected.targetId}/status`, 200)).operations;
  const calendar = async () => {
    const entry = (await status()).find(({ operation }) => operation === "calendar_read");
    assert.ok(entry);
    return entry;
  };
  const activate = { revisionId: selected.revisionId };
  const operation = "calendar_read";
  const qualify = () => transition(selected.targetId, "activate", 0, activate, 409);
  const expired = { observedAt: iso(-80_000), expiresAt: iso(-50_000) };
  const observedChecks = (observedAt: string) => checks.map((check) => ({ ...check, observedAt }));
  const record = (times: typeof assertTime, outcomes: ProviderCertificationCheck[] = observedChecks(times.observedAt)) => fixture.record({
    ...selected, operation, ...times, checks: outcomes,
  });
  await readiness(selected.targetId);
  await readiness(nonNative.targetId);
  await assert.rejects(() => certify(nonNative), /scope is unavailable/);
  assert.equal((await transition(nonNative.targetId, "activate", 0, { revisionId: nonNative.revisionId }, 409)).reason, "revision_ineligible");
  await request("/validate", 400, {
    csrfToken: csrf, source: "direct", manifest: { ...manifest, operations: [{
      ...manifest.operations[0], capability: manifest.operations[1].capability, policyRef: manifest.operations[1].policyRef,
    }] },
  });
  await certify(wrong);
  await certify(otherRevision);
  await qualify();

  const otherId = (await db.queryOne<{ id: string }>(
    "SELECT id FROM neo_provider_operation_certifications WHERE revision_id = $1", [otherRevision.revisionId]))!.id;
  // Store synthetic near-misses directly so the exact reader has to reject each one independently.
  for (const [column, value] of Object.entries({
    revision_digest: "1".repeat(64), revocation_fence: 1, capability_id: "neo-workspace.other",
    capability_version: "neo-fixture-calendar-read-v2", operation_key: "reminder_create",
    destination: "https://other.invalid", adapter_version: "neo-fixture-provider-v2",
    credential_binding: "synthetic-credential-ref", callback_binding: "synthetic-callback-ref",
  })) {
    const bindingColumns = ["revision_digest", "revocation_fence", "capability_id", "capability_version", "operation_key",
      "destination", "adapter_version", "credential_binding", "callback_binding"];
    await db.execute(`INSERT INTO neo_provider_operation_certifications (target_id, revision_id, ${bindingColumns.join(", ")},
      status, checks, observed_at, expires_at)
      SELECT target_id, $2, ${bindingColumns.map((name) => name === column ? "$3" : name).join(", ")},
      status, checks, observed_at, expires_at FROM neo_provider_operation_certifications WHERE id = $1`,
    [otherId, selected.revisionId, value]);
    await qualify();
  }
  await assert.rejects(() => fixture.record({ ...selected, operation, checks: checks.slice(1), ...assertTime }), /missing required checks/);
  await record(expired);
  await qualify();
  await record({ ...assertTime, observedAt: iso(-7000) }, observedChecks(iso(-7000)).map((check, index) =>
    index === 0 ? { ...check, status: "failed" as const } : check));
  await qualify();
  const good = await record({ ...assertTime, observedAt: iso(-5000) });
  assert.equal((await transition(selected.targetId, "activate", 0, activate)).state, "active");
  assert.equal((await calendar()).eligible, true);
  const stored = await db.queryOne("SELECT checks FROM neo_provider_operation_certifications WHERE id = $1", [good]);
  assert.doesNotMatch(JSON.stringify(stored), /synthetic-redaction-marker/);
  await assert.rejects(() => db.execute("UPDATE neo_provider_operation_certifications SET status = 'failed' WHERE id = $1", [good]), { code: "55000" });
  assert.equal(await fixture.revoke(selected.targetId, good), true);
  assert.equal(await fixture.revoke(selected.targetId, good), false);
  await assert.rejects(() => record({ ...assertTime, observedAt: iso(-5000) }), { code: "23505" });
  assert.equal((await calendar()).reason, "certification_revoked");
  await record({ ...assertTime, observedAt: iso(-3000), expiresAt: iso(-1000) });
  assert.equal((await calendar()).reason, "certification_expired");
  await record({ ...assertTime, observedAt: iso(-2000) }, observedChecks(iso(-2000)).map((check, index) =>
    index === 0 ? { ...check, status: "failed" as const } : check));
  assert.equal((await calendar()).reason, "certification_failed");
  await record({ ...assertTime, observedAt: iso(-1500) });
  await fixture.health(selected.targetId, { ready: true, observedAt: iso(-6000), expiresAt: iso(-2000) });
  assert.equal((await calendar()).reason, "health_unavailable");
  await fixture.health(selected.targetId, { ready: true, observedAt: iso(-1000), expiresAt: assertTime.expiresAt });
  assert.equal((await calendar()).eligible, true);
  assert.equal((await status()).find((entry) => entry.operation === "reminder_create")?.reason, "certification_missing");
  assert.equal((await fixture.revoke(wrong.targetId, good).catch((error) => error.message)), "Fixture evidence scope is unavailable.");
  const disabled = await publish("disabled-operation", 0,
    { operations: manifest.operations.map((entry) => ({ ...entry, enabled: false })) });
  await readiness(disabled.targetId);
  await certify(disabled);
  await transition(disabled.targetId, "activate", 0, { revisionId: disabled.revisionId }, 409);
  console.log("Exact evidence", { rejectedBindingVariants: 9, rejectedForeignTargetAndRevision: 2, validOperations: 1 });
});

test("selection uses current workspace authority, gates, notifications, expiry and PostgreSQL polling", async () => {
  const candidate = await publish("selection-cache");
  const operation = "calendar_read";
  const workspace = await createNeoWorkspace(db, {
    actorUserId: admin.userId, name: "Synthetic workspace", countryCode: "NG", environment: "test",
  });
  await db.execute(`CREATE TABLE synthetic_selection_grants (
    workspace_id TEXT, actor_id TEXT, target_id TEXT, operation_key TEXT, active BOOLEAN NOT NULL)`);
  await db.execute("INSERT INTO synthetic_selection_grants VALUES ($1, $2, $3, $4, true)",
    [workspace.id, admin.userId, candidate.targetId, operation]);
  const scope = { actorUserId: admin.userId, workspaceId: workspace.id, targetId: candidate.targetId, operation };
  let milliseconds = now;
  const options = {
    fixture: trusted(), clock: () => new Date(milliseconds),
    authorizeGrant: async (connection: AppDatabase, input: typeof scope) => Boolean(await connection.queryOne(
      `SELECT 1 FROM synthetic_selection_grants WHERE workspace_id = $1 AND actor_id = $2
       AND target_id = $3 AND operation_key = $4 AND active`,
      [input.workspaceId, input.actorUserId, input.targetId, input.operation])),
  };
  const pollOnly = createProviderSelectionResolver(db, "test", options);
  const listening = createProviderSelectionResolver(db, "test", options);
  const stopListening = await listening.start();
  try {
    assert.equal(await pollOnly.select(scope), undefined);
    const evidence = createFixtureProviderEvidence(db, "test", trusted());
    await evidence.health(candidate.targetId, { ready: true, observedAt: assertTime.observedAt, expiresAt: iso(620_000) });
    await certify(candidate);
    await transition(candidate.targetId, "activate", 0, { revisionId: candidate.revisionId });
    assert.equal((await listening.select(scope))?.revisionId, candidate.revisionId);
    assert.equal(await pollOnly.select(scope), undefined);
    milliseconds += 30_000;
    const refreshed = await pollOnly.select(scope);
    assert.equal(refreshed?.revisionId, candidate.revisionId);
    const actual = await db.queryOne<{ selection_generation: number }>(
      "SELECT selection_generation FROM neo_provider_lifecycle_environments WHERE environment = 'test'");
    assert.equal(refreshed?.selectionGeneration, actual?.selection_generation);
    const restarted = createProviderSelectionResolver(db, "test", options);
    const stopRestarted = await restarted.start();
    try { assert.deepEqual(await restarted.select(scope), refreshed); }
    finally { await stopRestarted(); }

    assert.equal(await listening.select({ ...scope, operation: "unknown_read" }), undefined);
    const nonMember = await operator(db, "+2348050000713");
    assert.equal(await listening.select({ ...scope, actorUserId: nonMember.userId }), undefined);
    await db.execute("UPDATE synthetic_selection_grants SET active = false");
    assert.equal(await listening.select(scope), undefined);
    await db.execute("UPDATE synthetic_selection_grants SET active = true");
    for (const env of ["staging", "production"] as const) {
      assert.equal(await createProviderSelectionResolver(db, env, options).select(scope), undefined);
    }
    assert.equal(await createProviderSelectionResolver(db, "test", {
      ...options, fixture: { ...trusted(), enabled: false },
    }).select(scope), undefined);
    assert.equal(await createProviderSelectionResolver(db, "test", { ...options, fixture: undefined }).select(scope), undefined);

    await admission(true);
    assert.equal(await listening.select(scope), undefined);
    await admission(false);
    assert.ok(await listening.select(scope));
    await transition(candidate.targetId, "disable_operation", 1, { operation });
    const deadline = Date.now() + 5000;
    while (await listening.select(scope)) {
      assert.ok(Date.now() < deadline, "PostgreSQL notification must invalidate without advancing the fixture clock");
      await setTimeout(15);
    }
    assert.ok(await pollOnly.select(scope), "A missed notification can leave only a selection hint until the poll");
    milliseconds += 30_000;
    assert.equal(await pollOnly.select(scope), undefined);
    await transition(candidate.targetId, "enable_operation", 2, { revisionId: candidate.revisionId, operation });
    // The live clock passes evidence expiry before the cache's 30-second polling deadline.
    milliseconds = now + 590_000;
    const expiring = createProviderSelectionResolver(db, "test", options);
    assert.ok(await expiring.select(scope));
    milliseconds = now + 600_000;
    assert.equal(await expiring.select(scope), undefined);
    await evidence.record({ ...candidate, operation, checks, observedAt: iso(-1000), expiresAt: iso(700_000) });
    milliseconds = now + 610_000;
    const healthExpiring = createProviderSelectionResolver(db, "test", options);
    assert.ok(await healthExpiring.select(scope));
    milliseconds = now + 620_000;
    assert.equal(await healthExpiring.select(scope), undefined);
    console.log("Selection cache", { notificationBoundMs: 5000, pollMs: 30_000, evidenceAndHealthExpiryChecked: true, restartChecked: true });
  } finally {
    await stopListening();
  }
});

test("managed start authority re-reads lifecycle state and refuses revoked pins while permitting approved continuation", async () => {
  const candidate = await publish("start-authority");
  const workspace = await createNeoWorkspace(db, {
    actorUserId: admin.userId, name: "Start authority workspace", countryCode: "NG", environment: "test",
  });
  await db.execute(`CREATE TABLE synthetic_start_grants (
    workspace_id TEXT, target_id TEXT, operation_key TEXT, active BOOLEAN NOT NULL)`);
  for (const operation of ["calendar_read", "reminder_create"]) {
    await db.execute("INSERT INTO synthetic_start_grants VALUES ($1, $2, $3, true)",
      [workspace.id, candidate.targetId, operation]);
  }
  let grantActive = true;
  const run = (processEnabled: boolean, operation: "calendar_read" | "reminder_create", continuation = false) =>
    db.transaction((tx) => checkManagedStartAuthority(tx, "test", {
      processEnabled, now: iso(0), continuation,
      authority: { targetId: candidate.targetId, revisionId: candidate.revisionId, operation, fence: 0 },
      lockAuthority: async (connection) => grantActive && Boolean(await connection.queryOne(
        `SELECT 1 FROM synthetic_start_grants WHERE workspace_id = $1 AND target_id = $2 AND operation_key = $3 AND active`,
        [workspace.id, candidate.targetId, operation],
      )),
    }));
  const evidence = createFixtureProviderEvidence(db, "test", trusted());
  await evidence.health(candidate.targetId, { ready: true, ...assertTime });
  await certify(candidate, "calendar_read");
  await certify(candidate, "reminder_create");
  await transition(candidate.targetId, "activate", 0, { revisionId: candidate.revisionId });
  assert.equal((await run(true, "calendar_read")).permitted, true);
  assert.deepEqual(await run(false, "calendar_read"), { permitted: false, denial: "fixture_unavailable" });
  grantActive = false;
  assert.deepEqual(await run(true, "calendar_read"), { permitted: false, denial: "grant_denied" });
  grantActive = true;
  await transition(candidate.targetId, "disable_operation", 1, { operation: "calendar_read" });
  assert.deepEqual(await run(true, "calendar_read"), { permitted: false, denial: "operation_not_eligible" });
  await transition(candidate.targetId, "enable_operation", 2, { revisionId: candidate.revisionId, operation: "calendar_read" });
  await admission(true);
  assert.deepEqual(await run(true, "calendar_read"), { permitted: false, denial: "admission_stopped" });
  await admission(false);
  await transition(candidate.targetId, "suspend", 3, { allowContinuation: true });
  assert.deepEqual(await run(true, "reminder_create", false), { permitted: false, denial: "target_not_startable" });
  assert.equal((await run(true, "reminder_create", true)).permitted, true);
  assert.deepEqual(await run(true, "calendar_read", true), { permitted: false, denial: "target_not_startable" });
  await transition(candidate.targetId, "resume", 4, { revisionId: candidate.revisionId });
  await transition(candidate.targetId, "revoke", 5);
  assert.deepEqual(await run(true, "calendar_read"), { permitted: false, denial: "target_not_startable" });
  await certify(candidate, "calendar_read");
  await certify(candidate, "reminder_create");
  await transition(candidate.targetId, "resume", 6, { revisionId: candidate.revisionId });
  assert.deepEqual(await run(true, "calendar_read"), { permitted: false, denial: "fence_changed" });
});

test("managed start guard commits one synthetic attempt or zero on refusal, rollback or deadline expiry", async () => {
  const candidate = await publish("start-guard");
  const workspace = await createNeoWorkspace(db, {
    actorUserId: admin.userId, name: "Start guard workspace", countryCode: "NG", environment: "test",
  });
  await ensureProviderLifecycleFixtureAttempts(db);
  const evidence = createFixtureProviderEvidence(db, "test", trusted());
  await evidence.health(candidate.targetId, { ready: true, ...assertTime });
  await certify(candidate, "calendar_read");
  await transition(candidate.targetId, "activate", 0, { revisionId: candidate.revisionId });
  const authority = {
    targetId: candidate.targetId, revisionId: candidate.revisionId, operation: "calendar_read" as const, fence: 0,
  };
  let attemptSequence = 0;
  const insertAttempt = (tx: AppDatabase, attempt: { attemptId: string }, originalAttempt: string) => recordFixtureAttemptStart(tx, {
    attemptId: attempt.attemptId, workspaceId: workspace.id, targetId: candidate.targetId,
    revisionId: candidate.revisionId, operationKey: "calendar_read", revocationFence: 0, originalAttempt,
  });
  const run = (options: {
    processEnabled?: boolean; deadline?: string; clock?: () => string; lockAllowed?: boolean;
    start?: (tx: AppDatabase, attempt: { attemptId: string; now: string; deadline: string }) => Promise<void>;
  } = {}) => runManagedStartGuard(db, "test", {
    processEnabled: options.processEnabled ?? true, authority, now: iso(0),
    deadline: options.deadline ?? iso(30_000), clock: options.clock ?? (() => iso(0)),
    lockAuthority: async () => options.lockAllowed ?? true,
    start: options.start ?? ((tx, attempt) => insertAttempt(tx, attempt, `read-${++attemptSequence}`)),
  });
  const first = await run();
  assert.equal(first.started, true);
  assert.equal(await countFixtureAttempts(db), 1);
  await assert.rejects(() => run({
    start: async (tx, attempt) => {
      await insertAttempt(tx, attempt, "forced-rollback");
      throw new Error("forced rollback");
    },
  }), /forced rollback/);
  assert.equal(await countFixtureAttempts(db), 1);
  // A lease that runs out while the start is being written must roll the start back.
  let at = iso(0);
  assert.deepEqual(await runManagedStartGuard(db, "test", {
    processEnabled: true, authority, now: iso(0), deadline: iso(30_000), clock: () => at,
    lockAuthority: async () => true, verifyCommand: async () => iso(10_000),
    start: async (tx, attempt) => {
      await insertAttempt(tx, attempt, "lease-expired-during-insert");
      at = iso(10_000);
    },
  }), { started: false, denial: "command_changed" });
  assert.equal(await countFixtureAttempts(db), 1);
  await admission(true);
  assert.deepEqual(await run(), { started: false, denial: "admission_stopped" });
  await admission(false);
  assert.deepEqual(await run({ processEnabled: false }), { started: false, denial: "fixture_unavailable" });
  assert.deepEqual(await run({ lockAllowed: false }), { started: false, denial: "grant_denied" });
  assert.deepEqual(await run({ clock: () => iso(60_000) }), { started: false, denial: "deadline_exceeded" });
  assert.equal(await countFixtureAttempts(db), 1);
  await transition(candidate.targetId, "disable_operation", 1, { operation: "calendar_read" });
  assert.deepEqual(await run(), { started: false, denial: "operation_not_eligible" });
  assert.equal(await countFixtureAttempts(db), 1);
  await transition(candidate.targetId, "enable_operation", 2, { revisionId: candidate.revisionId, operation: "calendar_read" });
  await transition(candidate.targetId, "revoke", 3);
  assert.deepEqual(await run(), { started: false, denial: "target_not_startable" });
  assert.equal(await countFixtureAttempts(db), 1);
});

test("managed direct read resolves selection, commits one attempt and refuses when selection is unavailable", async () => {
  const candidate = await publish("managed-read");
  const workspace = await createNeoWorkspace(db, {
    actorUserId: admin.userId, name: "Managed read workspace", countryCode: "NG", environment: "test",
  });
  await ensureProviderLifecycleFixtureAttempts(db);
  const evidence = createFixtureProviderEvidence(db, "test", trusted());
  await evidence.health(candidate.targetId, { ready: true, ...assertTime });
  await certify(candidate, "calendar_read");
  await transition(candidate.targetId, "activate", 0, { revisionId: candidate.revisionId });
  const baseAttempts = await countFixtureAttempts(db);
  const read = (options: { calendarId?: string; fixture?: ReturnType<typeof trusted> } = {}) =>
    executeManagedFixtureRead({
      db, environment: "test", fixture: "fixture" in options ? options.fixture : trusted(),
      clock: () => iso(0), workspaceId: workspace.id, actorUserId: admin.userId,
      targetId: candidate.targetId, calendarId: options.calendarId ?? "synthetic-calendar",
      authorizeGrant: async () => true, lockAuthority: async () => true,
      startAttempt: (tx, attempt, pin) => recordFixtureAttemptStart(tx, {
        attemptId: attempt.attemptId, workspaceId: workspace.id, targetId: pin.targetId,
        revisionId: pin.revisionId, operationKey: pin.operation, revocationFence: pin.fence,
        originalAttempt: `managed-read-${attempt.attemptId}`,
      }),
    });
  const result = await read();
  if (result.status !== "read") throw new Error(`expected read, got ${JSON.stringify(result)}`);
  assert.match(result.output.eventIds[0], /^fixture-synthetic-calendar-/);
  assert.equal(await countFixtureAttempts(db), baseAttempts + 1);
  assert.deepEqual(await read({ calendarId: "bad id!" }), { status: "refused", denial: "invalid" });
  assert.deepEqual(await read({ fixture: undefined }), { status: "refused", denial: "selection_unavailable" });
  await admission(true);
  assert.deepEqual(await read(), { status: "refused", denial: "selection_unavailable" });
  await admission(false);
  await transition(candidate.targetId, "disable_operation", 1, { operation: "calendar_read" });
  assert.deepEqual(await read(), { status: "refused", denial: "selection_unavailable" });
  assert.equal(await countFixtureAttempts(db), baseAttempts + 1);
});
