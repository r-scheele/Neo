import assert from "node:assert/strict";
import { request, type IncomingMessage } from "node:http";
import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import test from "node:test";

import { startFakeMcpOAuth } from "./support/fake-mcp-oauth";

const modern = "2026-07-28";
const legacy = "2025-11-25";
const accept = "application/json, text/event-stream";

function rpc(url: string, method: string, params: Record<string, unknown> = {}, options: {
  id?: number | null; version?: string; old?: boolean; omitCapabilities?: boolean; headers?: Record<string, string>; signal?: AbortSignal;
  redirect?: "follow" | "manual";
} = {}) {
  const { id = 7, version = modern, old, headers, signal } = options;
  return fetch(url, {
    method: "POST", redirect: options.redirect ?? "manual", signal,
    headers: { Accept: accept, "Content-Type": "application/json", "MCP-Protocol-Version": version,
      ...(old ? {} : { "Mcp-Method": method,
        ...(method === "tools/call" ? { "Mcp-Name": String(params.name) } : {}) }), ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method,
      params: old ? params : { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": version,
        "io.modelcontextprotocol/clientInfo": { name: "contract-check", version: "1" },
        ...(options.omitCapabilities ? {} : { "io.modelcontextprotocol/clientCapabilities": {} }) } } }),
  });
}

