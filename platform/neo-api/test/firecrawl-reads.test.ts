import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import tls from "node:tls";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { createUser } from "../src/commerce/commerce";
import { type ReadOperation, type ReadPolicy, type ReadRequest } from "../src/neo-core/firecrawl-http";
import { createFirecrawlReadService, registerFirecrawlQueue } from "../src/neo-core/firecrawl-reads";
import type { ProviderManifest } from "../src/neo-core/provider-manifest";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { getOutboxCommand, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { mockPaymentProvider } from "../src/shared/payments";
import { createRuntimeWorkerHandlers } from "../src/shared/provider-runtime";
import { mockLogisticsProvider } from "../src/shared/shipments";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

const ORIGIN = "https://image.neo.test";
const SOURCE = "https://public.example/approved";
const SECRET = "synthetic-firecrawl-test-key";
const PAGE = "Synthetic public evidence: apples cost 12";
const cert = readFileSync(new URL("./fixtures/guarded-https/synthetic-cert.pem", import.meta.url));
const key = readFileSync(new URL("./fixtures/guarded-https/synthetic-key.pem", import.meta.url));
const operations: ReadOperation[] = ["search", "map", "scrape", "extract", "crawl", "batch"];
const policy: ReadPolicy = {
  revision: "synthetic-policy-v1", sources: [{ host: "public.example", path: "/approved" }],
  prices: { search: 2, map: 1, scrape: 1, extract: 2, crawl: 1, batch: 1 },
  limits: {
    pages: 4, depth: 2, results: 5, bytes: 4096, timeoutMs: 700, durationMs: 15_000, polls: 8,
    concurrency: 4, taskPages: 30, taskCredits: 100, workspaceCredits: 100, providerCredits: 100,
    operationCredits: { search: 25, map: 25, scrape: 25, extract: 25, crawl: 25, batch: 25 },
  },
};
const workspace = { workspaceId: "synthetic-a", taskId: "public-task" };
let db: AppDatabase;
let clock: number;
const instant = () => new Date(clock).toISOString();

before(async () => {
  db = openTestDatabase();
  await runMigrations(db);
  const user = await createUser(db, { phoneNumber: "+2348050000732" });
  for (const id of ["synthetic-a", "synthetic-b"]) {
    await db.execute(`INSERT INTO neo_workspaces (id, owner_user_id, name, slug, status, country_code, timezone,
      locale, currency, environment, created_at, updated_at)
      VALUES ($1,$2,$1,$1,'active','NG','Africa/Lagos','en-NG','NGN','test',$3,$3)`,
    [id, user.id, new Date().toISOString()]);
  }
  const manifest: ProviderManifest = {
    schemaVersion: "neo-provider-manifest-v1", sourceVersion: "v2", providerKey: "firecrawl",
    targetKey: "synthetic", environment: "test", adapter: { kind: "declarative" },
    regions: [], currencies: [], auth: { profile: "none", scopes: [] },
    endpoints: [{ key: "api", origin: ORIGIN }],
    operations: operations.map((operation) => ({
      key: operation, capability: { id: "web.read", version: "web-read-v1" }, endpoint: "api", scopes: [],
      policyRef: policy.revision as "synthetic-policy-v1", enabled: true, rename: [],
    })),
    tariff: "unknown", limits: { requestsPerMinute: 60, timeoutMs: 700 },
  };
  await db.execute("INSERT INTO neo_provider_definitions(id,provider_key) VALUES ('fc-def','firecrawl')");
  await db.execute("INSERT INTO neo_provider_targets(id,provider_id,target_key,environment) VALUES ('fc-target','fc-def','synthetic','test')");
  await db.execute(`INSERT INTO neo_provider_revisions (id,target_id,revision,source,schema_version,digest,manifest,reason,changed_fields)
    VALUES ('fc-v1','fc-target',1,'direct','neo-provider-manifest-v1',$1,$2::jsonb,'configuration','[]')`,
  ["a".repeat(64), JSON.stringify(manifest)]);
  await db.execute(`INSERT INTO neo_provider_revisions (
    id,target_id,revision,source,schema_version,digest,manifest,reason,changed_fields,previous_revision_id
  ) VALUES ('fc-v2','fc-target',2,'direct','neo-provider-manifest-v1',$1,$2::jsonb,'credential_rotation','[]','fc-v1')`,
  ["b".repeat(64), JSON.stringify({ ...manifest, auth: { profile: "bearer", scopes: [], credentialRef: "synthetic-key-ref" } })]);
});
beforeEach(async () => {
  await db.execute("DELETE FROM outbox_commands WHERE domain='neo-firecrawl'");
  await db.execute("DELETE FROM neo_firecrawl_reads");
  clock = Date.now();
});
after(async () => { await db?.close(); });

type Call = { method: string; path: string; body: Record<string, unknown>; authorization: string | undefined };
async function fake(t: TestContext, respond: (call: Call, res: ServerResponse) => void) {
  const calls: Call[] = [];
  const server = https.createServer({ key, cert }, async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    const call = { method: req.method!, path: req.url!, body, authorization: req.headers.authorization };
    calls.push(call);
    respond(call, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); });
  t.mock.method(dns, "lookup", async () => [{ address: "93.184.216.34", family: 4 }]);
  const connect = tls.connect;
  const port = (server.address() as AddressInfo).port;
  t.mock.method(tls, "connect", (options: tls.ConnectionOptions) =>
    connect({ ...options, host: "127.0.0.1", port, ca: cert, lookup: undefined }));
  return calls;
}

