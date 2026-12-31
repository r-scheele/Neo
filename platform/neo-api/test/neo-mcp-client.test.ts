import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import dns from "node:dns/promises";
import https from "node:https";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve as absolute } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";

import { createUser } from "../src/commerce/commerce";
import { createNeoExternalConnections, NEO_EXTERNAL_CONTRACT } from "../src/neo-core/external-connections";
import { createNeoMcpClient } from "../src/neo-core/mcp-client";
import { createMcpServerResolver, createMcpWire, mcpHeaderAnnotations, type McpServerRegistration } from "../src/neo-core/mcp-transport";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { GuardedHttpsError } from "../src/shared/guarded-https";
import { deleteHomesParticipantData } from "../src/homes/homes-privacy";
import { verifiedHomesParticipant } from "./canonical-participant-fixture";
import { homesErasureAuthority } from "./homes-erasure-fixture";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { createObservability } from "../src/shared/observability";
import { startFakeMcpOAuth } from "./support/fake-mcp-oauth";

const modern = "2026-07-28";
const legacy = "2025-11-25";
const origin = "https://synthetic-mcp.invalid";
const secret = "synthetic-bearer-for-redaction";
const scope = { environment: "test", mode: "sandbox", deployment: "synthetic-deployment" } as const;
const alpha: McpServerRegistration = {
  ...scope, key: "synthetic-alpha", revision: 1, provider: "synthetic-provider", targetRef: "synthetic-account",
  endpoint: `${origin}/mcp/alpha`, resource: `${origin}/mcp/alpha`,
  metadataOrigins: [origin], issuerOrigins: [origin], clientId: "synthetic-neo",
  profile: "modern", allowedRevisions: [modern], toolPolicyRef: "synthetic-policy-v1", timeoutMs: 1_000,
  maxBytes: 16_384, enabled: true,
};
const beta: McpServerRegistration = {
  ...alpha, key: "synthetic-beta", endpoint: `${origin}/mcp/beta`, resource: `${origin}/mcp/beta`,
  targetRef: "synthetic-second-account", profile: "handshake", allowedRevisions: [legacy],
};

async function fake(t: TestContext, options?: Parameters<typeof startFakeMcpOAuth>[0]) {
  const server = await startFakeMcpOAuth(options);
  t.after(() => server.close());
  const ids = new Set<string>();
  const fixtureFetch: typeof fetch = async (input, init) => {
    assert.equal(typeof input, "string");
    const requested = new URL(String(input));
    assert.equal(requested.origin, origin);
    assert.match(requested.pathname, /^\/mcp\/(alpha|beta)$/u);
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");
    const frame = JSON.parse(String(init?.body));
    if (frame.params?._meta) {
      assert.deepEqual(frame.params._meta["io.modelcontextprotocol/clientCapabilities"], {});
      assert.deepEqual(frame.params._meta["io.modelcontextprotocol/clientInfo"], { name: "Neo", version: "1" });
    }
    if (frame.id !== undefined) {
      assert.equal(typeof frame.id, "string");
      assert(!ids.has(frame.id), "JSON-RPC request ID reused");
      ids.add(frame.id);
    }
    return fetch(new URL(requested.pathname, server.origin), { ...init, redirect: "manual" });
  };
  return { ...server, fixtureFetch };
}

async function drained(server: Awaited<ReturnType<typeof fake>>) {
  for (let i = 0; i < 50 && server.pendingRequests(); i++) await wait(10);
  assert.equal(server.pendingRequests(), 0);
}

test("reviewed registrations bind the exact scope, reject URLs, and snapshot validated records", () => {
  const mutable = { ...alpha, allowedRevisions: [...alpha.allowedRevisions] };
  const resolve = createMcpServerResolver([mutable, { ...beta, enabled: false }]);
  mutable.endpoint = beta.endpoint;
  mutable.allowedRevisions.length = 0;
  assert.equal(resolve(alpha.key, scope).endpoint, alpha.endpoint);
  assert.deepEqual(resolve(alpha.key, scope).allowedRevisions, [modern]);
  for (const key of [alpha.endpoint, beta.key, "absent", "__proto__"]) {
    assert.throws(() => resolve(key, scope), { code: "registration" });
  }
  for (const target of [{ environment: "local" }, { mode: "live" }, { deployment: "different" }] as const) {
    assert.throws(() => resolve(alpha.key, { ...scope, ...target }), { code: "registration" });
  }
  for (const endpoint of ["https://127.0.0.1/mcp", "https://user@synthetic-mcp.invalid/mcp", "http://synthetic-mcp.invalid/mcp"]) {
    assert.throws(() => createMcpServerResolver([{ ...alpha, endpoint }]), { code: "registration" });
  }
  const forbiddenFetch: typeof fetch = async () => { throw new Error("Fixture fetch must not be reached"); };
  for (const override of [{ environment: "staging" }, { mode: "live" },
    { endpoint: "https://synthetic-mcp.example/mcp" }] as const) {
    assert.throws(() => createMcpWire({ ...alpha, ...override }, undefined, forbiddenFetch), { code: "registration" });
  }
  assert.throws(() => createMcpServerResolver([alpha, alpha]), { code: "registration" });
  assert.throws(() => createMcpServerResolver([alpha, { ...beta, targetRef: alpha.targetRef }]), { code: "registration" });
});