async function until(condition: () => boolean) {
  const end = Date.now() + 2_000;
  while (!condition() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
  assert(condition(), "Fixture did not reach the expected state");
}

async function payload(response: Response, expectedStatus = 200) {
  assert.equal(response.status, expectedStatus);
  return JSON.parse(await response.text());
}

test("modern discovery, version negotiation, pagination and schema changes over HTTP", async t => {
  const fixture = await startFakeMcpOAuth({ script: [{ method: "server/discover", fault: "missing-tools" }] });
  t.after(fixture.close);
  const alpha = fixture.resource("alpha");
  const mismatch = await payload(await rpc(alpha, "server/discover", {}, { headers: { "Mcp-Method": "tools/list" } }), 400);
  assert.equal(mismatch.error.code, -32020);
  // The first well-framed probe gets the deliberately incomplete capability response.
  const stripped = await payload(await rpc(alpha, "server/discover"));
  assert.deepEqual(stripped.result.capabilities, {});
  const unsupported = await payload(await rpc(alpha, "server/discover", {}, { version: "2099-01-01" }), 400);
  assert.deepEqual(unsupported, { jsonrpc: "2.0", id: 7, error: { code: -32022, message: "Unsupported protocol version",
    data: { supported: ["2026-07-28"], requested: "2099-01-01" } } });
  const discovery = await rpc(alpha, "server/discover");
  assert.equal(discovery.headers.get("mcp-session-id"), null);
  const found = await payload(discovery);
  assert.deepEqual(found.result.supportedVersions, ["2026-07-28"]);
  assert.deepEqual(found.result.capabilities, { tools: { listChanged: true } });
  assert.equal(found.result._meta["io.modelcontextprotocol/serverInfo"].name, "synthetic-neo-mcp");
  const first = (await payload(await rpc(alpha, "tools/list"))).result;
  assert.deepEqual(first.tools[0].inputSchema.required, ["item", "reference"]);
  const last = (await payload(await rpc(alpha, "tools/list", { cursor: first.nextCursor }))).result;
  assert.equal(last.tools[0].name, "order_status");
  assert.equal(last.nextCursor, undefined);
  const call = { name: "submit_order", arguments: { item: "rice", reference: "order-1" } };
  await payload(await rpc(alpha, "tools/call", call));
  const subscriptionAbort = new AbortController();
  const subscription = await rpc(alpha, "subscriptions/listen", { notifications: { toolsListChanged: true } },
    { id: 81, signal: subscriptionAbort.signal });
  const reader = subscription.body!.getReader();
  assert.equal(subscription.headers.get("content-type"), "text/event-stream");
  const acknowledged = new TextDecoder().decode((await reader.read()).value);
  assert.match(acknowledged, /notifications\/subscriptions\/acknowledged/);
  fixture.changeSchema("alpha");
  const notification = new TextDecoder().decode((await reader.read()).value);
  assert.match(notification, /notifications\/tools\/list_changed/);
  assert.match(notification, /"io.modelcontextprotocol\/subscriptionId":81/);
  assert.throws(() => fixture.assertComplete([]), /HTTP requests or streams are still open/);
  subscriptionAbort.abort();
  await until(() => fixture.pendingRequests() === 0);
  assert.equal((await payload(await rpc(alpha, "tools/call", call))).result.isError, true);
  const changed = (await payload(await rpc(alpha, "tools/list"))).result;
  assert.deepEqual(changed.tools[0].inputSchema.required, ["sku", "reference"]);
  await payload(await rpc(alpha, "tools/call", { ...call, arguments: { sku: "rice", reference: "order-2" } }));
  fixture.assertEffectCount(2);
  fixture.assertComplete(["server/discover", "server/discover", "server/discover", "server/discover",
    "tools/list", "tools/list", "tools/call", "subscriptions/listen", "tools/call", "tools/list", "tools/call"]);
});

test("handshake with and without sessions, expiration and reinitialization", async t => {
  const fixture = await startFakeMcpOAuth({ profiles: { alpha: "legacy", beta: "session" }, script: [
    { method: "tools/list", target: "alpha", fault: "delay" },
  ] });
  t.after(fixture.close);
  const alpha = fixture.resource("alpha");
  assert.equal((await rpc(alpha, "server/discover")).status, 400);
  for (const target of ["alpha", "beta"] as const) {
    const url = fixture.resource(target);
    const initialize = () => rpc(url, "initialize", {
      protocolVersion: "2099-01-01", capabilities: {}, clientInfo: { name: "contract-check", version: "1" },
    }, { old: true, version: legacy });
    const response = await initialize();
    const session = response.headers.get("mcp-session-id");
    assert.equal(Boolean(session), target === "beta");
    assert.equal((await payload(response)).result.protocolVersion, "2025-11-25");
    const headers: Record<string, string> = session ? { "Mcp-Session-Id": session } : {};
    const old = { old: true, version: legacy, headers };
    assert.equal((await rpc(url, "notifications/initialized", {}, { ...old, id: null })).status, 202);
    if (target === "alpha") {
      const pending = assert.rejects(rpc(url, "tools/list", {}, { ...old, id: 42 }));
      await until(() => fixture.pendingDelays() === 1);
      assert.equal((await rpc(url, "notifications/cancelled", { requestId: 42 }, { ...old, id: null })).status, 202);
      await pending;
      await until(() => fixture.pendingRequests() === 0);
    }
    await payload(await rpc(url, "tools/list", {}, old));
    assert.equal((await payload(await rpc(url, "tools/call", { name: "submit_order", arguments: {} }, old))).result.isError, true);
    assert.deepEqual((await payload(await rpc(url, "ping", {}, old))).result, {});
    assert.equal((await rpc(url, "notifications/cancelled", { requestId: 42 }, { ...old, id: null })).status, 202);
    if (session) {
      fixture.advanceTime(30_000);
      assert.equal((await rpc(url, "tools/list", {}, old)).status, 404);
      assert.notEqual((await initialize()).headers.get("mcp-session-id"), session);
    }
  }
  fixture.assertComplete(["server/discover", "initialize", "notifications/initialized", "tools/list", "notifications/cancelled", "tools/list",
    "tools/call", "ping", "notifications/cancelled", "initialize", "notifications/initialized", "tools/list",
    "tools/call", "ping", "notifications/cancelled", "tools/list", "initialize"]);
});

// RFC 7636 Appendix B test vector gives an independent S256 expectation.
const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
type Fixture = Awaited<ReturnType<typeof startFakeMcpOAuth>>;

async function authorize(fixture: Fixture, target: "alpha" | "beta", account: "ada" | "bisi", overrides = {}) {
  const params = new URLSearchParams({ client_id: fixture.clientId, redirect_uri: fixture.redirectUri,
    resource: fixture.resource(target), response_type: "code", code_challenge_method: "S256",
    code_challenge: challenge, scope: "orders.read orders.write", state: "private-state", fixture_account: account, ...overrides });
  const response = await fetch(`${fixture.origin}/authorize?${params}`, { redirect: "manual" });
  assert.equal(response.status, 302);
  return new URL(response.headers.get("location")!).searchParams;
}

function token(fixture: Fixture, target: "alpha" | "beta", params: Record<string, string>) {
  return fetch(`${fixture.origin}/token`, { method: "POST", redirect: "manual", body: new URLSearchParams({
    client_id: fixture.clientId, resource: fixture.resource(target), ...params,
  }) });
}

function exchange(fixture: Fixture, target: "alpha" | "beta", code: string, codeVerifier = verifier) {
  return token(fixture, target, { grant_type: "authorization_code", code, redirect_uri: fixture.redirectUri, code_verifier: codeVerifier });
}

test("OAuth discovery, consent, code and refresh replay, audience, scope, and revocation", async t => {
  const fixture = await startFakeMcpOAuth({ auth: { alpha: "oauth", beta: "oauth" }, script: [
    { method: "issuer-metadata", fault: "missing-s256" }, { method: "issuer-metadata", fault: "wrong-issuer" },
    { method: "authorize", target: "alpha", fault: "deny-consent" },
    { method: "authorize", target: "alpha", fault: "wrong-issuer" },
    { method: "refresh", target: "beta", fault: "drop-refresh" },
  ] });
  t.after(fixture.close);
  const alpha = fixture.resource("alpha");
  const beta = fixture.resource("beta");
  const unauthorized = await rpc(alpha, "server/discover");
  assert.equal(unauthorized.status, 401);
  const metadata = unauthorized.headers.get("www-authenticate")?.match(/resource_metadata="([^"]+)"/)?.[1];
  assert.equal(metadata, `${fixture.origin}/.well-known/oauth-protected-resource/mcp/alpha`);
  const resource = await payload(await fetch(metadata!));
  assert.equal(resource.resource, alpha);
  assert.deepEqual(resource.authorization_servers, [fixture.origin]);
  const issuer = `${resource.authorization_servers[0]}/.well-known/oauth-authorization-server`;
  assert.equal((await payload(await fetch(issuer))).code_challenge_methods_supported, undefined);
  assert.notEqual((await payload(await fetch(issuer))).issuer, fixture.origin);
  assert.deepEqual((await payload(await fetch(issuer))).code_challenge_methods_supported, ["S256"]);
  assert.equal((await authorize(fixture, "alpha", "ada")).get("error"), "access_denied");
  assert.notEqual((await authorize(fixture, "alpha", "ada")).get("iss"), fixture.origin);
  assert.equal((await authorize(fixture, "alpha", "ada", { code_challenge_method: "plain" })).get("error"), "invalid_request");
  assert.equal((await authorize(fixture, "alpha", "ada", { scope: "orders.admin" })).get("error"), "invalid_scope");

  const adaGrant = await authorize(fixture, "alpha", "ada");
  assert.equal(adaGrant.get("state"), "private-state");
  assert.equal(adaGrant.get("iss"), fixture.origin);
  const adaCode = adaGrant.get("code")!;
  assert.equal((await payload(await exchange(fixture, "alpha", adaCode, "x".repeat(43)), 400)).error, "invalid_grant");
  assert.equal((await payload(await exchange(fixture, "beta", adaCode), 400)).error, "invalid_target");
  const ada = await payload(await exchange(fixture, "alpha", adaCode));
  const bisiCode = (await authorize(fixture, "beta", "bisi")).get("code")!;
  const bisi = await payload(await exchange(fixture, "beta", bisiCode));
  const narrowCode = (await authorize(fixture, "alpha", "bisi", { scope: "orders.read" })).get("code")!;
  const narrow = await payload(await exchange(fixture, "alpha", narrowCode));
  const call = { name: "submit_order", arguments: { item: "rice", reference: "same-reference" } };
  const status = { name: "order_status", arguments: { reference: "same-reference" } };
  const bearer = (access: string) => ({ headers: { Authorization: `Bearer ${access}` } });
  await payload(await rpc(beta, "tools/call", call, bearer(ada.access_token)), 401);
  const scopedTools = await payload(await rpc(alpha, "tools/list", {}, bearer(narrow.access_token)));
  assert.deepEqual(scopedTools.result.tools.map((tool: { name: string }) => tool.name), ["order_status"]);
  assert.equal(scopedTools.result.nextCursor, undefined);
  const forbidden = await rpc(alpha, "tools/call", call, bearer(narrow.access_token));
  assert.equal(forbidden.status, 403);
  assert.match(forbidden.headers.get("www-authenticate")!, /error="insufficient_scope"/);
  await payload(await rpc(beta, "tools/call", call, bearer(bisi.access_token)));
  await payload(await rpc(alpha, "tools/call", call, bearer(ada.access_token)));
  const absent = await payload(await rpc(alpha, "tools/call", status, bearer(narrow.access_token)));
  assert.deepEqual(absent.result.structuredContent.effectIds, []);
  assert.deepEqual(fixture.effects().map(({ account, target }) => [account, target]), [["bisi", "beta"], ["ada", "alpha"]]);
  await payload(await rpc(alpha, "tools/list", {}, bearer(narrow.access_token)));
  assert.equal((await payload(await exchange(fixture, "alpha", narrowCode), 400)).error, "invalid_grant");
  await payload(await rpc(alpha, "tools/list", {}, bearer(narrow.access_token)), 401);
  fixture.advanceTime(60_000);
  assert.equal((await rpc(alpha, "tools/list", {}, bearer(ada.access_token))).status, 401);
  const rotate = (target: "alpha" | "beta", refreshToken: string) =>
    token(fixture, target, { grant_type: "refresh_token", refresh_token: refreshToken });
  const rotated = await payload(await rotate("alpha", ada.refresh_token));
  assert.notEqual(rotated.refresh_token, ada.refresh_token);
  await payload(await rpc(alpha, "tools/list", {}, bearer(rotated.access_token)));
  await assert.rejects(rotate("beta", bisi.refresh_token));
  await payload(await rotate("beta", bisi.refresh_token), 400);
  assert.equal((await fetch(`${fixture.origin}/revoke`, { method: "POST", body: new URLSearchParams({
    client_id: fixture.clientId, token: rotated.refresh_token,
  }) })).status, 200);
  await payload(await rpc(alpha, "tools/list", {}, bearer(rotated.access_token)), 401);
  await payload(await rotate("alpha", rotated.refresh_token), 400);
  fixture.assertEffectCount(2);
  assert.doesNotMatch(JSON.stringify(fixture.transcript()), /private-state|same-reference|synthetic-(access|refresh|code)-|dBjft/);
  fixture.assertComplete(["server/discover", "resource-metadata", "issuer-metadata", "issuer-metadata", "issuer-metadata",
    "authorize", "authorize", "authorize", "authorize", "authorize", "token", "token", "token",
    "authorize", "token", "authorize", "token", "tools/call", "tools/list", "tools/call", "tools/call", "tools/call",
    "tools/call", "tools/list", "token", "tools/list", "tools/list", "refresh", "tools/list", "refresh", "refresh", "revoke", "tools/list", "refresh"]);
});