function reply(res: ServerResponse, data: object) {
  res.end(JSON.stringify(data));
}
function page(url = SOURCE, value = PAGE) {
  return { markdown: value, metadata: { sourceURL: url, url, statusCode: 200 } };
}
function service(settings = policy, opts: { database?: AppDatabase; credential?: string; requiresKey?: boolean; allowed?: () => boolean } = {}) {
  return createFirecrawlReadService(opts.database ?? db, {
    environment: "test", now: () => clock,
    resolveCredential: async (reference) => reference === "synthetic-key-ref" ? opts.credential : undefined,
    authorize: async () => opts.allowed?.() === false ? undefined : {
      policy: settings, revisionId: opts.credential || opts.requiresKey ? "fc-v2" : "fc-v1",
    },
  });
}
async function work(instance?: ReturnType<typeof service>, database = db, time = instant()) {
  return runDurableWorkerOnce(database, createRuntimeWorkerHandlers(database, {
    whatsappProvider: mockWhatsAppProvider, paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider,
    whatsappDeliveryMode: "outbox", paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox",
    conversationPlanner: { name: "unused", plan: () => { throw new Error("Unexpected conversation plan."); } },
    automatedCommerceWritesEnabled: false,
    domainQueueRegistrations: instance ? [registerFirecrawlQueue(instance)] : [],
  }), { now: time });
}

test("search, map, scrape and structured scrape produce scoped provenance with measured usage", async (t) => {
  const calls = await fake(t, ({ path, body }, res) => {
    if (path === "/v2/search") reply(res, { success: true, id: "search-id", creditsUsed: 2,
      data: { web: [{ url: SOURCE, markdown: "Candidate snippets must never be returned" }] } });
    else if (path === "/v2/map") reply(res, { success: true, creditsUsed: 1, links: [{ url: SOURCE }] });
    else reply(res, { success: true, creditsUsed: 1, data: { ...page(), json: Array.isArray(body.formats) && body.formats.length === 2
      ? { amount: 12 } : undefined } });
  });
  const instance = service();
  const inputs: ReadRequest[] = [
    { operation: "search", query: "synthetic apple rates", limit: 2 },
    { operation: "map", url: SOURCE, limit: 2 },
    { operation: "scrape", url: SOURCE },
    { operation: "extract", url: SOURCE, schemaRevision: "amount-v1", fields: { amount: "number" } },
  ];
  for (const input of inputs) {
    const submitted = await instance.submit(workspace, input.operation, input);
    assert.equal(submitted.state, "queued");
    await work(instance);
    const result = await instance.get(workspace, submitted.id);
    assert.equal(result?.state, "complete");
    assert.equal(result.retrieval, "fresh");
    assert.equal(result.evidence[0]?.url, SOURCE);
    assert.equal(result.evidence[0]?.trust, "untrusted");
    assert.equal(result.evidence[0]?.observedAt, instant());
    if (input.operation === "search" || input.operation === "map") {
      assert.equal(result.evidence[0]?.kind, "candidate");
      assert.equal(result.evidence[0]?.markdown, undefined);
    }
    if (input.operation === "extract") {
      assert.equal(result.schemaRevision, "amount-v1");
      assert.deepEqual(result.evidence[0]?.data, { amount: 12 });
    }
  }
  assert.deepEqual(calls.map(({ path }) => path), ["/v2/search", "/v2/map", "/v2/scrape", "/v2/scrape"]);
  assert.ok(calls.every((call) => call.authorization === undefined && call.method === "POST"));
  assert.equal(calls[0]!.body.scrapeOptions, undefined);
  assert.equal(calls[2]!.body.proxy, "basic");
  assert.equal(calls[2]!.body.storeInCache, false);
  assert.equal(calls[2]!.body.skipTlsVerification, false);
  assert.equal(calls[2]!.body.actions, undefined);
});