test("both approved no-session profiles send the expected one-POST wire sequence", async (t) => {
  const server = await fake(t, { profiles: { beta: "legacy" } });
  const wire1 = createMcpWire(alpha, undefined, server.fixtureFetch);
  const wire2 = createMcpWire(beta, undefined, server.fixtureFetch);
  assert.equal(await wire1.negotiate(), modern);
  assert.equal((await wire1.toolsPage()).tools.length, 1);
  assert.equal(await wire2.negotiate(), legacy);
  assert.equal((await wire2.toolsPage()).tools.length, 1);
  const transcript = server.transcript();
  assert.deepEqual(transcript.map((line) => line.protocolVersion), [modern, modern, legacy, legacy, legacy]);
  assert.deepEqual(transcript.map((line) => line.outcome), [200, 200, 200, 202, 200]);
  assert(transcript.every((line) => line.acceptsMcp && line.sendsJson && !line.sessionPresented && !line.credentialPresented));
  server.assertComplete(["server/discover", "tools/list", "initialize", "notifications/initialized", "tools/list"]);
});

test("unapproved protocol versions, missing tools and session-required profiles stop at negotiation", async (t) => {
  for (const profile of ["modern", "legacy"] as const) {
    for (const [fault, code] of [["no-common-version", "version"], ["missing-tools", "capability"]] as const) {
      const record = profile === "modern" ? alpha : beta;
      const target = profile === "modern" ? "alpha" : "beta";
      const method = profile === "modern" ? "server/discover" : "initialize";
      const server = await fake(t, { profiles: { [target]: profile }, script: [{ method, fault }] });
      await assert.rejects(createMcpWire(record, undefined, server.fixtureFetch).negotiate(), { code });
      assert.equal(server.transcript()[0]?.credentialPresented, false);
      server.assertComplete([method]);
    }
  }
  const server = await fake(t, { profiles: { beta: "session" } });
  await assert.rejects(createMcpWire(beta, undefined, server.fixtureFetch).negotiate(), { code: "session" });
  server.assertComplete(["initialize"]);
});

test("framing rejects incomplete, oversized, duplicate, mismatched and unsolicited replies", async (t) => {
  const cases = [
    ["wrong-content-type", "content_type"], ["malformed", "reply"], ["wrong-id", "reply"],
    ["duplicate-reply", "reply"], ["unsolicited-request", "reply"], ["truncated-sse", "reply"],
    ["both-result-and-error", "reply"], ["notification-limit", "reply"], ["bad-notification", "reply"], ["unterminated-event", "reply"], ["deep-tool", "reply"],
    ["too-many-tools", "response_size"], ["oversized", "response_size"], ["endless-stream", "response_size"], ["unknown-result-type", "result_type"],
  ] as const;
  for (const [fault, code] of cases) {
    await t.test(fault, async (child) => {
      const server = await fake(child, { script: [{ method: "tools/list", fault }] });
      const wire = createMcpWire(alpha, undefined, server.fixtureFetch);
      await wire.negotiate();
      await assert.rejects(wire.toolsPage(), { code });
      await drained(server);
      server.assertComplete(["server/discover", "tools/list"]);
    });
  }
  for (const fault of ["sse", "notification-before-result", "priming-event", "log-event", "list-changed-event", "custom-event", "open-after-reply", "trailing-comment", "no-result-type"] as const) {
    const server = await fake(t, { script: [{ method: "tools/list", fault }] });
    assert.equal((await createMcpWire(alpha, undefined, server.fixtureFetch).toolsPage()).tools.length, 1);
    await drained(server);
    server.assertComplete(["tools/list"]);
  }
});