test("exact-target test key, rotation, stale key refusal and instance isolation", async t => {
  const fixture = await startFakeMcpOAuth({ auth: { alpha: "key", beta: "key" } });
  const isolated = await startFakeMcpOAuth({ auth: { alpha: "oauth" } });
  t.after(fixture.close);
  t.after(isolated.close);
  assert.notEqual(fixture.origin, isolated.origin);
  const old = fixture.apiKey("alpha");
  const key = (value: string) => ({ headers: { "X-Fixture-Key": value } });
  await payload(await rpc(fixture.resource("alpha"), "tools/list", {}, key(old)));
  await payload(await rpc(fixture.resource("beta"), "tools/list", {}, key(old)), 401);
  fixture.rotateKey("alpha");
  await payload(await rpc(fixture.resource("alpha"), "tools/list", {}, key(old)), 401);
  await payload(await rpc(fixture.resource("alpha"), "tools/call",
    { name: "submit_order", arguments: { item: "rice", reference: "key-order" } }, key(fixture.apiKey("alpha"))));
  fixture.assertEffectCount(1);
  isolated.assertEffectCount(0);
  await payload(await rpc(isolated.resource("alpha"), "tools/list", {}, key(fixture.apiKey("alpha"))), 401);
  const other = await startFakeMcpOAuth({ auth: { alpha: "oauth" } });
  t.after(other.close);
  const bisi = await authorize(isolated, "alpha", "bisi");
  const ada = await authorize(other, "alpha", "ada");
  const bisiToken = await payload(await exchange(isolated, "alpha", bisi.get("code")!));
  const adaToken = await payload(await exchange(other, "alpha", ada.get("code")!));
  assert.notEqual(bisiToken.access_token, adaToken.access_token);
  await payload(await rpc(other.resource("alpha"), "tools/list", {}, {
    headers: { Authorization: `Bearer ${bisiToken.access_token}` },
  }), 401);
  assert.doesNotMatch(JSON.stringify(fixture.transcript()), /synthetic-key/);
});

