import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../src/commerce/admin-auth";
import { createUser } from "../src/commerce/commerce";
import type { ProviderManifest } from "../src/neo-core/provider-manifest";
import { createProviderLifecycle, createProviderRegistry } from "../src/neo-core/provider-registry";
import { fixtureProviderRegistryRules, PROVIDER_LIFECYCLE_FIXTURE } from "../src/neo-core/provider-registry-rules";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { createFixtureProviderEvidence, PROVIDER_CERTIFICATION_CHECKS } from "../src/shared/provider-certification";
import { countFixtureAttempts, ensureProviderLifecycleFixtureAttempts, grantFixtureAuthority } from "./support/provider-lifecycle-fixture";

const registration = PROVIDER_LIFECYCLE_FIXTURE;
const secret = "provider-lifecycle-harness-secret";
const BASE = Date.now();
const iso = (offset: number) => new Date(BASE + offset).toISOString();
const assertTime = { observedAt: iso(-10_000), expiresAt: iso(600_000) };
const checks = PROVIDER_CERTIFICATION_CHECKS.map((name) => ({
  name, observedAt: assertTime.observedAt, status: "passed" as const, evidence: { secret: "synthetic-redaction-marker" },
}));
const clockIso = iso(0);

const manifest: ProviderManifest = {
  schemaVersion: "neo-provider-manifest-v1", sourceVersion: "1", providerKey: "neo-fixture", targetKey: "harness",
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
const harnessSchema = `neo_test_0501_harness_${randomUUID().replaceAll("-", "")}`;
const children: ChildProcess[] = [];

before(async () => {
  db = openDatabase(testPostgresDatabaseUrl(), { schema: harnessSchema, dropSchemaOnClose: true });
  await runMigrations(db);
  await ensureProviderLifecycleFixtureAttempts(db);
  admin = await operator(db, "+2348050001101");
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
  const workspace = await createNeoWorkspace(db, { actorUserId: admin.userId, name: "Harness workspace", countryCode: "NG", environment: "test" });
  workspaceId = workspace.id;
  await grantFixtureAuthority(db, { workspaceId, actorUserId: admin.userId, authority: "execute" });
});

after(async () => {
  for (const child of children) child.kill("SIGTERM");
  await new Promise((done) => setTimeout(done, 250));
  await db?.close();
});

function launch(role: "web" | "worker"): ChildProcess & { ready: Promise<number | undefined> } {
  const child = spawn(process.execPath, ["--import", "tsx", "test/support/provider-lifecycle-process.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_URL: testPostgresDatabaseUrl(),
      NEO_TEST_POSTGRES_SCHEMA: harnessSchema,
      AUTH_SESSION_SECRET: secret,
      PROCESS_ROLE: role,
      NEO_FIXTURE_CLOCK_ISO: clockIso,
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.push(child);
  const ready = new Promise<number | undefined>((resolve) => {
    let buffer = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      const line = buffer.split("\n")[0];
      if (line.startsWith("WEB_READY")) resolve(Number.parseInt(line.split(" ")[1], 10));
      if (line.startsWith("WORKER_READY")) resolve(undefined);
    });
  });
  return Object.assign(child, { ready });
}

test("three-process harness dispatches one pinned reminder through the web and worker composition", async () => {
  const web = launch("web");
  const port = await web.ready;
  assert.ok(port, "the web process must report its loopback port");
  await launch("worker").ready;
  await launch("worker").ready;

  const scope = {
    workspaceId, targetId, subjectId: "synthetic-harness-subject", sessionId: admin.sessionId,
    purpose: "synthetic-purpose", revision: "1", idempotencyKey: "harness-reminder-1", csrfToken: csrfToken(admin.sessionId),
  };
  const post = async (path: string, body: Record<string, unknown>) => {
    const response = await fetch(`http://127.0.0.1:${port}/internal/provider-lifecycle-fixture${path}`, {
      method: "POST", headers: { cookie: admin.cookie, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    return await response.json() as Record<string, unknown>;
  };
  const review = await post("/reminder/review", {
    ...scope, input: { title: "Harness reminder", dueAt: iso(600_000) }, summary: "Harness review", expiresAt: iso(600_000),
  });
  assert.equal((review.result as { status: string }).status, "review");
  const approval = review.result as { id: string; token: string };
  const confirm = await post("/reminder/confirm", {
    ...scope, input: { title: "Harness reminder", dueAt: iso(600_000) },
    approval: { id: approval.id, token: approval.token, eventId: "harness-event" },
  });
  assert.equal((confirm.result as { status: string }).status, "queued");

  // One of the two independent workers claims and dispatches the pinned, marked reminder. The ledger row commits
  // before the worker settles the queue row, so wait for the settlement rather than for the start.
  const readCommand = async () => await db.queryOne<{ status: string; registry_revision_id: string | null }>(
    "SELECT status, registry_revision_id FROM outbox_commands WHERE idempotency_key = $1",
    [JSON.stringify([workspaceId, "neo-workspace", "harness-reminder-1"])]);
  const deadline = Date.now() + 20_000;
  let command = await readCommand();
  while (Date.now() < deadline && !["completed", "reconciling", "dead_letter"].includes(command?.status ?? "")) {
    await new Promise((done) => setTimeout(done, 100));
    command = await readCommand();
  }
  assert.equal(await countFixtureAttempts(db), 1, "exactly one worker must start the synthetic reminder");
  assert.ok(command, "the pinned reminder command must be persisted");
  assert.equal(command.registry_revision_id, revisionId);
  assert.equal(command.status, "completed");
});