test("caps and source permission refuse before a provider request", async (t) => {
  const calls = await fake(t, (_call, res) => reply(res, {}));
  const instance = service();
  const cases: ReadRequest[] = [
    { operation: "scrape", url: "https://elsewhere.example/approved" },
    { operation: "scrape", url: "https://public.example/approved-other" },
    { operation: "scrape", url: "https://public.example/approved/%2e%2e/private" },
    { operation: "scrape", url: "https://127.0.0.1/approved" },
    { operation: "search", query: "synthetic", limit: 6 },
    { operation: "crawl", url: SOURCE, limit: 5, depth: 1 },
    { operation: "crawl", url: SOURCE, limit: 1, depth: 3 },
    { operation: "batch", urls: Array.from({ length: 5 }, (_, i) => `${SOURCE}/${i}`) },
  ];
  for (const input of cases) await assert.rejects(instance.submit(workspace, "refused", input), { code: "policy" });
  const request = { operation: "scrape", url: SOURCE } as const;
  await assert.rejects(service({ ...policy, limits: { ...policy.limits, bytes: 128 } }).submit(workspace, "request-bytes", request), { code: "bytes" });
  await assert.rejects(service({ ...policy, limits: { ...policy.limits, timeoutMs: 5001 } }).submit(workspace, "request-time", request), { code: "policy" });
  await assert.rejects(service({ ...policy, prices: {} }).submit(workspace, "no-cost", request), { code: "cost" });
  await assert.rejects(service(policy, { allowed: () => false }).submit(workspace, "revoked", request), { code: "denied" });
  assert.equal(calls.length, 0);
  assert.equal((await db.query("SELECT id FROM neo_firecrawl_reads")).length, 0);
});

test("FC-1 refuses HTTP redirects and unusual POST outcomes without resending or leaking data", async (t) => {
  let mode = 0;
  const calls = await fake(t, (_call, res) => {
    if (mode === 0) res.writeHead(307, { location: `${ORIGIN}/redirected` }).end();
    if (mode === 1) res.writeHead(308, { location: "https://elsewhere.example/redirected" }).end();
    if (mode === 2) res.writeHead(502).end(`${SECRET} ${PAGE}`);
    if (mode === 3) reply(res, { success: false, message: `processing continues ${SECRET} ${PAGE}` });
    if (mode === 4) res.destroy();
    if (mode === 5) res.writeHead(403).end(PAGE);
    if (mode === 6) res.writeHead(429, { "retry-after": "1" }).end(PAGE);
  });
  const instance = service({ ...policy, limits: { ...policy.limits, concurrency: 10 } }, { credential: SECRET });
  for (mode = 0; mode <= 6; mode++) {
    const request = { operation: "crawl", url: SOURCE, limit: 1, depth: 1 } as const;
    const id = `attempt-${mode}`;
    const submitted = await instance.submit(workspace, id, request);
    const completed = await work(instance);
    const result = await instance.get(workspace, submitted.id);
    assert.equal(result?.state, mode === 5 ? "failed" : "unknown");
    if (mode === 0 || mode === 1) assert.equal(result?.reason, "redirect");
    assert.equal((await instance.submit(workspace, id, request)).id, submitted.id);
    assert.equal((await work(instance)).outbox, undefined);
    assert.equal(calls.length, mode + 1);
    assert.equal(calls[mode]!.path, "/v2/crawl");
    assert.equal(calls[mode]!.authorization, `Bearer ${SECRET}`);
    assert.equal(completed.outbox?.status, "completed");
    assert.doesNotMatch(JSON.stringify(completed.outbox), /synthetic-firecrawl-test-key|apples cost 12/);
    const events = await db.query("SELECT * FROM platform_lifecycle_events WHERE trace_id=$1", [completed.outbox?.traceId]);
    assert.ok(events.length > 0);
    assert.doesNotMatch(JSON.stringify(events), /synthetic-firecrawl-test-key|apples cost 12/);
  }
});