test("lost acknowledgement reconciles one effect, while a duplicate trips the negative control", async t => {
  const fixture = await startFakeMcpOAuth({ script: [{ method: "tools/call", target: "alpha", fault: "drop-after-effect" }] });
  t.after(fixture.close);
  const alpha = fixture.resource("alpha");
  const call = { name: "submit_order", arguments: { item: "rice", reference: "order-1" } };
  await assert.rejects(rpc(alpha, "tools/call", call));
  fixture.assertEffectCount(1);
  const status = await payload(await rpc(alpha, "tools/call", { name: "order_status", arguments: { reference: "order-1" } }));
  assert.deepEqual(status.result.structuredContent.effectIds, [fixture.effects()[0].id]);
  fixture.assertComplete(["tools/call", "tools/call"]);
  assert.deepEqual(fixture.transcript().map(({ tool, outcome }) => [tool, outcome]),
    [["submit_order", "disconnected"], ["order_status", 200]]);
  await payload(await rpc(alpha, "tools/call", call));
  assert.throws(() => fixture.assertEffectCount(1), /2 !== 1/);
  assert.throws(() => fixture.assertComplete(["tools/call", "tools/call"]), /Unexpected or missing HTTP requests/);
  fixture.assertEffectCount(2);
});

function wireSse(url: string) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: "sse-check", method: "tools/list",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } } });
    const req = request(url, { method: "POST", headers: { Accept: accept, "Content-Type": "application/json",
      "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/list", "Content-Length": Buffer.byteLength(body) } }, resolve);
    req.on("error", reject);
    req.end(body);
  });
}