test("notification acknowledgements are empty and invalid header annotations are excluded", async (t) => {
  const server = await fake(t, { profiles: { beta: "legacy" }, script: [
    { method: "notifications/initialized", fault: "nonempty-ack" },
    { method: "tools/list", fault: "required-headers" },
    { method: "tools/list", fault: "large-tool" },
  ] });
  await assert.rejects(createMcpWire(beta, undefined, server.fixtureFetch).negotiate(), { code: "reply" });
  const wire = createMcpWire({ ...alpha, maxBytes: 50_000 }, undefined, server.fixtureFetch);
  const page = await wire.toolsPage();
  assert.deepEqual(page.tools.map((item) => (item as { name: string }).name), ["plain"]);
  assert.deepEqual((await wire.toolsPage()).tools.map((item) => (item as { name: string }).name), ["keep"]);
  assert.equal(mcpHeaderAnnotations({ properties: { ok: { type: "string", "x-mcp-header": "Region" } } }), "present");
  assert.equal(mcpHeaderAnnotations({ items: { properties: { inner: { type: "string", "x-mcp-header": "Region" } } } }), "invalid");
  assert.equal(mcpHeaderAnnotations({ properties: {
    a: { type: "string", "x-mcp-header": "REGION" }, b: { type: "integer", "x-mcp-header": "region" },
  } }), "invalid");
  assert.equal(mcpHeaderAnnotations({ properties: { a: { type: "number", "x-mcp-header": "Region" } } }), "invalid");
  server.assertComplete(["initialize", "notifications/initialized", "tools/list", "tools/list"]);
});

test("deadlines and explicit cancellation close the outstanding HTTP request", async (t) => {
  for (const cancellation of ["deadline", "abort"] as const) {
    const server = await fake(t, { script: [{ method: "tools/list", fault: "timeout" }] });
    const controller = new AbortController();
    const wire = createMcpWire({ ...alpha, timeoutMs: cancellation === "deadline" ? 350 : 2_000 }, undefined, server.fixtureFetch);
    const result = assert.rejects(wire.toolsPage(undefined, undefined, controller.signal),
      { code: cancellation === "deadline" ? "total_timeout" : "cancelled" });
    for (let i = 0; i < 50 && !server.pendingRequests(); i++) await wait(10);
    assert.equal(server.pendingRequests(), 1);
    if (cancellation === "abort") controller.abort();
    await drained(server);
    await result;
    server.assertComplete(["tools/list"]);
  }
});

test("redirects are refused without requests to the redirected listener or target", async (t) => {
  const other = await fake(t);
  const server = await fake(t, { crossOriginRedirect: other.endpoint("alpha"), script: [
    { method: "tools/list", fault: "redirect" }, { method: "tools/list", fault: "cross-origin-redirect" },
  ] });
  const wire = createMcpWire(alpha, undefined, server.fixtureFetch);
  for (let index = 0; index < 2; index++) await assert.rejects(wire.toolsPage(undefined, secret), { code: "redirect" });
  assert.deepEqual(server.transcript().map((line) => line.target), ["alpha", "alpha"]);
  server.assertComplete(["tools/list", "tools/list"]);
  other.assertComplete([]);
});

