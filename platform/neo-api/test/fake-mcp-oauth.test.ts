import assert from "node:assert/strict";
import { request, type IncomingMessage } from "node:http";
import { once } from "node:events";
import test from "node:test";

import { startFakeMcpOAuth } from "./support/fake-mcp-oauth";

const modern = "2026-07-28";
const legacy = "2025-11-25";
const accept = "application/json, text/event-stream";

function rpc(url: string, method: string, params: Record<string, unknown> = {}, options: {
  id?: number | null; version?: string; old?: boolean; headers?: Record<string, string>; signal?: AbortSignal;
} = {}) {
  const { id = 7, version = modern, old, headers, signal } = options;
  return fetch(url, {
    method: "POST", redirect: "manual", signal,
    headers: { Accept: accept, "Content-Type": "application/json", "MCP-Protocol-Version": version,
      ...(old ? {} : { "Mcp-Method": method,
        ...(method === "tools/call" ? { "Mcp-Name": String(params.name) } : {}) }), ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method,
      params: old ? params : { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": version,
        "io.modelcontextprotocol/clientInfo": { name: "contract-check", version: "1" },
        "io.modelcontextprotocol/clientCapabilities": {} } } }),
  });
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
  subscriptionAbort.abort();
  await payload(await rpc(alpha, "tools/call", call), 400);
  const changed = (await payload(await rpc(alpha, "tools/list"))).result;
  assert.deepEqual(changed.tools[0].inputSchema.required, ["sku", "reference"]);
  await payload(await rpc(alpha, "tools/call", { ...call, arguments: { sku: "rice", reference: "order-2" } }));
  fixture.assertEffectCount(2);
  fixture.assertComplete(["server/discover", "server/discover", "server/discover", "server/discover",
    "tools/list", "tools/list", "tools/call", "subscriptions/listen", "tools/call", "tools/list", "tools/call"]);
});

test("handshake with and without sessions, expiration and reinitialization", async t => {
  const fixture = await startFakeMcpOAuth({ profiles: { alpha: "legacy", beta: "session" } });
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
    await payload(await rpc(url, "tools/list", {}, old));
    if (session) {
      fixture.advanceTime(30_000);
      assert.equal((await rpc(url, "tools/list", {}, old)).status, 404);
      assert.notEqual((await initialize()).headers.get("mcp-session-id"), session);
    }
  }
  fixture.assertComplete(["server/discover", "initialize", "notifications/initialized", "tools/list",
    "initialize", "notifications/initialized", "tools/list", "tools/list", "initialize"]);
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
  assert.equal((await payload(await exchange(fixture, "beta", adaCode), 400)).error, "invalid_grant");
  const ada = await payload(await exchange(fixture, "alpha", adaCode));
  assert.equal((await payload(await exchange(fixture, "alpha", adaCode), 400)).error, "invalid_grant");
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
  fixture.advanceTime(60_000);
  assert.equal((await rpc(alpha, "tools/list", {}, bearer(ada.access_token))).status, 401);
  const rotate = (target: "alpha" | "beta", refreshToken: string) =>
    token(fixture, target, { grant_type: "refresh_token", refresh_token: refreshToken });
  const rotated = await payload(await rotate("alpha", ada.refresh_token));
  assert.notEqual(rotated.refresh_token, ada.refresh_token);
  await payload(await rotate("alpha", ada.refresh_token), 400);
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
    "authorize", "authorize", "authorize", "authorize", "authorize", "token", "token", "token", "token",
    "authorize", "token", "authorize", "token", "tools/call", "tools/list", "tools/call", "tools/call", "tools/call",
    "tools/call", "tools/list", "refresh", "refresh", "tools/list", "refresh", "refresh", "revoke", "tools/list", "refresh"]);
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
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } } });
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
  const deadline = Date.now() + 2_000;
  while (!fixture.transcript().some(entry => entry.outcome === "timeout") && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  abort.abort();
  await pending;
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
    { method: "tools/list", fault: "delay" }, { method: "tools/list", fault: "timeout" },
  ] });
  let closing: Promise<void> | undefined;
  t.after(() => closing ??= fixture.close());
  const alpha = fixture.resource("alpha");
  const delayed = rpc(alpha, "tools/list");
  const delayDeadline = Date.now() + 1_000;
  while (!fixture.pendingDelays() && Date.now() < delayDeadline) await new Promise(resolve => setTimeout(resolve, 10));
  fixture.advanceTime(999);
  assert.equal(fixture.pendingDelays(), 1);
  fixture.advanceTime(1);
  await payload(await delayed);
  assert.equal(fixture.transcript()[0].elapsedMs, 1_000);
  const pending = assert.rejects(rpc(alpha, "tools/list"));
  const timeoutDeadline = Date.now() + 1_000;
  while (fixture.transcript().length < 2 && Date.now() < timeoutDeadline) await new Promise(resolve => setTimeout(resolve, 10));
  fixture.assertComplete(["tools/list", "tools/list"]);
  await (closing = fixture.close());
  await pending;
  await assert.rejects(rpc(alpha, "tools/list"));
});