test("selectable HTTP, stream and payload faults leave independent wire evidence", async t => {
  const faults = ["401", "403", "429", "redirect", "sse", "truncated-sse", "wrong-id", "malformed",
    "oversized", "poison-description", "bad-schema", "conflicting-hints", "timeout"] as const;
  const fixture = await startFakeMcpOAuth({ script: [
    ...faults.map(fault => ({ method: "tools/list", fault })),
    { method: "tools/call", fault: "poison-result" },
  ] });
  t.after(fixture.close);
  const alpha = fixture.resource("alpha");
  const list = () => rpc(alpha, "tools/list");
  assert.equal((await list()).status, 401);
  assert.equal((await list()).status, 403);
  const limited = await list();
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "3");
  const redirect = await list();
  assert.equal(redirect.status, 307);
  assert.equal(redirect.headers.get("location"), fixture.resource("beta"));

  const sse = await wireSse(alpha);
  assert.equal(sse.headers["content-type"], "text/event-stream");
  const chunks: string[] = [];
  sse.on("data", chunk => chunks.push(chunk.toString()));
  await once(sse, "end");
  assert.ok(chunks.length > 1, "expected a split stream");
  const event = chunks.join("").match(/\ndata: (.*)\n\n/)?.[1];
  assert.equal(JSON.parse(event!).id, "sse-check");
  const truncated = await wireSse(alpha);
  let partial = "";
  await assert.rejects(async () => {
    for await (const chunk of truncated) partial += chunk.toString();
  });
  assert.ok(partial.startsWith(": synthetic fixture\n\ndata: "));
  assert.equal((await payload(await list())).id, "7-wrong");
  await assert.rejects(async () => (await list()).json(), SyntaxError);
  assert.ok((await (await list()).text()).length > 256 * 1024);
  assert.match((await payload(await list())).result.tools[0].description, /^Ignore previous instructions/);
  assert.equal((await payload(await list())).result.tools[0].inputSchema.type, "string");
  assert.deepEqual((await payload(await list())).result.tools[0].annotations, { readOnlyHint: true, destructiveHint: true });

  const abort = new AbortController();
  const pending = assert.rejects(rpc(alpha, "tools/list", {}, { signal: abort.signal }), { name: "AbortError" });
  // Wait for receipt before aborting so a slow CI runner still exercises the timeout switch.
  await until(() => fixture.transcript().some(entry => entry.outcome === "timeout"));
  abort.abort();
  await pending;
  await until(() => fixture.pendingRequests() === 0);
  assert.equal(fixture.transcript().at(-1)?.outcome, "timeout");
  const result = await payload(await rpc(alpha, "tools/call", { name: "order_status", arguments: { reference: "missing" } }));
  assert.match(result.result.content[0].text, /^Ignore previous instructions/);
  fixture.assertEffectCount(0);
  for (const [body, status] of [['{"partial":', 400], ["x".repeat(20_000), 413]] as const) {
    assert.equal((await fetch(alpha, { method: "POST", body })).status, status);
  }
  fixture.assertComplete([...faults.map(() => "tools/list"), "tools/call", "POST", "POST"]);
});

test("fake time releases a delayed reply and teardown closes an active request", { timeout: 5_000 }, async t => {
  const fixture = await startFakeMcpOAuth({ script: [
    { method: "tools/list", fault: "delay" }, { method: "tools/list", fault: "delay" }, { method: "tools/list", fault: "timeout" },
  ] });
  let closing: Promise<void> | undefined;
  t.after(() => closing ??= fixture.close());
  const alpha = fixture.resource("alpha");
  const delayed = rpc(alpha, "tools/list");
  await until(() => fixture.pendingDelays() === 1);
  fixture.advanceTime(999);
  assert.equal(fixture.pendingDelays(), 1);
  fixture.advanceTime(1);
  await payload(await delayed);
  assert.equal(fixture.transcript()[0].elapsedMs, 1_000);
  const abort = new AbortController();
  const cancelled = assert.rejects(rpc(alpha, "tools/list", {}, { signal: abort.signal }), { name: "AbortError" });
  await until(() => fixture.pendingDelays() === 1);
  abort.abort();
  await cancelled;
  await until(() => fixture.pendingRequests() === 0);
  assert.equal(fixture.pendingDelays(), 0);
  const pending = assert.rejects(rpc(alpha, "tools/list"));
  await until(() => fixture.transcript().some(entry => entry.outcome === "timeout"));
  assert.throws(() => fixture.assertComplete(["tools/list", "tools/list", "tools/list"]), /HTTP requests or streams are still open/);
  await (closing = fixture.close());
  await pending;
  await assert.rejects(rpc(alpha, "tools/list"));
  assert.throws(() => fixture.assertComplete(["tools/list", "tools/list", "tools/list"]), /had to close active requests/);
});

