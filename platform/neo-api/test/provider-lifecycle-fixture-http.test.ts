import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { after, before, test } from "node:test";

import { adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../src/commerce/admin-auth";
import { createUser } from "../src/commerce/commerce";
import { createAppServer } from "../src/entry/dev-server";
import type { ProviderManifest } from "../src/neo-core/provider-manifest";
import { createProviderLifecycle, createProviderRegistry } from "../src/neo-core/provider-registry";
import { fixtureProviderRegistryRules, PROVIDER_LIFECYCLE_FIXTURE } from "../src/neo-core/provider-registry-rules";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { readEnv } from "../src/shared/env";
import { createFixtureProviderEvidence, PROVIDER_CERTIFICATION_CHECKS } from "../src/shared/provider-certification";
import { countFixtureAttempts, ensureProviderLifecycleFixtureAttempts, grantFixtureAuthority } from "./support/provider-lifecycle-fixture";

const registration = PROVIDER_LIFECYCLE_FIXTURE;
const secret = "provider-lifecycle-fixture-http-secret";
const BASE = Date.now();
const iso = (offset: number) => new Date(BASE + offset).toISOString();
const assertTime = { observedAt: iso(-10_000), expiresAt: iso(600_000) };
const checks = PROVIDER_CERTIFICATION_CHECKS.map((name) => ({
  name, observedAt: assertTime.observedAt, status: "passed" as const, evidence: { secret: "synthetic-redaction-marker" },
}));

const manifest: ProviderManifest = {
  schemaVersion: "neo-provider-manifest-v1", sourceVersion: "1", providerKey: "neo-fixture", targetKey: "fixture-http",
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

function csrfToken(sessionId: string): string {
  return `${sessionId}.${createHmac("sha256", secret).update(`csrf:${sessionId}`).digest("base64url")}`;
}

let db: AppDatabase;
let admin: Awaited<ReturnType<typeof operator>>;
let targetId: string;
let revisionId: string;
let workspaceId: string;
let server: ReturnType<typeof createAppServer>;
let base: string;

before(async () => {
  db = openTestDatabase();
  await runMigrations(db);
  await ensureProviderLifecycleFixtureAttempts(db);
  admin = await operator(db, "+2348050001001");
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
  await lifecycle.transition(admin, { targetId, expectedGeneration: 0, action: "activate", reason: "reviewed_release", revisionId });
  const workspace = await createNeoWorkspace(db, { actorUserId: admin.userId, name: "Fixture HTTP workspace", countryCode: "NG", environment: "test" });
  workspaceId = workspace.id;
  await grantFixtureAuthority(db, { workspaceId, actorUserId: admin.userId, authority: "execute" });
  await grantFixtureAuthority(db, { workspaceId, actorUserId: admin.userId, authority: "recover" });

  const serverEnv = readEnv({
    APP_ENV: "test", APP_URL: "http://127.0.0.1", DATABASE_URL: testPostgresDatabaseUrl(),
    AUTH_SESSION_SECRET: secret, PROCESS_ROLE: "web", NEO_PROVIDER_LIFECYCLE_FIXTURE_ENABLED: "true",
  });
  server = createAppServer({ db, env: serverEnv, providerLifecycleFixture: { isolatedDatabase: db, enabled: true } });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  base = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  if (server) await new Promise<void>((done) => server.close(() => done()));
  await db?.close();
});

async function fixturePost(path: string, body: Record<string, unknown>, cookie: string | null = admin.cookie) {
  const response = await fetch(`${base}/internal/provider-lifecycle-fixture${path}`, {
    method: "POST",
    headers: { ...(cookie ? { cookie } : {}), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json() as Record<string, unknown>;
  return { status: response.status, data };
}

const scope = (idempotencyKey: string) => ({
  workspaceId, targetId, subjectId: "synthetic-http-subject", sessionId: admin.sessionId,
  purpose: "synthetic-purpose", revision: "1", idempotencyKey, csrfToken: csrfToken(admin.sessionId),
});

test("fixture HTTP handlers resolve session and CSRF and run the calendar read plus reminder review/confirm", async () => {
  const baseAttempts = await countFixtureAttempts(db);

  const missing = await fixturePost("/calendar/read", { ...scope("http-read"), calendarId: "synthetic-calendar" }, null);
  assert.equal(missing.status, 403);

  const read = await fixturePost("/calendar/read", { ...scope("http-read"), calendarId: "synthetic-calendar" });
  assert.equal(read.status, 200);
  assert.equal(read.data.status, "read");
  assert.equal(await countFixtureAttempts(db), baseAttempts + 1);

  const review = await fixturePost("/reminder/review", {
    ...scope("http-reminder"), input: { title: "HTTP reminder", dueAt: iso(600_000) },
    summary: "HTTP reminder review", expiresAt: iso(600_000),
  });
  assert.equal(review.status, 200);
  assert.equal((review.data.result as { status: string }).status, "review");

  const confirm = await fixturePost("/reminder/confirm", {
    ...scope("http-reminder"), input: { title: "HTTP reminder", dueAt: iso(600_000) },
    approval: { id: (review.data.result as { id: string; token: string }).id, token: (review.data.result as { id: string; token: string }).token, eventId: "http-event" },
  });
  assert.equal(confirm.status, 200);
  assert.equal((confirm.data.result as { status: string }).status, "queued");
});

test("fixture HTTP handlers refuse an invalid CSRF token", async () => {
  const response = await fixturePost("/calendar/read", {
    ...scope("http-read-csrf"), calendarId: "synthetic-calendar", csrfToken: "bad-token",
  });
  assert.equal(response.status, 403);
});