test("guarded HTTPS refuses private DNS answers before opening a socket or sending credentials", async (t) => {
  let lookups = 0;
  t.mock.method(dns, "lookup", async () => ++lookups === 1
    ? [{ address: "127.0.0.1", family: 4 }]
    : [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.1", family: 4 }]);
  const dial = t.mock.method(https, "request", () => { throw new Error("Unexpected network access"); });
  const wire = createMcpWire(alpha);
  for (let index = 0; index < 2; index++) {
    await assert.rejects(wire.toolsPage(undefined, secret), { code: "dns", sendState: "not_sent" });
  }
  assert.equal(lookups, 2);
  assert.equal(dial.mock.callCount(), 0);
});

test("authorization, restart, one dispatch, verified reconciliation and credential leakage coverage", async (t) => {
  const server = await fake(t, { script: [
    { method: "tools/list", fault: "poison-description" },
    { method: "tools/call", fault: "drop-after-effect" },
    { method: "tools/call", fault: "401" },
    { method: "tools/call", fault: "403" },
    { method: "tools/call", fault: "input-required" },
    { method: "tools/call", fault: "header-mismatch" },
    { method: "tools/call", fault: "dpop-challenge" },
    { method: "tools/list", fault: "echo-bearer" },
    { method: "server/discover", fault: "missing-tools" },
    { method: "tools/list", fault: "session-on-list" },
    { method: "tools/call", fault: "version-on-call" },
    { method: "tools/call", fault: "delay-after-effect" },
  ] });
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const url = testPostgresDatabaseUrl();
  let db = openDatabase(url, { schema, dropSchemaOnClose: false });
  t.after(async () => {
    await db.close();
    const cleanup = openDatabase(url, { schema, dropSchemaOnClose: true });
    await cleanup.close();
  });
  const previous = await mkdtemp(join(tmpdir(), "neo-0278-pre-migration-"));
  t.after(() => rm(previous, { recursive: true, force: true }));
  const migrations = absolute("db/migrations");
  for (const file of await readdir(migrations)) {
    if (file.endsWith(".sql") && !file.startsWith("182_")) await symlink(join(migrations, file), join(previous, file));
  }
  await runMigrations(db, previous);
  const user = await createUser(db, { phoneNumber: "+2348002780001", name: "Synthetic MCP Owner", roles: ["merchant_owner"] });
  const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name: "Synthetic MCP Lab", environment: "test" });
  const actor = { actorUserId: user.id, workspaceId: workspace.id };
  const credentials = { token: secret.repeat(2), webhookSecret: "01".repeat(32) };
  const fixture = {
    provider: alpha.provider, targetRef: alpha.targetRef, workspaceId: workspace.id, scopes: ["synthetic.submit"],
    credentialDigest: createHash("sha256").update(credentials.token).digest("hex"), outcome: "awaiting_receipt",
  } as const;
  const external = () => createNeoExternalConnections(db, { encryptionKey: Buffer.alloc(32, 2), fixtures: [fixture] });
  const connected = await external().connect(actor, { ...fixture, consented: true, credentials });
  let binding = { workspaceId: workspace.id, connectionId: connected.id, generation: connected.generation };
  const enqueue = (key: string, subjectId = randomUUID()) => external().enqueue(actor, {
    connectionId: binding.connectionId, scope: fixture.scopes[0], idempotencyKey: key, subjectId,
  });
  const legacyQueued = randomUUID();
  await db.execute(
    `INSERT INTO neo_external_commands (id, workspace_id, connection_id, generation, idempotency_digest,
       scope, subject_id, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', $8, $8)`,
    [legacyQueued, workspace.id, connected.id, connected.generation, createHash("sha256").update("pre-migration-queued").digest("hex"),
      fixture.scopes[0], randomUUID(), new Date().toISOString()],
  );
  await runMigrations(db);
  assert.deepEqual(await db.queryOne("SELECT status FROM neo_external_commands WHERE id = $1", [legacyQueued]), { status: "queued" });
  const logs: string[] = [];
  const resolve = createMcpServerResolver([alpha, beta]);
  let credentialReads = 0;
  let approved = false;
  let requirements = { type: "object" } as Record<string, unknown>;
  let bearer = secret;
  let unsent: "action" | "probe" | "blocked-action" | undefined;
  let guardUncertain = false;
  let abortFromCredential: AbortController | undefined;
  let releaseUnsent: (() => void) | undefined;
  let observeUnsent: (() => void) | undefined;
  let approvalBarrier: Promise<void> | undefined;
  let releaseBarrier: (() => void) | undefined;
  let barrierArrivals = 0;
  const client = () => createNeoMcpClient(db, {
    scope, resolve, fixtureFetch: async (input, init) => {
      const message = JSON.parse(String(init?.body));
      if (message.method === "tools/call" && guardUncertain) throw new GuardedHttpsError("transport", "may_have_been_sent");
      if (message.method === "tools/call" && unsent === "blocked-action") {
        await new Promise<void>((resume) => { releaseUnsent = resume; observeUnsent?.(); });
        throw new GuardedHttpsError("dns", "not_sent");
      }
      if ((unsent === "action" && message.method === "tools/call")
        || (unsent === "probe" && message.method === "server/discover")) {
        throw new GuardedHttpsError("dns", "not_sent");
      }
      return server.fixtureFetch(input, init);
    }, log: createObservability({ write: (line) => logs.push(line) }).log,
    authorizeCall: async (input) => {
      if (!approved || input.registration !== resolve(alpha.key, scope)
        || input.call.name !== "submit_order" || input.call.arguments.item !== "synthetic-payload") return false;
      if (approvalBarrier && ++barrierArrivals === 2) releaseBarrier?.();
      await approvalBarrier;
      return { inputSchema: requirements };
    },
    loadBearer: async () => { credentialReads++; abortFromCredential?.abort(); return bearer; },
  });
  let service = client();
  const subjectId = randomUUID();
  const command = await enqueue("synthetic-dropped-action", subjectId);
  const queuedSibling = await enqueue("queued-before-drop", subjectId);
  const call = { name: "submit_order", arguments: { item: "synthetic-payload", reference: "synthetic-effect-reference" } };
  await assert.rejects(service.negotiate(alpha.endpoint, binding), { code: "registration" });
  await assert.rejects(service.negotiate(alpha.key, { ...binding, workspaceId: randomUUID() }), { code: "connection" });
  await assert.rejects(service.toolsPage(alpha.key, binding), { code: "version" });
  assert.equal(credentialReads, 0);
  assert.deepEqual(server.transcript(), []);
  assert.equal(await service.negotiate(alpha.key, binding), modern);
  assert.match(JSON.stringify(await service.toolsPage(alpha.key, binding)), /SYNTHETIC UNTRUSTED TEXT/u);
  await assert.rejects(service.dispatch(alpha.key, binding, command.id, call), { code: "tool_policy" });
  approved = true;
  requirements = { type: "object", properties: { item: { type: "string", "x-mcp-header": "Item" } } };
  await assert.rejects(service.dispatch(alpha.key, binding, command.id, call), { code: "tool_policy" });
  requirements = { type: "object" };
  const savedStatus = () => db.queryOne("SELECT status FROM neo_external_commands WHERE id = $1", [command.id]);
  bearer = "synthetic invalid bearer";
  await assert.rejects(service.dispatch(alpha.key, binding, command.id, call), { code: "tool_policy" });
  assert.deepEqual(await savedStatus(), { status: "queued" });
  bearer = secret;
  const abortAudit = await db.query("SELECT id FROM neo_workspace_audit_events WHERE action = 'neo.external.mcp_dispatch_started'");
  abortFromCredential = new AbortController();
  await assert.rejects(service.dispatch(alpha.key, binding, command.id, call, abortFromCredential.signal), { code: "cancelled" });
  abortFromCredential = undefined;
  assert.deepEqual(await db.query("SELECT id FROM neo_workspace_audit_events WHERE action = 'neo.external.mcp_dispatch_started'"), abortAudit);
  assert.deepEqual(await savedStatus(), { status: "queued" });
  await assert.rejects(db.transaction(() => service.dispatch(alpha.key, binding, command.id, call)), /requires a committed transaction/u);
  assert.deepEqual(await savedStatus(), { status: "queued" });
  await db.execute("UPDATE neo_external_connections SET scopes_json = '[]' WHERE id = $1", [binding.connectionId]);
  await assert.rejects(service.dispatch(alpha.key, binding, command.id, call), { code: "tool_policy" });
  await db.execute("UPDATE neo_external_connections SET scopes_json = $2 WHERE id = $1", [binding.connectionId, JSON.stringify(fixture.scopes)]);
  const wrongEnv = createNeoMcpClient(db, { scope: { ...scope, environment: "local" },
    resolve: createMcpServerResolver([{ ...alpha, environment: "local" }]) });
  await assert.rejects(wrongEnv.negotiatedRevision(alpha.key, binding), { code: "connection" });
  await assert.rejects(service.negotiatedRevision(alpha.key, { ...binding, generation: 2 }), { code: "connection" });
  await assert.rejects(db.execute(
    "UPDATE neo_external_connections SET mcp_negotiation = jsonb_set(mcp_negotiation, '{generation}', '2') WHERE id = $1",
    [binding.connectionId],
  ), { code: "23514" });
  unsent = "action";
  assert.deepEqual(await service.dispatch(alpha.key, binding, command.id, call), { state: "not_sent", dispatched: false, code: "dns" });
  assert.deepEqual(await savedStatus(), { status: "queued" });
  unsent = undefined;
  approvalBarrier = new Promise((resolveBarrier) => { releaseBarrier = resolveBarrier; });
  const attempts = await Promise.all([
    service.dispatch(alpha.key, binding, command.id, call),
    service.dispatch(alpha.key, binding, command.id, call),
  ]);
  assert.equal(barrierArrivals, 2);
  approvalBarrier = undefined;
  assert.deepEqual(attempts.map(({ state }) => state).sort(), ["awaiting_receipt", "unknown"]);
  assert.equal(server.effects().length, 1);
  const firstDispatches = async () => server.transcript().filter((entry) => entry.method === "tools/call").length;
  const repeat = async (key: string, id: string, status: string) => {
    assert.deepEqual(await enqueue(key, subjectId), { id, status, duplicate: true });
  };
  const afterDrop = await firstDispatches();
  await repeat("synthetic-dropped-action", command.id, "awaiting_receipt");
  await assert.rejects(enqueue("new-key-after-drop", subjectId), /outcome is unknown/u);
  await assert.rejects(service.dispatch(alpha.key, binding, queuedSibling.id, call), { code: "intent_unknown" });
  assert.equal(await firstDispatches(), afterDrop);
  const otherSubject = randomUUID();
  const otherUnknown = await enqueue("guarded-error-unknown", otherSubject);
  guardUncertain = true;
  assert.deepEqual(await service.dispatch(alpha.key, binding, otherUnknown.id, call),
    { state: "unknown", dispatched: true, code: "transport" });
  guardUncertain = false;
  assert.equal((await external().listPendingReceipts(actor, connected.id)).find((item) => item.id === otherUnknown.id)?.outcome, "unknown");

  await db.close();
  db = openDatabase(url, { schema, dropSchemaOnClose: false });
  service = client();
  assert.equal(await service.negotiatedRevision(alpha.key, binding), modern);
  assert.deepEqual(await service.dispatch(alpha.key, binding, command.id, call), { state: "awaiting_receipt", dispatched: false });
  await assert.rejects(service.negotiatedRevision(beta.key, binding), { code: "connection" });
  for (const change of [
    { key: "synthetic-key-v2" }, { endpoint: `${origin}/mcp/reviewed` }, { resource: `${origin}/resource-v2` },
    { metadataOrigins: ["https://metadata.invalid"] }, { issuerOrigins: ["https://issuer.invalid"] },
    { clientId: "synthetic-client-v2" }, { toolPolicyRef: "synthetic-policy-v2" },
    { profile: "handshake", allowedRevisions: [legacy] },
  ] as const) {
    const registration = { ...alpha, ...change };
    const changed = createNeoMcpClient(db, { scope, resolve: createMcpServerResolver([registration]) });
    await assert.rejects(changed.negotiatedRevision(registration.key, binding), { code: "version" });
    await assert.rejects(changed.negotiate(registration.key, binding), { code: "version" });
  }
  assert.equal((await external().inspect(actor, binding.connectionId)).id, connected.id);

  const sameTrust = createNeoMcpClient(db, { scope, resolve: createMcpServerResolver([{ ...alpha, revision: 2, timeoutMs: 2222 }]) });
  assert.equal(await sameTrust.negotiatedRevision(alpha.key, binding), modern);
  const rotatedCredentials = { ...credentials, webhookSecret: "02".repeat(32) };
  const rotated = await external().connect(actor, { ...fixture, consented: true, credentials: rotatedCredentials, reauthorizeConnectionId: connected.id });
  binding = { ...binding, generation: rotated.generation };
  await repeat("synthetic-dropped-action", command.id, "awaiting_receipt");
  await assert.rejects(enqueue("different-key", subjectId), /outcome is unknown/u);
  const pendingOld = (await external().listPendingReceipts(actor, connected.id)).find((item) => item.id === command.id)!;
  assert.deepEqual(pendingOld, { id: command.id, generation: connected.generation, status: "awaiting_receipt",
    outcome: "unknown", ageMs: pendingOld.ageMs, scope: fixture.scopes[0], subjectId, unverifiable: false });
  assert(pendingOld.ageMs >= 0);
  assert.equal(await firstDispatches(), afterDrop);
  const event = JSON.stringify({
    contract: NEO_EXTERNAL_CONTRACT, provider: fixture.provider, targetRef: fixture.targetRef,
    eventId: server.effects()[0]!.id, connectionId: connected.id, generation: connected.generation,
    commandId: command.id, status: "succeeded",
  });
  const timestamp = String(Date.now());
  const signature = createHmac("sha256", Buffer.from(credentials.webhookSecret, "hex"))
    .update(timestamp + "." + event).digest("hex");
  assert.deepEqual(await external().receiveWebhook({ connectionId: connected.id, timestamp, signature,
    rawBody: Buffer.from(event) }), { outcome: "accepted" });
  assert.deepEqual(await savedStatus(), { status: "succeeded" });
  await repeat("synthetic-dropped-action", command.id, "succeeded");
  assert.equal(await firstDispatches(), afterDrop);
  assert.equal((await db.queryOne("SELECT count(*)::int AS count FROM neo_external_webhook_keys WHERE receipt_generation IS NOT NULL"))?.count, 1);
  await assert.rejects(external().closeUnknown({ ...actor, actorUserId: randomUUID() }, { connectionId: connected.id, commandId: otherUnknown.id }));
  const closure = await external().closeUnknown(actor, { connectionId: connected.id, commandId: otherUnknown.id });
  assert.equal(closure.resolution, "outcome unknown, resolved by a person");
  assert.equal((await enqueue("fresh-after-person-close", otherSubject)).status, "queued");
  assert.equal((await external().listPendingReceipts(actor, connected.id)).some((item) => item.id === otherUnknown.id), false);
  const lateOld = JSON.stringify({ ...JSON.parse(event), eventId: "synthetic-closed-late", commandId: otherUnknown.id });
  const signedOld = createHmac("sha256", Buffer.from(credentials.webhookSecret, "hex")).update(timestamp + "." + lateOld).digest("hex");
  assert.deepEqual(await external().receiveWebhook({ connectionId: connected.id, timestamp, signature: signedOld, rawBody: Buffer.from(lateOld) }),
    { outcome: "accepted" });
  assert.equal((await db.queryOne("SELECT count(*)::int AS count FROM neo_external_webhook_keys WHERE receipt_generation IS NOT NULL"))?.count, 0);
  await service.negotiate(alpha.key, binding);
  unsent = "probe";
  await assert.rejects(service.negotiate(alpha.key, binding), { code: "dns" });
  assert.equal(await service.negotiatedRevision(alpha.key, binding), modern);
  unsent = undefined;

  const returns: unknown[] = [attempts, connected, rotated, closure];
  for (const fault of ["401", "403", "input-required", "header-mismatch", "dpop-challenge"] as const) {
    const next = await enqueue(`synthetic-${fault}`);
    const result = await service.dispatch(alpha.key, binding, next.id, call);
    returns.push(result);
    if (fault === "input-required") {
      assert.equal(result.state, "awaiting_receipt");
      assert.equal("result" in result && result.result?.resultType, "input_required");
    } else {
      assert.deepEqual(result, { state: "unknown", dispatched: true, code: "status" });
    }
  }
  let returnedError: unknown;
  await assert.rejects(service.toolsPage(alpha.key, binding), (error) => {
    returnedError = error instanceof Error ? error.stack : error;
    return error instanceof Error && "code" in error && error.code === "reply";
  });
  await assert.rejects(service.negotiate(alpha.key, binding), { code: "capability" });
  await assert.rejects(service.negotiatedRevision(alpha.key, binding), { code: "version" });
  await service.negotiate(alpha.key, binding);
  await assert.rejects(service.toolsPage(alpha.key, binding), { code: "session" });

  await assert.rejects(service.toolsPage(alpha.key, binding), { code: "version" });
  const nextService = createNeoMcpClient(db, { scope, resolve, fixtureFetch: server.fixtureFetch,
    authorizeCall: async () => ({ inputSchema: { type: "object" } }) });
  await nextService.negotiate(alpha.key, binding);
  const incompatible = await enqueue("version-refusal-during-tool");
  assert.deepEqual(await nextService.dispatch(alpha.key, binding, incompatible.id, call),
    { state: "unknown", dispatched: true, code: "version" });
  await assert.rejects(nextService.negotiatedRevision(alpha.key, binding), { code: "version" });
  await nextService.negotiate(alpha.key, binding);
  const pending = await enqueue("revoke-during-flight");
  const inFlight = nextService.dispatch(alpha.key, binding, pending.id, call);
  for (let i = 0; i < 100 && !server.pendingDelays(); i++) await wait(10);
  assert.equal(server.pendingDelays(), 1);
  await external().revoke(actor, connected.id);
  server.advanceTime(1000);
  const result = await inFlight;
  returns.push(result);
  assert.equal(result.state, "awaiting_receipt");
  assert.deepEqual(await db.queryOne("SELECT status FROM neo_external_commands WHERE id = $1", [pending.id]), { status: result.state });
  await assert.rejects(service.negotiatedRevision(alpha.key, binding), { code: "connection" });
  const late = JSON.stringify({ ...JSON.parse(event), generation: binding.generation, commandId: pending.id, eventId: "synthetic-late" });
  const lateTime = String(Date.now());
  const lateSignature = createHmac("sha256", Buffer.from(rotatedCredentials.webhookSecret, "hex")).update(lateTime + "." + late).digest("hex");
  assert.deepEqual(await external().receiveWebhook({ connectionId: connected.id, timestamp: lateTime, signature: lateSignature, rawBody: Buffer.from(late) }),
    { outcome: "accepted" });
  assert((await external().listPendingReceipts(actor, connected.id)).length > 0);
  const afterRevocation = await external().connect(actor, {
    ...fixture, consented: true, credentials: { ...credentials, webhookSecret: "03".repeat(32) }, reauthorizeConnectionId: connected.id,
  });
  binding = { ...binding, generation: afterRevocation.generation };
  await service.negotiate(alpha.key, binding);
  const waitingRotation = await enqueue("not-sent-while-rotating");
  unsent = "blocked-action";
  const rotationTransport = new Promise<void>((ready) => { observeUnsent = ready; });
  const noSendRotation = service.dispatch(alpha.key, binding, waitingRotation.id, call);
  await rotationTransport;
  const fresh = await external().connect(actor, {
    ...fixture, consented: true, credentials: { ...credentials, webhookSecret: "04".repeat(32) }, reauthorizeConnectionId: connected.id,
  });
  releaseUnsent?.();
  assert.deepEqual(await noSendRotation, { state: "cancelled", dispatched: false, code: "dns" });
  binding = { ...binding, generation: fresh.generation };
  unsent = undefined;
  await service.negotiate(alpha.key, binding);
  const waiting = await enqueue("not-sent-while-revoked");
  unsent = "blocked-action";
  const awaitingTransport = new Promise<void>((ready) => { observeUnsent = ready; });
  const noSend = service.dispatch(alpha.key, binding, waiting.id, call);
  await awaitingTransport;
  await external().revoke(actor, connected.id);
  releaseUnsent?.();
  assert.deepEqual(await noSend, { state: "cancelled", dispatched: false, code: "dns" });
  unsent = undefined;
  const audit = await db.query("SELECT * FROM neo_workspace_audit_events WHERE workspace_id = $1", [workspace.id]);
  assert(audit.some((entry) => entry.action === "neo.external.mcp_dispatch_started" && entry.correlation_id === command.id));
  assert(audit.some((entry) => entry.action === "neo.external.command_outcome_unknown" && entry.correlation_id === command.id));
  assert(audit.some((entry) => entry.action === "neo.external.command_unknown_closed" && entry.correlation_id === otherUnknown.id));
  assert(audit.some((entry) => entry.action === "neo.external.mcp_dispatch_not_sent"));
  const data = await Promise.all(["neo_external_connections", "neo_external_commands", "neo_external_webhook_keys", "neo_external_receipts"]
    .map((table) => db.query(`SELECT * FROM ${table} WHERE workspace_id = $1`, [workspace.id])));
  const sinks = JSON.stringify({ data, audit, returns, returnedError, logs });
  for (const exposed of [secret, credentials.webhookSecret, rotatedCredentials.webhookSecret, "03".repeat(32), "04".repeat(32), "synthetic-payload"]) {
    assert(!sinks.includes(exposed), "A credential or action argument reached a covered sink");
  }
  const tenant = "neo-homes";
  const participant = await verifiedHomesParticipant(db, user.phoneNumber, tenant);
  const erasure = await deleteHomesParticipantData(db, { tenantId: tenant, participantId: participant.id,
    actorId: "privacy-fulfilment", sourceEventId: "mcp-erasure", traceId: "mcp-erasure",
    authority: await homesErasureAuthority(db, tenant, participant.id) });
  assert.equal(erasure.alreadyErased, undefined);
  assert.ok((await db.queryOne("SELECT erased_at FROM homes_participants WHERE id = $1", [participant.id]))?.erased_at);
  assert((await external().listPendingReceipts(actor, connected.id)).length > 0);
  server.assertEffectCount(2);
  server.assertComplete(["server/discover", "tools/list", "tools/call", "server/discover",
    "tools/call", "tools/call", "tools/call", "tools/call", "tools/call", "tools/list",
    "server/discover", "server/discover", "tools/list", "server/discover", "tools/call", "server/discover", "tools/call", "server/discover", "server/discover"]);
  const trace = server.transcript();
  assert.equal(trace[0]?.credentialPresented, false);
  assert(trace.some((line) => line.method === "tools/call" && line.credentialPresented));
  assert(logs.length >= trace.length - 3);
  assert.doesNotMatch(logs.join("\n"), /synthetic-bearer|synthetic-payload|synthetic-effect-reference|SYNTHETIC UNTRUSTED TEXT|https:\/\//u);
  assert(logs.map((entry) => JSON.parse(entry)).every((line) => line.event === "mcp.transport"
    && line.provider === alpha.provider && line.mode === "sandbox" && line.revision === modern && Number.isInteger(line.durationMs)));
});