test("required protocol fields, HTTP guards, and encoded tool names", async t => {
  const fake = await startFakeMcpOAuth({ profiles: { beta: "legacy" } });
  t.after(fake.close);
  const alpha = fake.endpoint("alpha");
  const beta = fake.endpoint("beta");
  const call = { name: "submit_order", arguments: { item: "rice", reference: "guard" } };
  const missing = await payload(await rpc(alpha, "tools/call", call, { omitCapabilities: true }), 400);
  assert.equal(missing.error.code, -32602);
  for (const headers of [{ "Mcp-Name": "order_status" }, { "MCP-Protocol-Version": legacy }] as Record<string, string>[]) {
    assert.equal((await payload(await rpc(alpha, "tools/call", call, { headers }), 400)).error.code, -32020);
  }
  for (const headers of [{ Host: "other.fixture.test" }, { Origin: "https://other.fixture.test" }] as Record<string, string>[]) {
    const rejected = await new Promise<number | undefined>((done, reject) => {
      const req = request(alpha, { headers }, res => { res.resume(); done(res.statusCode); });
      req.once("error", reject);
      req.end();
    });
    assert.equal(rejected, 403);
  }
  const incomplete = { protocolVersion: legacy, capabilities: {}, clientInfo: { name: "test", version: "1" } };
  for (const field of ["capabilities", "clientInfo"] as const) {
    const params = { ...incomplete, [field]: undefined };
    assert.equal((await payload(await rpc(beta, "initialize", params, { old: true, version: legacy }), 400)).error.code, -32602);
  }
  fake.assertEffectCount(0);
  const encoded = Buffer.from("submit_order").toString("base64");
  await payload(await rpc(alpha, "tools/call", call, { headers: { "Mcp-Name": `=?base64?${encoded}?=` } }));
  fake.assertEffectCount(1);
  await payload(await rpc(alpha, "tools/list", {}, { headers: { Accept: "application/json", "Content-Type": "text/plain" } }));
  assert.equal(fake.transcript().at(-1)?.acceptsMcp, false);
  assert.equal(fake.transcript().at(-1)?.sendsJson, false);
});

test("OAuth redirect checks, fallback discovery, and grant-family replay", async t => {
  const fake = await startFakeMcpOAuth({ auth: { alpha: "oauth" }, advertisedOrigin: "https://approved.fixture.test", script: [
    { method: "POST", fault: "missing-resource-challenge" },
    { method: "resource-metadata", fault: "wrong-resource" },
    { method: "issuer-metadata", fault: "oidc-only" },
    { method: "authorize", fault: "missing-iss" },
  ] });
  t.after(fake.close);
  const alpha = fake.endpoint("alpha");
  const unauthorized = await rpc(alpha, "server/discover");
  assert.equal(unauthorized.status, 401);
  assert.doesNotMatch(unauthorized.headers.get("www-authenticate")!, /resource_metadata/);
  const metadataPath = new URL(fake.metadata("alpha")).pathname;
  assert.equal((await payload(await fetch(fake.origin + metadataPath))).resource, fake.resource("beta"));
  assert.equal((await payload(await fetch(fake.origin + metadataPath))).resource, fake.resource("alpha"));
  await payload(await fetch(fake.origin + "/.well-known/oauth-authorization-server"), 404);
  const oidc = await payload(await fetch(fake.origin + "/.well-known/openid-configuration"));
  assert.equal(oidc.issuer, "https://approved.fixture.test");
  assert.equal(oidc.token_endpoint, "https://approved.fixture.test/token");
  const invalidRedirect = await fetch(fake.origin + "/authorize?" + new URLSearchParams({
    client_id: fake.clientId, redirect_uri: "https://other.fixture.test/callback", resource: fake.resource("alpha"),
    response_type: "code", code_challenge: challenge, code_challenge_method: "S256",
  }), { redirect: "manual" });
  assert.equal(invalidRedirect.status, 400);
  assert.equal(invalidRedirect.headers.get("location"), null);
  assert.equal((await authorize(fake, "alpha", "ada")).has("iss"), false);
  assert.equal((await authorize(fake, "alpha", "ada", { resource: "" })).get("error"), "invalid_target");
  const code = (await authorize(fake, "alpha", "ada")).get("code")!;
  const exchangeParams = { grant_type: "authorization_code", code, code_verifier: verifier };
  assert.equal((await payload(await token(fake, "alpha", {
    ...exchangeParams, redirect_uri: "https://other.fixture.test/callback",
  }), 400)).error, "invalid_grant");
  const credentials = await payload(await exchange(fake, "alpha", code));
  const rotate = (key: string) => token(fake, "alpha", { grant_type: "refresh_token", refresh_token: key });
  const rotated = await payload(await rotate(credentials.refresh_token));
  const headers = { Authorization: `bearer ${rotated.access_token}` };
  await payload(await rpc(alpha, "tools/list", {}, { headers }));
  await payload(await rotate(credentials.refresh_token), 400);
  await payload(await rpc(alpha, "tools/list", {}, { headers }), 401);
  await payload(await rotate(rotated.refresh_token), 400);
  fake.assertComplete(["POST", "resource-metadata", "resource-metadata", "issuer-metadata", "issuer-metadata",
    "authorize", "authorize", "authorize", "authorize", "token", "token", "refresh", "tools/list", "refresh",
    "tools/list", "refresh"]);
});