test("oversize, slow, malformed, schema-invalid, unknown-cost and redirected source responses fail closed", async (t) => {
  let mode = 0;
  const calls = await fake(t, (_call, res) => {
    if (mode === 0) return void res.end("x".repeat(8200));
    if (mode === 1) {
      const timer = setTimeout(() => reply(res, { success: true, creditsUsed: 1,
        data: { ...page(), json: { amount: 12 } } }), 450);
      res.once("close", () => clearTimeout(timer));
      return;
    }
    if (mode === 2) return void res.end("{broken");
    if (mode === 3) return reply(res, { success: true, creditsUsed: 1, data: { ...page(), json: { amount: "12" } } });
    if (mode === 4) return reply(res, { success: true, data: page() });
    if (mode === 5) return reply(res, { success: true, creditsUsed: 1, data: {
      ...page(), metadata: { sourceURL: SOURCE, url: `${SOURCE}/redirected`, statusCode: 200 },
    } });
    reply(res, { success: true, creditsUsed: 1, data: { ...page(), json: { amount: 999 } } });
  });
  const instance = service({ ...policy, limits: { ...policy.limits, concurrency: 10, timeoutMs: 150 } });
  const request = { operation: "extract", url: SOURCE, schemaRevision: "amount-v1", fields: { amount: "number" } } as const;
  const reasons = ["bytes", "timeout", "malformed", "schema", "cost", "redirect", "schema"];
  for (const [i, reason] of reasons.entries()) {
    mode = i;
    const submitted = await instance.submit(workspace, `response-${i}`, request);
    await work(instance);
    const result = await instance.get(workspace, submitted.id);
    assert.equal(result?.reason, reason);
    assert.deepEqual(result?.evidence, []);
    assert.equal(calls.length, i + 1);
  }
});

test("crawl resumes after a fresh database connection, honors Retry-After and resumes the stored page cursor", async (t) => {
  let polls = 0;
  const calls = await fake(t, ({ method, path }, res) => {
    if (method === "POST") return reply(res, { success: true, id: "synthetic-crawl" });
    polls++;
    if (polls === 1) return void res.writeHead(429, { "retry-after": "2" }).end();
    if (polls === 2) return reply(res, { status: "completed", creditsUsed: 2, total: 2, completed: 2,
      data: [page()], next: `${ORIGIN}/v2/crawl/synthetic-crawl?skip=1` });
    assert.equal(path, "/v2/crawl/synthetic-crawl?skip=1");
    reply(res, { status: "completed", creditsUsed: 2, total: 2, completed: 2, data: [page(`${SOURCE}/second`)] });
  });
  const instance = service();
  const submitted = await instance.submit(workspace, "crawl", { operation: "crawl", url: SOURCE, limit: 2, depth: 1 });
  await work(instance);
  assert.equal((await instance.get(workspace, submitted.id))?.providerReference, "synthetic-crawl");
  clock += 300;
  const retry = await work(instance);
  assert.equal(retry.outbox?.nextAttemptAt, new Date(clock + 2000).toISOString());
  clock += 1999;
  assert.equal((await work(instance)).outbox, undefined);
  clock += 1;
  await work(instance);
  assert.equal((await instance.get(workspace, submitted.id))?.evidence.length, 0);
  const schema = (await db.queryOne<{ name: string }>("SELECT current_schema() AS name"))!.name;
  const restarted = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  t.after(() => restarted.close());
  clock += 300;
  const resumed = service(policy, { database: restarted });
  await work(resumed, restarted);
  const result = await resumed.get(workspace, submitted.id);
  assert.equal(result?.state, "complete");
  assert.equal(result.credits, 2);
  assert.deepEqual(result.evidence.map(({ url }) => url), [SOURCE, `${SOURCE}/second`]);
  assert.deepEqual(calls.map(({ method }) => method), ["POST", "GET", "GET", "GET"]);
  assert.equal(calls[0]!.body.ignoreRobotsTxt, false);
  assert.equal(calls[0]!.body.allowExternalLinks, false);
  assert.equal(calls[0]!.body.maxDiscoveryDepth, 1);
});

test("partial batch preserves only validated evidence and a foreign job cursor is refused", async (t) => {
  let badCursor = false;
  await fake(t, ({ method, path }, res) => {
    if (method === "POST") return reply(res, { success: true, id: badCursor ? "crawl-id" : "batch-id" });
    if (badCursor) return reply(res, { status: "completed", creditsUsed: 2, total: 2, completed: 2, data: [page()],
      next: `${ORIGIN}/v2/crawl/other-id?skip=1` });
    assert.equal(path, "/v2/batch/scrape/batch-id");
    reply(res, { status: "completed", creditsUsed: 2, total: 2, completed: 1, data: [
      page(), { metadata: { sourceURL: `${SOURCE}/second`, url: `${SOURCE}/second`, statusCode: 403 } },
    ] });
  });
  const instance = service();
  const batch = await instance.submit(workspace, "batch", { operation: "batch", urls: [SOURCE, `${SOURCE}/second`] });
  await work(instance);
  clock += 300;
  await work(instance);
  const result = await instance.get(workspace, batch.id);
  assert.equal(result?.state, "partial");
  assert.deepEqual(result.evidence.map(({ markdown }) => markdown), [PAGE]);
  badCursor = true;
  const crawl = await instance.submit(workspace, "bad-crawl", { operation: "crawl", url: SOURCE, limit: 2, depth: 1 });
  await work(instance);
  clock += 300;
  await work(instance);
  assert.equal((await instance.get(workspace, crawl.id))?.reason, "redirect");
});

test("tenant and policy isolate cache, hits preserve observation time and expire without extending TTL", async (t) => {
  const calls = await fake(t, (_call, res) => reply(res, { success: true, creditsUsed: 1, data: page() }));
  let allowed = true;
  const instance = service(policy, { allowed: () => allowed });
  const input = { operation: "scrape", url: SOURCE } as const;
  const original = await instance.submit(workspace, "cache-origin", input);
  await work(instance);
  const observed = instant();
  clock += 300;
  const cached = await instance.submit(workspace, "cache-hit", input);
  assert.equal(cached.cacheHit, true);
  assert.equal(cached.credits, 0);
  assert.equal(cached.fetchedAt, observed);
  assert.equal(cached.evidence[0]?.observedAt, observed);
  assert.notEqual(cached.id, original.id);
  assert.equal((await instance.submit(workspace, "cache-hit", input)).id, cached.id);
  assert.equal(calls.length, 1);
  const other = { ...workspace, workspaceId: "synthetic-b" };
  assert.equal(await instance.get(other, original.id), undefined);
  assert.equal((await instance.submit(other, "cache-origin", input)).cacheHit, false);
  const changed = service({ ...policy, sources: [...policy.sources, { host: "second.example", path: "/" }] });
  assert.equal((await changed.submit(workspace, "changed", input)).cacheHit, false);
  assert.equal(calls.length, 1);
  allowed = false;
  await assert.rejects(instance.get(workspace, cached.id), { code: "denied" });
  assert.equal((await db.queryOne("SELECT result_json FROM neo_firecrawl_reads WHERE id=$1", [original.id]))?.result_json, null);
  allowed = true;
  clock = Date.parse(cached.expiresAt) + 1000;
  assert.equal(await instance.get(workspace, original.id), undefined);
  await db.execute("UPDATE neo_firecrawl_reads SET expires_at=now()-interval '1 second'");
  for (let i = 0; i < 6; i++) await work();
  assert.ok((await db.query("SELECT request_json FROM neo_firecrawl_reads")).every((row) => row.request_json === null));
  assert.equal(calls.length, 1);
});