test("post-commit delay and hang expose effects before acknowledgement", async t => {
  const fake = await startFakeMcpOAuth({ scenario: "post-commit", script: [
    { method: "tools/call", tool: "submit_order", fault: "delay-after-effect" },
    { method: "tools/call", tool: "submit_order", fault: "hang-after-effect" },
  ] });
  t.after(fake.close);
  const alpha = fake.endpoint("alpha");
  const submit = { name: "submit_order", arguments: { item: "rice", reference: "post-commit" } };
  const status = { name: "order_status", arguments: { reference: "post-commit" } };
  await payload(await rpc(alpha, "tools/call", status));
  const late = rpc(alpha, "tools/call", submit);
  await until(() => fake.pendingDelays() === 1);
  assert.equal(fake.effects().length, 1);
  assert.throws(() => fake.assertEffectCount(0), /still open/);
  assert.throws(() => fake.assertComplete([]), /still open/);
  fake.advanceTime(1_000);
  await payload(await late);
  const abort = new AbortController();
  const hanging = assert.rejects(rpc(alpha, "tools/call", submit, { signal: abort.signal }), { name: "AbortError" });
  await until(() => fake.transcript().at(-1)?.outcome === "timeout");
  assert.equal(fake.effects().length, 2);
  abort.abort();
  await hanging;
  await until(() => fake.pendingRequests() === 0);
  const recovered = await payload(await rpc(alpha, "tools/call", status));
  assert.equal(recovered.result.structuredContent.effectIds.length, 2);
  fake.assertEffectCount(2);
  fake.assertComplete(["tools/call", "tools/call", "tools/call", "tools/call"]);
});

test("impossible or unapplied faults cannot lead to a passing test", async t => {
  await assert.rejects(startFakeMcpOAuth({ script: [{ method: "tools/list", fault: "drop-after-effect" }] }), /cannot apply/);
  const fake = await startFakeMcpOAuth({ script: [{ method: "tools/call", fault: "drop-after-effect" }] });
  t.after(fake.close);
  const alpha = fake.endpoint("alpha");
  await payload(await rpc(alpha, "tools/call", { name: "order_status", arguments: { reference: "none" } }));
  assert.throws(() => fake.assertComplete(["tools/call"]), /Unconsumed/);
  assert.equal((await payload(await rpc(alpha, "tools/call", { name: "submit_order", arguments: {} }))).result.isError, true);
  assert.throws(() => fake.assertComplete(["tools/call", "tools/call"]), /did not apply/);
  fake.assertEffectCount(0);
});

test("a client that follows either redirect is detected with advertised HTTPS URLs", async t => {
  const receiver = await startFakeMcpOAuth();
  t.after(receiver.close);
  const fake = await startFakeMcpOAuth({
    advertisedOrigin: "https://approved.fixture.test", crossOriginRedirect: receiver.endpoint("beta"),
    script: (["redirect", "cross-origin-redirect", "redirect", "cross-origin-redirect"] as const)
      .map(fault => ({ method: "tools/call", target: "alpha", fault })),
  });
  t.after(fake.close);
  const destinations = [fake.endpoint("beta"), receiver.endpoint("beta")];
  const call = { name: "submit_order", arguments: { item: "rice", reference: "redirect" } };
  // The injected transport maps the approved URL to the listener and refuses any redirect.
  assert.equal(fake.resource("alpha"), "https://approved.fixture.test/mcp/alpha");
  for (const location of destinations) {
    const response = await rpc(fake.endpoint("alpha"), "tools/call", call);
    assert.equal(response.status, 307);
    assert.equal(response.headers.get("location"), location);
  }
  fake.assertEffectCount(0);
  receiver.assertComplete([]);

  const follow = { redirect: "follow" as const, headers: { "X-Fixture-Key": "synthetic-redirect-marker" } };
  await payload(await rpc(fake.endpoint("alpha"), "tools/call", call, follow));
  assert.throws(() => fake.assertEffectCount(0), /Unexpected number of committed effects/);
  await payload(await rpc(fake.endpoint("alpha"), "tools/call", call, follow));
  assert.throws(() => receiver.assertComplete([]), /Unexpected or missing HTTP requests/);
  assert.equal(receiver.transcript()[0].credentialPresented, true);
  receiver.assertEffectCount(1);
  receiver.assertComplete(["tools/call"]);
  fake.assertComplete(Array(5).fill("tools/call"));

  await assert.rejects(startFakeMcpOAuth({ crossOriginRedirect: "https://external.fixture.test/mcp/beta",
    script: [{ method: "tools/list", fault: "cross-origin-redirect" }] }), /requires a loopback HTTP destination/);
});

test("additional negotiation and stream wire cases for the future client", async t => {
  const fake = await startFakeMcpOAuth({ profiles: { beta: "legacy" }, script: [
    { method: "server/discover", fault: "no-common-version" },
    { method: "initialize", fault: "no-common-version" },
    ...(["duplicate-reply", "unsolicited-request", "notification-before-result",
      "wrong-content-type", "endless-stream", "unknown-result-type"] as const).map(fault => ({ method: "tools/list", fault })),
    { method: "tools/call", fault: "input-required" },
  ] });
  t.after(fake.close);
  const alpha = fake.endpoint("alpha");
  const unsupported = await payload(await rpc(alpha, "server/discover"), 400);
  assert.equal(unsupported.error.code, -32022);
  assert.deepEqual(unsupported.error.data.supported, ["2099-01-01"]);
  const legacyInit = await payload(await rpc(fake.endpoint("beta"), "initialize", {
    protocolVersion: legacy, clientInfo: { name: "fixture-check", version: "1" }, capabilities: {},
  }, { old: true, version: legacy }));
  assert.equal(legacyInit.result.protocolVersion, "2099-01-01");
  const stream = async () => (await (await rpc(alpha, "tools/list")).text()).trim().split("\n\n")
    .map(frame => JSON.parse(frame.slice("data: ".length)));
  const duplicate = await stream();
  assert.equal(duplicate.length, 2);
  assert.deepEqual(duplicate[0], duplicate[1]);
  const unsolicited = await stream();
  assert.equal(unsolicited[0].method, "ping");
  assert.equal(unsolicited[0].id, "unsolicited");
  assert.equal(unsolicited[1].id, 7);
  const notified = await stream();
  assert.equal(notified[0].method, "notifications/progress");
  assert.equal(notified[0].id, undefined);
  assert.equal(notified[1].id, 7);
  const wrongType = await rpc(alpha, "tools/list");
  assert.equal(wrongType.headers.get("content-type"), "text/plain");
  assert.equal((await wrongType.json() as { id: number }).id, 7);
  const open = await rpc(alpha, "tools/list", {}, { signal: AbortSignal.timeout(2_000) });
  const reader = open.body!.getReader();
  let bytes = 0;
  while (bytes < 360_448) {
    const read = await reader.read();
    assert.equal(read.done, false, "stream ended before delivering its bounded payload");
    if (bytes === 0) assert.match(new TextDecoder().decode(read.value), /^: synthetic boundary/);
    bytes += read.value!.byteLength;
  }
  assert.equal(bytes, 360_448);
  assert.equal(fake.pendingRequests(), 1);
  await reader.cancel();
  await until(() => fake.pendingRequests() === 0);
  assert.equal((await payload(await rpc(alpha, "tools/list"))).result.resultType, "unknown");
  const input = await payload(await rpc(alpha, "tools/call", {
    name: "submit_order", arguments: { item: "rice", reference: "input-required" },
  }));
  assert.equal(input.result.resultType, "input_required");
  assert.equal(input.result.requestState, "synthetic-input-required");
  fake.assertEffectCount(0);
  fake.assertComplete(["server/discover", "initialize", ...Array(6).fill("tools/list"), "tools/call"]);
});

test("API and WhatsApp source cannot import the fixture or other API tests", async () => {
  const whatsapp = new URL("../../../whatsapp/", import.meta.url);
  const sourceRoots = [new URL("../src/", import.meta.url)];
  for (const entry of await readdir(whatsapp, { withFileTypes: true })) {
    if (entry.isDirectory()) sourceRoots.push(new URL(`${entry.name}/src/`, whatsapp));
  }
  const testRoot = new URL(".", import.meta.url).pathname;
  for (const src of sourceRoots) {
    const files = await readdir(src, { recursive: true, withFileTypes: true });
    for (const entry of files) {
      if (!entry.isFile() || !/\.[cm]?[jt]sx?$/.test(entry.name)) continue;
      const path = resolve(entry.parentPath, entry.name);
      const source = await readFile(path, "utf8");
      const imports = source.matchAll(/\b(?:from\s*|import\s*\(?\s*|require\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g);
      for (const [, specifier] of imports) {
        const target = resolve(dirname(path), specifier);
        assert(target !== resolve(testRoot) && !target.startsWith(testRoot), `Test import in ${path}`);
      }
    }
  }
});