test("database races respect credit, page and concurrency caps", async (t) => {
  const calls = await fake(t, (_call, res) => reply(res, {}));
  const schema = (await db.queryOne<{ name: string }>("SELECT current_schema() AS name"))!.name;
  const peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  t.after(() => peer.close());
  const input = { operation: "crawl", url: SOURCE, limit: 2, depth: 1 } as const;
  const cases = [
    { limit: { taskCredits: 2 }, reason: "budget" }, { limit: { workspaceCredits: 2 }, reason: "budget" },
    { limit: { providerCredits: 2 }, reason: "budget" },
    { limit: { operationCredits: { ...policy.limits.operationCredits, crawl: 2 } }, reason: "budget" },
    { limit: { taskPages: 2 }, reason: "budget" }, { limit: { concurrency: 1 }, reason: "busy" },
  ];
  for (const { limit, reason } of cases) {
    await db.execute("DELETE FROM outbox_commands WHERE domain='neo-firecrawl'");
    await db.execute("DELETE FROM neo_firecrawl_reads");
    const settings = { ...policy, limits: { ...policy.limits, ...limit } };
    const result = await Promise.allSettled([service(settings).submit(workspace, "one", input),
      service(settings, { database: peer }).submit(workspace, "two", input)]);
    assert.equal(result.filter((entry) => entry.status === "fulfilled").length, 1);
    assert.equal(result.find((entry) => entry.status === "rejected")?.reason.code, reason);
    assert.equal((await db.query("SELECT id FROM neo_firecrawl_reads")).length, 1);
  }
  assert.equal(calls.length, 0);
});

test("duplicate simultaneous enqueues and a reclaimed starting marker never create a second job", async (t) => {
  const calls = await fake(t, (_call, res) => reply(res, {}));
  const schema = (await db.queryOne<{ name: string }>("SELECT current_schema() AS name"))!.name;
  const peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  t.after(() => peer.close());
  const instance = service();
  const input = { operation: "crawl", url: SOURCE, limit: 1, depth: 1 } as const;
  const [first, second] = await Promise.all([instance.submit(workspace, "same", input),
    service(policy, { database: peer }).submit(workspace, "same", input)]);
  assert.equal(first.id, second.id);
  await db.execute("UPDATE neo_firecrawl_reads SET state='starting' WHERE id=$1", [first.id]);
  const command = (await work(instance)).outbox!;
  assert.equal((await getOutboxCommand(db, command.id)).status, "completed");
  assert.equal((await instance.get(workspace, first.id))?.state, "unknown");
  assert.equal((await instance.submit(workspace, "same", input)).state, "unknown");
  assert.equal(calls.length, 0);
});

test("missing credentials, expired work, revocation and the default worker refuse before any provider request", async (t) => {
  const calls = await fake(t, (_call, res) => reply(res, {}));
  const input = { operation: "scrape", url: SOURCE } as const;
  const missing = service(policy, { requiresKey: true });
  const noKey = await missing.submit(workspace, "missing-key", input);
  await work(missing);
  assert.equal((await missing.get(workspace, noKey.id))?.reason, "disabled");

  const instance = service();
  const expired = await instance.submit(workspace, "late-job", input);
  clock += policy.limits.durationMs + 1;
  await work(instance);
  assert.equal((await instance.get(workspace, expired.id))?.reason, "timeout");

  let allowed = true;
  const revocable = service(policy, { allowed: () => allowed });
  const revoked = await revocable.submit(workspace, "revoked-job", input);
  allowed = false;
  await work(revocable);
  assert.equal((await db.queryOne("SELECT reason FROM neo_firecrawl_reads WHERE id=$1", [revoked.id]))?.reason, "denied");

  const disabled = await instance.submit(workspace, "default-worker", input);
  await work();
  assert.equal((await db.queryOne("SELECT reason FROM neo_firecrawl_reads WHERE id=$1", [disabled.id]))?.reason, "disabled");
  assert.equal(calls.length, 0);
});

test("429 status retries stop at the poll cap and preserve the original reservation", async (t) => {
  const calls = await fake(t, ({ method }, res) => {
    if (method === "POST") reply(res, { success: true, id: "synthetic-throttled" });
    else res.writeHead(429, { "retry-after": "1" }).end();
  });
  const instance = service({ ...policy, limits: { ...policy.limits, polls: 2 } });
  const job = await instance.submit(workspace, "throttled", { operation: "crawl", url: SOURCE, limit: 1, depth: 1 });
  await work(instance);
  clock += 300;
  await work(instance);
  clock += 1000;
  await work(instance);
  clock += 1000;
  assert.equal((await work(instance)).outbox, undefined);
  assert.equal((await instance.get(workspace, job.id))?.reason, "retry_after");
  assert.equal((await instance.get(workspace, job.id))?.credits, null);
  assert.deepEqual(calls.map(({ method }) => method), ["POST", "GET", "GET"]);
});
